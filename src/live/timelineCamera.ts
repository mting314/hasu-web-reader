/**
 * The song timelines' camera work (camera/<timeline>.json, scripts/export_live_timeline_camera.py): what
 * the broadcast shows while its switcher is on CameraType 10 (Timeline).
 *
 * Each camera is an orbit rig, `Cam_X / Cam_Move / Cam_RotY / Cam_RotX / Cam_PosZ / Cam_Offset /
 * Cam_Rot / Cam`, animated by its AnimationTrack's clips (local positions, euler angles, the Camera's
 * field of view). The ActiveCameraTrack's clips say which rig is on air and where its root goes: the
 * weighted mean of some members' bones, damped (Inspix.Timeline.LiveCameraTrackCore; see
 * TimelineCameraPlayer.root). Everything here is Unity space (left-handed); the stage converts.
 */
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
  t0: number;
  frames: number;
  /** "<rig path>/p" (3 per frame), "<rig path>/e" (3, degrees), "<rig path>/fov" (1); one frame if constant. */
  channels: Record<string, number[]>;
}

interface TimelineCam {
  rest: Record<string, Pose7>;
  fov: number;
  clips: CameraClip[];
}

export interface ActiveClip {
  start: number;
  end: number;
  camera: string;
  /** 0 base point tracking (the rig root follows the members), 1 look-at point tracking. */
  mode: number;
  /** [characterId, HumanBodyBones, weight] */
  points: [number, number, number][];
  complex: boolean;
  ignoreHeight: boolean;
  smooth: number;
  update: boolean;
  aimRoot: string;
  aim: string;
}

export interface TimelineCameraJson {
  format: string;
  parent: Pose7;
  cameras: Record<string, TimelineCam>;
  active: ActiveClip[];
}

/** HumanBodyBones order (Unity), for trackingPoints' bone numbers -> avatar bone names. */
export const HUMAN_BODY_BONES = [
  "Hips", "LeftUpperLeg", "RightUpperLeg", "LeftLowerLeg", "RightLowerLeg", "LeftFoot", "RightFoot", "Spine",
  "Chest", "Neck", "Head", "LeftShoulder", "RightShoulder", "LeftUpperArm", "RightUpperArm", "LeftLowerArm",
  "RightLowerArm", "LeftHand", "RightHand", "LeftToes", "RightToes", "LeftEye", "RightEye", "Jaw",
];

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

const compose = (a: { p: Vec3; q: Quat }, p: Vec3, q: Quat) => ({ p: add(a.p, qrot(a.q, p)), q: qmul(a.q, q) });
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/**
 * The rig's camera pose at timeline time t, relative to the rig root (Cam_X), plus the look-at nodes'
 * offsets: each node's rest transform with whatever the clip animates replaced.
 */
export function rigPose(cam: TimelineCam, t: number): { camera: { p: Vec3; q: Quat }; fov: number; aim: Map<string, { p: Vec3; q: Quat }> } {
  const clip = clipAt(cam.clips, t);
  const f = clip ? ((Math.min(t, clip.end) - clip.start) * clip.scale + clip.clipIn - clip.t0) * clip.rate : 0;
  const v3: number[] = [0, 0, 0];
  const v1: number[] = [0];
  const world = new Map<string, { p: Vec3; q: Quat }>();
  world.set("", { p: [0, 0, 0], q: [0, 0, 0, 1] }); // the root: placed by the caller
  let fov = cam.fov;
  // rest keys are parents first (the exporter walks the hierarchy depth-first)
  for (const [path, r] of Object.entries(cam.rest)) {
    if (!path) continue;
    let p: Vec3 = [r[0], r[1], r[2]];
    let q: Quat = [r[3], r[4], r[5], r[6]];
    const pc = clip?.channels[`${path}/p`];
    if (pc) p = sample(pc, 3, f, v3).slice() as Vec3;
    const ec = clip?.channels[`${path}/e`];
    if (ec) q = unityEuler(sample(ec, 3, f, v3).slice() as Vec3);
    const fc = clip?.channels[`${path}/fov`];
    if (fc) fov = sample(fc, 1, f, v1)[0];
    const parent = world.get(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")!;
    world.set(path, compose(parent, p, q));
  }
  const camPath = Object.keys(cam.rest).find((k) => k.endsWith("/Cam")) ?? "";
  const aim = new Map([...world].filter(([k]) => k.startsWith("Aim_")));
  return { camera: world.get(camPath)!, fov, aim };
}

const lerp3 = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/** Unity's Quaternion.LookRotation(forward) (up = world up), left-handed. */
function lookRotation(d: Vec3): Quat {
  const n = Math.hypot(d[0], d[1], d[2]);
  if (n < 1e-5) return [0, 0, 0, 1];
  const f: Vec3 = [d[0] / n, d[1] / n, d[2] / n];
  let r: Vec3 = [f[2], 0, -f[0]]; // cross(up, f)
  const rn = Math.hypot(r[0], r[2]);
  r = rn < 1e-6 ? [1, 0, 0] : [r[0] / rn, 0, r[2] / rn];
  const u: Vec3 = [f[1] * r[2] - f[2] * r[1], f[2] * r[0] - f[0] * r[2], f[0] * r[1] - f[1] * r[0]]; // cross(f, r)
  // columns right, up, forward
  const [m00, m10, m20, m01, m11, m21, m02, m12, m22] = [r[0], r[1], r[2], u[0], u[1], u[2], f[0], f[1], f[2]];
  const tr = m00 + m11 + m22;
  let q: Quat;
  if (tr > 0) {
    const k = Math.sqrt(tr + 1) * 2;
    q = [(m21 - m12) / k, (m02 - m20) / k, (m10 - m01) / k, 0.25 * k];
  } else if (m00 >= m11 && m00 >= m22) {
    const k = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [0.25 * k, (m01 + m10) / k, (m02 + m20) / k, (m21 - m12) / k];
  } else if (m11 >= m22) {
    const k = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / k, 0.25 * k, (m12 + m21) / k, (m02 - m20) / k];
  } else {
    const k = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / k, (m12 + m21) / k, 0.25 * k, (m10 - m01) / k];
  }
  const qn = Math.hypot(q[0], q[1], q[2], q[3]);
  return [q[0] / qn, q[1] / qn, q[2] / qn, q[3] / qn];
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
  const a = [target[0] - pos[0], target[1] - pos[1], target[2] - pos[2]];
  const b = [out[0] - target[0], out[1] - target[1], out[2] - target[2]];
  if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] > 0) {
    for (let i = 0; i < 3; i++) {
      vel[i] = 0;
      out[i] = target[i];
    }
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

/**
 * Plays a live's song camera timelines, following Inspix.Timeline.ActiveCameraMixerBehaviour and
 * LiveCameraTrackCore (5.1.0; the RVAs are in CLAUDE.md "Timeline cameras"). Per frame, after the members
 * are posed: the clips in force (clip1 = the earlier, clip2 = one blending in), each with a base point
 * tracker, then the camera rig of clip1 with its root moved onto its base point.
 *
 * Stateful like the game (SmoothDamp over the frames shown): a jump in time (a seek, a step back, a
 * pause longer than a moment) snaps every tracker to its target, as a clip start does in the game.
 */
export class TimelineCameraPlayer {
  private cache = new Map<string, Promise<void>>();
  private ready = new Map<string, TimelineCameraJson | null>();
  private trackers: Tracker[] = [];
  private lastKey = "";
  private lastT = NaN;

  constructor(private liveBase: string, private onLoad: () => void) {}

  private load(timeline: string) {
    if (this.cache.has(timeline)) return;
    this.cache.set(
      timeline,
      fetch(`${this.liveBase}/camera/${timeline}.json`)
        .then((r) => (r.ok ? (r.json() as Promise<TimelineCameraJson>) : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((j) => {
          this.ready.set(timeline, j);
          this.onLoad();
        })
        .catch(() => {
          setTimeout(() => this.cache.delete(timeline), RETRY_MS);
        }),
    );
  }

  /** Start loading a timeline's camera (when its segment is near). */
  prefetch(timeline: string) {
    this.load(timeline);
  }

  /**
   * The on-air camera at time t of a song timeline (t from the timeline's start), or null while its camera
   * file loads or before its first clip (the game then shows its reference camera).
   */
  pose(timeline: string, t: number, bone: BoneLookup): CameraPose | null {
    const json = this.ready.get(timeline);
    if (!json) {
      this.load(timeline);
      return null;
    }
    const dt = t - this.lastT;
    if (timeline !== this.lastKey || !(dt >= 0 && dt < 0.25)) this.trackers = []; // a jump: snap
    this.lastKey = timeline;
    this.lastT = t;

    // ActiveCameraMixerBehaviour.ProcessFrame: the first two clips with weight >= 0.01; none -> the last pair holds
    const live = json.active.filter((c) => c.start <= t && t < c.end);
    let clip1: ActiveClip | null = live[0] ?? null;
    let clip2: ActiveClip | null = live[1] ?? null;
    if (!clip1) {
      clip1 = [...json.active].reverse().find((c) => c.start <= t) ?? null;
      clip2 = null;
    }
    if (!clip1) return null;
    // clip1's weight while clip2 mixes in over their overlap
    const w1 = clip2 ? 1 - easeInOut(Math.min(1, Math.max(0, (t - clip2.start) / Math.max(1e-6, clip1.end - clip2.start)))) : 1;

    const b1 = this.track(clip1, bone, dt);
    const b2 = clip2 ? this.track(clip2, bone, dt) : null;
    this.trackers = this.trackers.filter((k) => k.clip === clip1 || k.clip === clip2);

    if (clip2 && b2 && clip2.camera === clip1.camera && clip1.mode === 0 && clip2.mode === 0) {
      return this.build(json, clip1, t, lerp3(b2, b1, w1), null);
    }
    if (clip2 && b2 && clip2.camera === clip1.camera && clip1.mode === 1 && clip2.mode === 1 && clip1.aim === clip2.aim && clip1.aimRoot === clip2.aimRoot) {
      return this.build(json, clip1, t, b1, lerp3(b2, b1, w1));
    }
    if (clip2 && b2 && w1 < 0.5) {
      // the game cross-dissolves two cameras (AlphaBlendCamera); one view here, cut halfway through
      return this.build(json, clip2, t, b2, clip2.mode === 1 ? b2 : null);
    }
    return this.build(json, clip1, t, b1, clip1.mode === 1 ? b1 : null);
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

  /**
   * ActiveCameraMixerBehaviour.BuildCameraState: the rig with its root (AnimationRoot, whose rotation is
   * left as authored) at `root`; a look-at shot instead keeps the camera at its offset from the root as if
   * the root were at the origin, moves the aim root onto `lookAt` and turns the camera to the aim target.
   */
  private build(json: TimelineCameraJson, clip: ActiveClip, t: number, root: Vec3, lookAt: Vec3 | null): CameraPose | null {
    const cam = json.cameras[clip.camera];
    if (!cam) return null;
    const rp = rigPose(cam, t);
    const r = cam.rest[""];
    const rootQ = qmul([json.parent[3], json.parent[4], json.parent[5], json.parent[6]], [r[3], r[4], r[5], r[6]]);
    const offset = qrot(rootQ, rp.camera.p);
    if (!lookAt) return { position: add(root, offset), rotation: qmul(rootQ, rp.camera.q), fov: rp.fov };
    const aimRoot = rp.aim.get(clip.aimRoot);
    const aimMove = rp.aim.get(`${clip.aimRoot}/${clip.aim}`);
    const aim = aimRoot && aimMove ? add(lookAt, qrot(rootQ, [aimMove.p[0] - aimRoot.p[0], aimMove.p[1] - aimRoot.p[1], aimMove.p[2] - aimRoot.p[2]])) : lookAt;
    return { position: offset, rotation: lookRotation([aim[0] - offset[0], aim[1] - offset[1], aim[2] - offset[2]]), fov: rp.fov };
  }
}
