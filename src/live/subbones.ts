/**
 * Helper ("sub") bones for the Fes×LIVE viewer. The motion packet carries the local transforms of
 * the costume's twist/bend helper bones (SubBoneReference: 16 positions, 26 rotations), computed on
 * the performer's side; applying them fixes elbow/wrist/knee deformation.
 *
 * sub/chunk_NNNN.bin (scripts/alst_export.py --subbones), little-endian: "LLS1", u16 version,
 * u16 members; per member: u16 id, u16 reserved, u32 n, f32 time[n], i16 pos[n][16][3] (0.1 mm),
 * i16 rot[n][26][4] (x32767), padding to 4. Unity local space.
 */
import { MAX_BLEND_GAP } from "./motion";
import { ChunkCache, type ChunkCacheStats } from "./chunkCache";

export const SUB_MOVE = 16;
export const SUB_ROTATE = 26;

interface SubTrack {
  times: Float32Array;
  pos: Int16Array;
  rot: Int16Array;
}

export interface SubSample {
  pos: Float32Array; // 16 * 3, meters
  rot: Float32Array; // 26 * 4, normalized
}

/** A sub-bone chunk: per member, frame times and packed positions/rotations (views onto the download). */
function parseSubChunk(buf: ArrayBuffer): Map<number, SubTrack> {
  const dv = new DataView(buf);
  const members = dv.getUint16(6, true);
  let o = 8;
  const out = new Map<number, SubTrack>();
  for (let m = 0; m < members; m++) {
    const cid = dv.getUint16(o, true);
    const n = dv.getUint32(o + 4, true);
    o += 8;
    const times = new Float32Array(buf, o, n);
    o += n * 4;
    const pos = new Int16Array(buf, o, n * SUB_MOVE * 3);
    o += n * SUB_MOVE * 3 * 2;
    const rot = new Int16Array(buf, o, n * SUB_ROTATE * 4);
    o += n * SUB_ROTATE * 4 * 2;
    o = (o + 3) & ~3;
    out.set(cid, dropResetSubFrames({ times, pos, rot }));
  }
  return out;
}

export class SubBoneStore {
  private chunks: ChunkCache<Map<number, SubTrack>>;
  private out: SubSample = { pos: new Float32Array(SUB_MOVE * 3), rot: new Float32Array(SUB_ROTATE * 4) };

  constructor(base: string, private chunkSeconds: number) {
    this.chunks = new ChunkCache("sub-bone", (i) => `${base}/sub/chunk_${String(i).padStart(4, "0")}.bin`, parseSubChunk);
  }

  /** Counts chunks that finished loading (the viewer redraws when one lands while paused). */
  get version(): number {
    return this.chunks.version;
  }

  prefetch(t: number) {
    this.chunks.prefetch(Math.floor(t / this.chunkSeconds));
  }

  stats(): ChunkCacheStats {
    return this.chunks.stats();
  }


  /**
   * Interpolated helper-bone transforms (reused buffer), or null if not loaded. blend: the body's
   * sample is blending (motion.ts Sample.blend); when it holds across a teleport, so do these.
   */
  sample(cid: number, t: number, blend = true): SubSample | null {
    const i = Math.floor(t / this.chunkSeconds);
    const tr = this.chunks.get(i)?.get(cid);
    if (!tr || tr.times.length === 0) return null;
    let lo = 0;
    let hi = tr.times.length - 1;
    if (t <= tr.times[0]) hi = 0;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (tr.times[mid] <= t) lo = mid;
      else hi = mid;
    }
    const span = tr.times[hi] - tr.times[lo];
    // a gap or the body holding: hold the earlier frame, snap to the later one when it arrives
    const k = blend && span > 0 && span <= MAX_BLEND_GAP ? Math.min(1, Math.max(0, (t - tr.times[lo]) / span))
      : t < tr.times[hi] ? 0 : 1;
    const { pos, rot } = this.out;
    for (let c = 0; c < SUB_MOVE * 3; c++) {
      const a = tr.pos[lo * SUB_MOVE * 3 + c];
      pos[c] = (a + (tr.pos[hi * SUB_MOVE * 3 + c] - a) * k) / 10000;
    }
    for (let b = 0; b < SUB_ROTATE; b++) {
      const ao = (lo * SUB_ROTATE + b) * 4;
      const bo = (hi * SUB_ROTATE + b) * 4;
      const dot = tr.rot[ao] * tr.rot[bo] + tr.rot[ao + 1] * tr.rot[bo + 1] + tr.rot[ao + 2] * tr.rot[bo + 2] + tr.rot[ao + 3] * tr.rot[bo + 3];
      const s = dot < 0 ? -1 : 1;
      let n = 0;
      for (let c = 0; c < 4; c++) {
        const v = tr.rot[ao + c] * (1 - k) + s * tr.rot[bo + c] * k;
        rot[b * 4 + c] = v;
        n += v * v;
      }
      n = Math.sqrt(n) || 1;
      for (let c = 0; c < 4; c++) rot[b * 4 + c] /= n;
    }
    return this.out;
  }
}

/**
 * The helper-bone side of the tracking-restart frames (motion.ts dropResetFrames): their rotations are
 * almost all exactly identity (92% of the 26, against about 15% in a real frame), so a frame where at
 * least three quarters are goes.
 */
function dropResetSubFrames(tr: SubTrack): SubTrack {
  const n = tr.times.length;
  const reset = (i: number) => {
    let ident = 0;
    for (let b = 0; b < SUB_ROTATE; b++) {
      const o = (i * SUB_ROTATE + b) * 4;
      if (Math.abs(tr.rot[o]) <= 2 && Math.abs(tr.rot[o + 1]) <= 2 && Math.abs(tr.rot[o + 2]) <= 2 && Math.abs(tr.rot[o + 3]) >= 32760) ident++;
    }
    return ident >= SUB_ROTATE * 0.75;
  };
  const keep: number[] = [];
  for (let i = 0; i < n; i++) if (!reset(i)) keep.push(i);
  if (keep.length === n) return tr;
  const times = new Float32Array(keep.length);
  const pos = new Int16Array(keep.length * SUB_MOVE * 3);
  const rot = new Int16Array(keep.length * SUB_ROTATE * 4);
  keep.forEach((i, k) => {
    times[k] = tr.times[i];
    pos.set(tr.pos.subarray(i * SUB_MOVE * 3, (i + 1) * SUB_MOVE * 3), k * SUB_MOVE * 3);
    rot.set(tr.rot.subarray(i * SUB_ROTATE * 4, (i + 1) * SUB_ROTATE * 4), k * SUB_ROTATE * 4);
  });
  return { times, pos, rot };
}
