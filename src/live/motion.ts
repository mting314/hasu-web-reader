/**
 * Fes×LIVE motion chunks (written by scripts/alst_export.py): loading, caching and sampling.
 *
 * chunk_NNNN.bin, little-endian:
 *   "LLM1", u16 version, u16 members, f32 start, f32 end
 *   per member: u16 character id, u16 reserved, u32 n,
 *               f32 time[n], f32 pos[n*3], f32 rot[n*4], i16 muscles[n*95] (x1000), pad to 4 bytes
 */
import { qslerp, type Quat, type Vec3 } from "./humanoid";
import { ChunkCache, type ChunkCacheStats } from "./chunkCache";

export interface LiveIndex {
  format: string;
  title: string;
  video: string;
  liveStart: string;
  duration: number;
  chunkSeconds: number;
  fps: number;
  /** Venue model id (live/stage/<stage>.glb), when the stage has been exported. */
  stage?: string;
  members: {
    characterId: number;
    name: string;
    /**
     * Costume periods. root/rootRotation: the avatar root from the costume's spawn
     * (CharacterModelInitialData), which places the motion on stage (LiveStage.stageRoot). Indexes
     * exported before alst_export.py wrote them lack them.
     */
    costumes: { from: number; costume: string; root?: Vec3; rootRotation?: Quat }[];
    /** On-stage state changes (VisibleCommunicator), video time. */
    visibility?: { t: number; visible: boolean }[];
    /** Her foot shadow's on/off commands (FootShadowManipulator, alst_export.py): [[t, 0|1]], video time. */
    footShadow?: [number, number][];
    frames: number;
  }[];
  timelines: { start: number; timeline: string }[];
  chunks: { file: string; start: number; end: number }[];
  /**
   * The archive's chapters (alst_export.py --details), video seconds: a With×MEETS has no song
   * timelines, so these (本編開始, With×MEETS AFTER 開場 / 開演; extra = the AFTER) stand in for the setlist.
   */
  chapters?: { name: string; start: number; extra: boolean }[];
  /**
   * The director's fixed cameras the stream created (alst_export.py; Unity world space, euler degrees,
   * vertical fov): a With×MEETS room's broadcast framing, used as its front view.
   */
  cameras?: { name: string; position: Vec3; euler: Vec3; fov: number; index: number }[];
  /**
   * The stream was broadcast upright (a 1080×1920 video; withmeets_batch.py, from the archive details'
   * is_horizontal): its cameras kept their vertical fov on that screen, so the stage is framed 9:16.
   */
  portrait?: boolean;
  /** The stream's full-screen stills (CoverImageReceiver): [[t, image name, "" = none]] (alst_export.py). */
  covers?: [number, string][];
  /** The stream's wall clock (live_datetime.py): ms since the epoch at video time 0, and its UTC offset. */
  dateTime?: { epochMsAtVideo0: number; utcOffsetMinutes: number };
  /** camera.json is written: the broadcast's switcher and camera tracks (alst_export.py). */
  camera?: boolean;
  /**
   * false: the motion comes from rotations whose twist is already placed (the 2023 SyncMotionData recordings,
   * mrs_export.py): the solver skips Unity's twist distribution and the helper bones stay as recorded.
   */
  twistDistribution?: boolean;
  /** Song timelines with an exported camera (camera/<timeline>.json, export_live_timeline_camera.py). */
  timelineCameras?: string[];
  /** Number of room props in props.json (alst_export.py; With×MEETS only), absent when there is none. */
  props?: number;
  /** [start, end] video seconds with no motion: segments missing from the recording (MRS exports). */
  gaps?: [number, number][];
  /** Subtitles file in the live folder, "subs.json" (withmeets_subs.py; With×MEETS), absent when none. */
  subs?: string;
}

export interface MemberTrack {
  times: Float32Array;
  pos: Float32Array;
  rot: Float32Array;
  muscles: Int16Array;
}

export type Chunk = Map<number, MemberTrack>;

export const MUSCLE_COUNT = 95;

export function parseChunk(buf: ArrayBuffer): Chunk {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "LLM1") throw new Error(`not a motion chunk (${magic})`);
  const members = dv.getUint16(6, true);
  let o = 16;
  const out: Chunk = new Map();
  for (let m = 0; m < members; m++) {
    const cid = dv.getUint16(o, true);
    const n = dv.getUint32(o + 4, true);
    o += 8;
    // views onto the download, not copies (the format keeps every array 4-byte aligned)
    const times = new Float32Array(buf, o, n);
    o += n * 4;
    const pos = new Float32Array(buf, o, n * 3);
    o += n * 12;
    const rot = new Float32Array(buf, o, n * 4);
    o += n * 16;
    const muscles = new Int16Array(buf, o, n * MUSCLE_COUNT);
    o += n * MUSCLE_COUNT * 2;
    o = (o + 3) & ~3;
    out.set(cid, dropResetFrames({ times, pos, rot, muscles }));
  }
  return out;
}

/**
 * Tracking-restart frames of the recordings: when a performer's tracking restarts between songs the
 * stream has a few seconds without frames, then frames with an identity body rotation and a default
 * pose, at (0, 1, 0) and at (root x, 1, 0), usually two per restart (撫子祭: 17 frames over 8
 * restarts, 竜胆祭 21). ALST stores the rotation exactly; MRS packing leaves it up to 3e-6 off (103期
 * 10-12月度: 38 frames, members zipping about 110 m to the origin and back), hence RESET_TOLERANCE. No real
 * body rotation is that close to identity, so they go; with MAX_BLEND_GAP the member then holds her
 * last real frame until tracking resumes. (Exporters: alst_export.py is_reset_frame; helper bones:
 * subbones.ts.)
 */
const RESET_TOLERANCE = 1e-4;

function dropResetFrames(tr: MemberTrack): MemberTrack {
  const n = tr.times.length;
  const e = RESET_TOLERANCE;
  const reset = (i: number) =>
    Math.abs(tr.rot[i * 4]) < e && Math.abs(tr.rot[i * 4 + 1]) < e && Math.abs(tr.rot[i * 4 + 2]) < e &&
    Math.abs(Math.abs(tr.rot[i * 4 + 3]) - 1) < e;
  const keep: number[] = [];
  for (let i = 0; i < n; i++) if (!reset(i)) keep.push(i);
  if (keep.length === n) return tr;
  const pick = <T extends Float32Array | Int16Array>(src: T, w: number, make: (len: number) => T): T => {
    const dst = make(keep.length * w);
    keep.forEach((i, k) => dst.set(src.subarray(i * w, i * w + w), k * w));
    return dst;
  };
  return {
    times: pick(tr.times, 1, (l) => new Float32Array(l)),
    pos: pick(tr.pos, 3, (l) => new Float32Array(l)),
    rot: pick(tr.rot, 4, (l) => new Float32Array(l)),
    muscles: pick(tr.muscles, MUSCLE_COUNT, (l) => new Int16Array(l)),
  };
}

export interface Sample {
  pos: Vec3;
  rot: Quat;
  muscles: Float32Array;
  /** Blending between two frames; false while holding across a gap or a teleport (subbones.ts follows). */
  blend: boolean;
}

/**
 * Longest gap between frames that is blended across. Past it the earlier frame holds until the next
 * arrives: a gap is lost tracking (a performer's tracking restarting between songs, a segment missing
 * from an MRS archive), and gliding through it moves members across the stage on their own. The game
 * lerps between buffered packets with no cap on the gap or the distance (MotionReceiver.Update ->
 * TimeSortedCollection.Search -> GetLerpData), so this and MAX_BLEND_SPEED are the viewer's choice.
 */
export const MAX_BLEND_GAP = 0.5;

/**
 * Fastest root movement (packet units, about metres, per second) that is blended. A faster step is a
 * teleport, held and then snapped like a gap: when tracking pauses the stream keeps repeating the last
 * packet (竜胆祭: Kosuzu frozen from 1413 s to 2036.4 s, then 6.1 m away on the next frame), lands a
 * member on a parked pose (fes-20241028-2 at 2073 s: everyone 5-9 m in one frame) or glitches for a few
 * seconds. Real dancing peaks around 4 m/s (99.99th percentile of the clean lives: 3-4); every step
 * over 8 in the 20 Fes×LIVEs is one of these.
 */
export const MAX_BLEND_SPEED = 8;

/**
 * The frames around t, the blend between them and whether it blends (false: holding across a gap or a
 * teleport), or null if t is outside the track (±0.2 s).
 */
function bracket(tr: MemberTrack, t: number): [number, number, number, boolean] | null {
  const { times, pos } = tr;
  const n = times.length;
  if (n === 0 || t < times[0] - 0.2 || t > times[n - 1] + 0.2) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const t0 = times[lo];
  const t1 = times[hi];
  if (hi === lo || t1 <= t0) return [lo, hi, 0, false];
  const dx = pos[hi * 3] - pos[lo * 3];
  const dy = pos[hi * 3 + 1] - pos[lo * 3 + 1];
  const dz = pos[hi * 3 + 2] - pos[lo * 3 + 2];
  const reach = MAX_BLEND_SPEED * (t1 - t0);
  // a gap or a teleport: hold the earlier frame, snap to the later one when it arrives
  if (t1 - t0 > MAX_BLEND_GAP || dx * dx + dy * dy + dz * dz > reach * reach) return [lo, hi, t < t1 ? 0 : 1, false];
  return [lo, hi, Math.min(1, Math.max(0, (t - t0) / (t1 - t0))), true];
}

/** Root position only (no rotation or muscles), into out. */
export function samplePosition(tr: MemberTrack, t: number, out: Vec3): boolean {
  const b = bracket(tr, t);
  if (!b) return false;
  const [lo, hi, k] = b;
  for (let c = 0; c < 3; c++) out[c] = tr.pos[lo * 3 + c] + (tr.pos[hi * 3 + c] - tr.pos[lo * 3 + c]) * k;
  return true;
}

export function sampleTrack(tr: MemberTrack, t: number, out?: Float32Array): Sample | null {
  const br = bracket(tr, t);
  if (!br) return null;
  const [lo, hi, k, blend] = br;
  const p = (i: number, c: number) => tr.pos[i * 3 + c];
  const pos: Vec3 = [0, 1, 2].map((c) => p(lo, c) + (p(hi, c) - p(lo, c)) * k) as Vec3;
  const q = (i: number): Quat => [tr.rot[i * 4], tr.rot[i * 4 + 1], tr.rot[i * 4 + 2], tr.rot[i * 4 + 3]];
  const rot = qslerp(q(lo), q(hi), k);
  const muscles = out ?? new Float32Array(MUSCLE_COUNT);
  const a = lo * MUSCLE_COUNT;
  const b = hi * MUSCLE_COUNT;
  for (let i = 0; i < MUSCLE_COUNT; i++) {
    muscles[i] = (tr.muscles[a + i] + (tr.muscles[b + i] - tr.muscles[a + i]) * k) / 1000;
  }
  return { pos, rot, muscles, blend };
}

/** Loads chunks on demand and keeps a small cache around the playhead (ChunkCache). */
export class ChunkStore {
  private chunks: ChunkCache<Chunk>;
  /** The chunk numbers the index has (isReady: a gap has nothing to wait for). */
  private readonly have: Set<number>;

  constructor(base: string, readonly index: LiveIndex) {
    this.have = new Set(index.chunks.map((c) => Math.round(c.start / index.chunkSeconds)));
    this.chunks = new ChunkCache(
      "motion",
      (i) => {
        const meta = index.chunks.find((c) => Math.round(c.start / index.chunkSeconds) === i);
        return meta ? `${base}/${meta.file}` : null;
      },
      parseChunk,
      false,
    );
  }

  /** Counts chunks that finished loading (the viewer redraws when one lands while paused). */
  get version(): number {
    return this.chunks.version;
  }

  chunkAt(t: number): number {
    return Math.max(0, Math.floor(t / this.index.chunkSeconds));
  }

  /** Make sure the chunks around t are loading; drop far-away ones. */
  prefetch(t: number) {
    this.chunks.prefetch(this.chunkAt(t));
  }

  /** Track for a member at time t if its chunk is loaded (neighbouring chunk near the edges). */
  sample(cid: number, t: number, out?: Float32Array): Sample | null {
    const i = this.chunkAt(t);
    for (const j of [i, i - 1, i + 1]) {
      const tr = this.chunks.get(j)?.get(cid);
      if (tr) {
        const s = sampleTrack(tr, t, out);
        if (s) return s;
      }
    }
    return null;
  }

  /** A member's root position at t into out, if its chunk is loaded (cheap: no muscles). */
  samplePosition(cid: number, t: number, out: Vec3): boolean {
    const i = this.chunkAt(t);
    for (const j of [i, i - 1, i + 1]) {
      const tr = this.chunks.get(j)?.get(cid);
      if (tr && samplePosition(tr, t, out)) return true;
    }
    return false;
  }

  isReady(t: number): boolean {
    // no chunk there: nothing to wait for (a With×MEETS without a 3D member has no motion at all)
    const i = this.chunkAt(t);
    return this.chunks.has(i) || !this.have.has(i);
  }

  stats(): ChunkCacheStats {
    return this.chunks.stats();
  }
}
