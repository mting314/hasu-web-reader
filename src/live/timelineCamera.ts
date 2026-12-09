/**
 * The song timelines' camera work (camera/<timeline>.json, scripts/export_live_timeline_camera.py): what
 * the broadcast shows while its switcher is on CameraType 10 (Timeline).
 *
 * Each camera is an orbit rig, `Cam_X / Cam_Move / Cam_RotY / Cam_RotX / Cam_PosZ / Cam_Offset /
 * Cam_Rot / Cam`, animated by its AnimationTrack's clips (local positions, euler angles, the Camera's
 * field of view). The ActiveCameraTrack's clips say which rig is on air and where its root goes: the
 * weighted mean of some members' bones, damped (Inspix.Timeline.LiveCameraTrackCore; see
 * TimelineCameraPlayer). Everything here is Unity space (left-handed); the stage converts.
 */
import * as THREE from "three";
import { qmul, qrot, type Quat, type Vec3 } from "./humanoid";
import { unityEuler, type CameraPose } from "./broadcastCamera";
import { RETRY_MS } from "./chunkCache";

/** [px, py, pz, qx, qy, qz, qw], a local transform. */
type Pose7 = [number, number, number, number, number, number, number];

interface CameraClip {
  start: number;
  end: number;
  clipIn: number;
  scale: number;
  rate: number;
  /** The clip's first frame time (its m_StartTime): channel frame 0. */
  t0: number;
  frames: number;
  /** "<rig path>/p" (3 per frame), "<rig path>/e" (3, degrees), "<rig path>/fov" (1); one frame if constant. */
  channels: Record<string, number[]>;
}

interface TimelineCam {
  /** The rig's parent in timeline space. */
  parent: Pose7;
  /** Local rest pose per rig node, parents first, keyed by the path below the rig ("" = the rig root). */
  rest: Record<string, Pose7>;
  fov: number;
  clips: CameraClip[];
}

export interface ActiveClip {
  start: number;
  end: number;
  /** Scene path of the rig on air (a key of cameras). */
  camera: string;
  /** 0 base point tracking (the rig root follows the members), 1 look-at point tracking. */
  mode: number;
  /** [characterId, HumanBodyBones, weight] */
  points: [number, number, number][];
  complex: boolean;
  ignoreHeight: boolean;
  smooth: number;
  update: boolean;
  /** Scene paths of the look-at root and target (possibly another rig's Aim_ nodes), "" if none. */
  aimRoot: string;
  aim: string;
}

export interface TimelineCameraJson {
  format: string;
  cameras: Record<string, TimelineCam>;
  active: ActiveClip[];
}

/** A rig ready to pose: its nodes in hierarchy order with their parents' indexes, and its root rotation. */
interface Rig {
  cam: TimelineCam;
  paths: string[];
  parents: number[];
  rest: { p: Vec3; q: Quat }[];
  index: Map<string, number>;
  /** The Camera's node. */
  camNode: number;
  /** World rotation of the rig root: its parent's rotation times its own (the base point only moves it). */
  rootQ: Quat;
}

function makeRig(cam: TimelineCam): Rig {
  const paths = Object.keys(cam.rest);
  const index = new Map(paths.map((p, i) => [p, i]));
  const parents = paths.map((p) => (p ? (index.get(p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") ?? 0) : -1));
  const rest = paths.map((p) => {
    const r = cam.rest[p];
    return { p: [r[0], r[1], r[2]] as Vec3, q: [r[3], r[4], r[5], r[6]] as Quat };
  });
  const r = cam.rest[""];
  return {
    cam, paths, parents, rest, index,
    camNode: Math.max(0, paths.findIndex((p) => p.endsWith("/Cam"))),
    rootQ: qmul([cam.parent[3], cam.parent[4], cam.parent[5], cam.parent[6]], [r[3], r[4], r[5], r[6]]),
  };
}

/** Channel value at frame position f (linear between frames, held past the ends); n values per frame. */
function sample(ch: number[], n: number, f: number, out: number[]): number[] {
  const frames = ch.length / n;
  if (frames <= 1) {
    for (let i = 0; i < n; i++) out[i] = ch[i];
    return out;
  }
  const x = Math.min(Math.max(f, 0), frames - 1);
  const a = Math.floor(x);
  const b = Math.min(a + 1, frames - 1);
  const k = x - a;
  for (let i = 0; i < n; i++) out[i] = ch[a * n + i] + (ch[b * n + i] - ch[a * n + i]) * k;
  return out;
}

/** The rig clip in force at timeline time t: the one containing t, else the last one before it (held), else the first. */
function clipAt(clips: CameraClip[], t: number): CameraClip | null {
  let found: CameraClip | null = null;
  for (const c of clips) {
    if (c.start <= t) found = c;
    else break;
  }
  return found ?? clips[0] ?? null;
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const lerp3 = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/**
 * Every rig node's pose at timeline time t relative to the rig root (positions `p`, rotations `q`), plus the
 * Camera's field of view: each node's rest transform with whatever the clip animates replaced.
 */
function rigPose(rig: Rig, t: number): { p: Vec3[]; q: Quat[]; fov: number } {
  const clip = clipAt(rig.cam.clips, t);
  const f = clip ? ((Math.min(t, clip.end) - clip.start) * clip.scale + clip.clipIn - clip.t0) * clip.rate : 0;
  const v3 = [0, 0, 0];
  const v1 = [0];
  const n = rig.paths.length;
  const p: Vec3[] = new Array(n);
  const q: Quat[] = new Array(n);
  let fov = rig.cam.fov;
  for (let i = 0; i < n; i++) {
    let lp = rig.rest[i].p;
    let lq = rig.rest[i].q;
    if (clip && i > 0) {
      const path = rig.paths[i];
      const pc = clip.channels[`${path}/p`];
      if (pc) lp = sample(pc, 3, f, v3).slice(0, 3) as Vec3;
      const ec = clip.channels[`${path}/e`];
      if (ec) lq = unityEuler(sample(ec, 3, f, v3) as unknown as Vec3);
      const fc = clip.channels[`${path}/fov`];
      if (fc) fov = sample(fc, 1, f, v1)[0];
    }
    const k = rig.parents[i];
    if (k < 0) {
      p[i] = [0, 0, 0]; // the root: placed by the caller
      q[i] = [0, 0, 0, 1];
    } else {
      p[i] = add(p[k], qrot(q[k], lp));
      q[i] = qmul(q[k], lq);
    }
  }
  return { p, q, fov };
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _r = new THREE.Vector3();
const _u = new THREE.Vector3();
const _f = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * Unity's Quaternion.LookRotation(d) with world up: the rotation whose forward (+z) is d. Unity is left-handed,
 * so right = up × forward and up' = forward × right; three builds the quaternion from that basis.
 */
function lookRotation(d: Vec3): Quat {
  _f.set(d[0], d[1], d[2]);
  if (_f.lengthSq() < 1e-10) return [0, 0, 0, 1];
  _f.normalize();
  _r.crossVectors(UP, _f);
  if (_r.lengthSq() < 1e-12) _r.set(1, 0, 0);
  _r.normalize();
  _u.crossVectors(_f, _r);
  _q.setFromRotationMatrix(_m.makeBasis(_r, _u, _f));
  return [_q.x, _q.y, _q.z, _q.w];
}

/** Unity's Vector3.SmoothDamp with no speed limit, in place on (pos, vel). */
function smoothDamp(pos: Vec3, vel: Vec3, target: Vec3, smoothTime: number, dt: number) {
  const st = Math.max(0.0001, smoothTime);
  const omega = 2 / st;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const out: Vec3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const change = pos[i] - target[i];
    const temp = (vel[i] + omega * change) * dt;
    vel[i] = (vel[i] - omega * temp) * exp;
    out[i] = target[i] + (change + temp) * exp;
  }
  // don't overshoot the target
  const a = sub(target, pos);
  const b = sub(out, target);
  if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] > 0) {
    out[0] = target[0];
    out[1] = target[1];
    out[2] = target[2];
    vel[0] = vel[1] = vel[2] = 0;
  }
  pos[0] = out[0];
  pos[1] = out[1];
  pos[2] = out[2];
}

/** Timeline's default mix curve (AnimationCurve.EaseInOut(0, 0, 1, 1)): 3k² − 2k³. */
const easeInOut = (k: number) => k * k * (3 - 2 * k);

/** World position (Unity space) of a member's HumanBodyBones bone, or null while she isn't there. */
export type BoneLookup = (characterId: number, bone: number) => Vec3 | null;

interface Tracker {
  clip: ActiveClip;
  pos: Vec3;
  vel: Vec3;
}

interface Loaded {
  json: TimelineCameraJson;
  rigs: Map<string, Rig>;
}

/**
 * Plays a live's song camera timelines, following Inspix.Timeline.ActiveCameraMixerBehaviour and
 * LiveCameraTrackCore (5.1.0; CLAUDE.md "Timeline cameras"). Per frame, after the members are posed: the
 * clips in force (clip1 = the earlier, clip2 = one blending in), each with a base point tracker, then the
 * camera rig of clip1 with its root moved onto its base point.
 *
 * Stateful like the game (SmoothDamp over the frames shown): a jump in time (a seek, a step back, a pause
 * longer than a moment) snaps every tracker to its target, as a clip start does in the game.
 */
export class TimelineCameraPlayer {
  private pending = new Map<string, Promise<void>>();
  private ready = new Map<string, Loaded | null>();
  private trackers: Tracker[] = [];
  private lastKey = "";
  private lastT = NaN;

  constructor(private liveBase: string, private onLoad: () => void) {}

  /** Start loading a timeline's camera; a missing file (404) isn't asked for again, other failures are retried. */
  private load(timeline: string) {
    if (this.ready.has(timeline) || this.pending.has(timeline)) return;
    this.pending.set(
      timeline,
      fetch(`${this.liveBase}/camera/${timeline}.json`)
        .then(async (r) => {
          if (r.status === 404) {
            this.ready.set(timeline, null);
            return;
          }
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const json = (await r.json()) as TimelineCameraJson;
          const rigs = new Map(Object.entries(json.cameras).map(([k, c]) => [k, makeRig(c)]));
          this.ready.set(timeline, { json, rigs });
          this.onLoad();
        })
        .catch(() => new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS)))
        .finally(() => this.pending.delete(timeline)),
    );
  }

  /** Load the timelines playing now and next, and drop the others (0.5–1.7 MB each). */
  keep(current: string | null, next: string | null) {
    for (const k of [...this.ready.keys()]) if (k !== current && k !== next && this.ready.get(k)) this.ready.delete(k);
    if (next) this.load(next);
  }

  /**
   * The on-air camera at time t of a song timeline (t from the timeline's start), or null while its camera
   * file loads, if it has none, or before its first clip (the game then shows its reference camera).
   */
  pose(timeline: string, t: number, bone: BoneLookup): CameraPose | null {
    const loaded = this.ready.get(timeline);
    if (!loaded) {
      this.load(timeline);
      return null;
    }
    const { json } = loaded;
    const dt = t - this.lastT;
    if (timeline !== this.lastKey || !(dt >= 0 && dt < 0.25)) this.trackers = []; // a jump: snap
    this.lastKey = timeline;
    this.lastT = t;

    // ActiveCameraMixerBehaviour.ProcessFrame: the first two clips with weight >= 0.01; none -> the last clip holds
    let clip1: ActiveClip | null = null;
    let clip2: ActiveClip | null = null;
    let last: ActiveClip | null = null;
    for (const c of json.active) {
      if (c.start > t) break;
      last = c;
      if (t < c.end) {
        if (!clip1) clip1 = c;
        else if (!clip2) clip2 = c;
      }
    }
    clip1 ??= last;
    if (!clip1) return null;
    // clip1's weight while clip2 mixes in over their overlap
    const w1 = clip2 ? 1 - easeInOut(Math.min(1, Math.max(0, (t - clip2.start) / Math.max(1e-6, clip1.end - clip2.start)))) : 1;

    const b1 = this.track(clip1, bone, dt);
    const b2 = clip2 ? this.track(clip2, bone, dt) : null;
    this.trackers = this.trackers.filter((k) => k.clip === clip1 || k.clip === clip2);

    if (clip2 && b2 && clip2.camera === clip1.camera && clip1.mode === 0 && clip2.mode === 0) {
      return this.build(loaded, clip1, t, lerp3(b2, b1, w1), null);
    }
    if (clip2 && b2 && clip2.camera === clip1.camera && clip1.mode === 1 && clip2.mode === 1 && clip1.aim === clip2.aim && clip1.aimRoot === clip2.aimRoot) {
      return this.build(loaded, clip1, t, b1, lerp3(b2, b1, w1));
    }
    if (clip2 && b2 && w1 < 0.5) {
      // the game cross-dissolves two cameras (AlphaBlendCamera); one view here, cut halfway through
      return this.build(loaded, clip2, t, b2, clip2.mode === 1 ? b2 : null);
    }
    return this.build(loaded, clip1, t, b1, clip1.mode === 1 ? b1 : null);
  }

  /** AvatarTracePosition: the clip's base point, damped (SmoothDamp) or frozen at its start. */
  private track(clip: ActiveClip, bone: BoneLookup, dt: number): Vec3 {
    const { target, complete } = this.target(clip, bone);
    let k = this.trackers.find((x) => x.clip === clip);
    if (!k) {
      k = { clip, pos: [...target], vel: [0, 0, 0] }; // SetForNewClip: snap
      this.trackers.push(k);
    } else if (!complete) {
      k.pos = [...target]; // a member missing: shouldReset, snap every frame
      k.vel = [0, 0, 0];
    } else if (clip.update) {
      smoothDamp(k.pos, k.vel, target, clip.smooth, dt);
    }
    return k.pos;
  }

  /** LiveCameraTrackCore.CalculateCurrentTargetPosition (complex path; the simple one is always the origin). */
  private target(clip: ActiveClip, bone: BoneLookup): { target: Vec3; complete: boolean } {
    const pts = clip.complex ? clip.points : [];
    let p: Vec3 = [0, 0, 0];
    let complete = true;
    if (pts.length === 1) {
      const b = bone(pts[0][0], pts[0][1]);
      if (b) p = [...b];
      else complete = false;
    } else if (pts.length > 1) {
      let sum = 0;
      const acc: Vec3 = [0, 0, 0];
      for (const [cid, bi, w] of pts) {
        const b = bone(cid, bi);
        if (!b) {
          complete = false;
          continue;
        }
        sum += w;
        for (let i = 0; i < 3; i++) acc[i] += b[i] * w;
      }
      if (sum > 0) p = [acc[0] / sum, acc[1] / sum, acc[2] / sum];
    }
    if (clip.ignoreHeight) p[1] = 0;
    return { target: p, complete };
  }

  /** The rig holding a scene path (a camera's key is a prefix of its nodes' paths), and the node's index. */
  private node(loaded: Loaded, path: string): { rig: Rig; i: number } | null {
    for (const [key, rig] of loaded.rigs) {
      if (path !== key && !path.startsWith(`${key}/`)) continue;
      const i = rig.index.get(path.slice(key.length + 1));
      if (i !== undefined) return { rig, i };
    }
    return null;
  }

  /**
   * ActiveCameraMixerBehaviour.BuildCameraState: the rig with its root (AnimationRoot, whose rotation is
   * left as authored) at `root`; a look-at shot instead keeps the camera at its offset from the root as if
   * the root were at the origin, moves the aim root onto `lookAt` and turns the camera to the aim target
   * (which may belong to another rig).
   */
  private build(loaded: Loaded, clip: ActiveClip, t: number, root: Vec3, lookAt: Vec3 | null): CameraPose | null {
    const rig = loaded.rigs.get(clip.camera);
    if (!rig) return null;
    const pose = rigPose(rig, t);
    const offset = qrot(rig.rootQ, pose.p[rig.camNode]);
    if (!lookAt) return { position: add(root, offset), rotation: qmul(rig.rootQ, pose.q[rig.camNode]), fov: pose.fov };
    let aim = lookAt;
    const aimRoot = this.node(loaded, clip.aimRoot);
    const aimMove = this.node(loaded, clip.aim);
    if (aimRoot && aimMove && aimRoot.rig === aimMove.rig) {
      const ap = aimRoot.rig === rig ? pose : rigPose(aimRoot.rig, t);
      aim = add(lookAt, qrot(aimRoot.rig.rootQ, sub(ap.p[aimMove.i], ap.p[aimRoot.i])));
    }
    return { position: offset, rotation: lookRotation(sub(aim, offset)), fov: pose.fov };
  }
}
