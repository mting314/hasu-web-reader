/**
 * Lights turned onto members: the game's Inspix.Timeline.LightLookAtTrack ("lookAts" in
 * dmx/<timeline>.json, scripts/export_live_dmx.py). Each track drives one fixture's pan/tilt while its
 * clips play, pointing the light at a member's bone or the weighted mean of several. Like dmx.ts it
 * doesn't use three (Unity space throughout), so the data checks can run it under node.
 *
 * How the game does it (RVAs in the 5.1.0 libil2cpp.so):
 * - LightLookAtMixerBehaviour.ProcessFrame (0x4FF3048): PlayableBlendWeight (0x4FF32C4, threshold
 *   Mathf.Epsilon) takes the first two inputs with any weight, in clip order; with none it leaves the
 *   light to the cues. Each clip's point comes from one of the track's two AvatarTracePositions
 *   (ForgetUnnecessaryCorrectPosition 0x4FF340C frees those of clips no longer playing,
 *   RecordOrGetCorrectValue 0x4FF38F0 hands a free one to a new clip).
 * - AvatarTracePosition: SetForNewClip (0x4FEE1D8) takes the point when the clip first has weight, at
 *   rest. IsFollowing clips then SmoothDamp towards the current point every frame
 *   (UpdateAndGetCurrentPosition 0x4FEE39C, DampedVector3 0x4FEE404, smoothTimeSec); the others keep it
 *   (GetCurrentPositionWithoutUpdate 0x4FEE4A4). The point (CalculateBasePositionWithComplexSetting
 *   0x4FEE75C): one tracking point -> its bone's world position (the origin if the member isn't there);
 *   several -> the weighted mean of those found, a missing one setting shouldResetNextCalculation (the
 *   next update snaps instead of damping); FollowZeroHeight -> y = 0. A bone is
 *   Animator.GetBoneTransform of the member's body (FindTraceObjectByBone 0x4FEEBDC).
 * - OverwriteLightDirection (0x4FF35B8): point = Lerp(p2, p1, w1) with a second clip, else p1; the
 *   direction to it from the setter's transform, normalized, into the setter's frame (the inverse of its
 *   world rotation, RegisterDependency 0x4FF2E0C). With one clip under weight 0.99 it is
 *   Vector3.Slerp(current direction, that, w1). LocalDirectionToRot (0x4FF3840): pan = −atan2(x, z),
 *   tilt = atan2(√(x² + z²), −y), in degrees, to SetPan / SetTilt: the setters (and transforms) the cues
 *   drive, unclamped.
 * - The current direction (CalcCurrentLocalDirection 0x4FF37B4, RotToLocalDirection 0x4FF3994:
 *   AngleAxis(yRot, up) · AngleAxis(xRot, right) · down) is (xRot, yRot) = (−tilt, −pan) from a
 *   FixturePropertySetter's cache, or the pan and tilt transforms' localEulerAngles y and x for any other
 *   setter (the compound ones), which Unity's eulerAngles gives in ZXY order (x in [−90°, 90°]).
 *
 * The viewer applies the aim over the cues' pan/tilt when it draws a frame, rather than inside the
 * engine's frames. The game runs it after the cues in the same frame, so its Slerp starts from the cue's
 * direction, as here, when a cue sets the light's pan/tilt. After a clip the game's setter holds the last
 * aim until a cue writes the light's pan/tilt again (The Buds' Spot_20 at 193 s has no such cue for a
 * while); here the last aim is held until the fixture's next pan/tilt write (Fixture.aimWrites).
 */
import { cross, qconj, qrot, type Quat, type Vec3 } from "./humanoid.ts";
import { smoothDamp } from "./unityMath.ts";

export interface LookAtClipJson {
  /** Seconds from the segment start; mixIn/mixOut as the fixture sequences' clips. */
  start: number;
  end: number;
  mixIn: number;
  mixOut: number;
  /** IsFollowing: damp towards the members every frame, else keep the point taken at the clip's start. */
  follow: boolean;
  /** FollowZeroHeight */
  zeroHeight: boolean;
  smooth: number;
  /** [characterId, HumanBodyBones, weight] */
  points: [number, number, number][];
}

export interface LookAtTrackJson {
  name: string;
  fixture: number;
  /** The bound setter's Transform pid. */
  node: number;
  /** The setter is a FixturePropertySetter (current pan/tilt from its cache, not its transforms). */
  cache: boolean;
  clips: LookAtClipJson[];
}

/** What the aim needs from the stage, in Unity world space. */
export interface LookAtEnv {
  /** Member cid's HumanBodyBones bone at video time t, or null if she isn't there (or not loaded). */
  bone(cid: number, bone: number, t: number): Vec3 | null;
  /** A venue Transform's world position and rotation, by path id. */
  node(pid: number): { pos: Vec3; rot: Quat } | null;
}

/** The light state the aim reads: the fixture's pan/tilt axes and the cues' pan/tilt this frame. */
export interface AimedFixture {
  j: { pan?: [number, number[]]; tilt?: [number, number[]] };
  s: { pan: number; tilt: number };
  /** Pan/tilt writes by the cues so far. */
  aimWrites: number;
}

/** [pan, tilt] in degrees */
export type PanTilt = [number, number];

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
/** Mathf.Epsilon on ARM (flush-to-zero): FLT_MIN. */
const WEIGHT_EPSILON = 1.17549435e-38;
/** Under this weight a lone clip blends from the light's current direction. */
const FULL_WEIGHT = 0.99;
/** A game frame: a clip with a mix-in first has weight one frame after its start. */
const FRAME = 1 / 60;
/** A step longer than this (or backwards) is a jump (a seek, a step back). Shorter ones, hitches and slow
 *  frames included, play on: the points are kept, and SmoothDamp takes the long step as Unity would. */
const MAX_STEP = 2;

/** Timeline's default mix curve (AnimationCurve.EaseInOut(0, 0, 1, 1)). */
const easeIn = (x: number) => x * x * (3 - 2 * x);

function clipWeight(c: LookAtClipJson, t: number): number {
  if (t < c.start || t > c.end) return 0;
  let w = 1;
  if (c.mixIn > 1e-6) w *= easeIn(Math.min(1, Math.max(0, (t - c.start) / c.mixIn)));
  if (c.mixOut > 1e-6) w *= 1 - easeIn(Math.min(1, Math.max(0, (t - (c.end - c.mixOut)) / c.mixOut)));
  return w;
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3) => Math.sqrt(dot(a, a));
const lerp3 = (a: Vec3, b: Vec3, k: number): Vec3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/** Unity's Vector3.Slerp: the direction rotated from a towards b by t of the angle, the length lerped. */
function slerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  const la = len(a), lb = len(b);
  if (la < 1e-5 || lb < 1e-5) return lerp3(a, b, t);
  const c = dot(a, b) / (la * lb);
  if (c > 1 - 1e-5) return lerp3(a, b, t);
  const an: Vec3 = [a[0] / la, a[1] / la, a[2] / la];
  let axis: Vec3;
  let angle: number;
  if (c < -1 + 1e-5) {
    // opposite: about any axis normal to a (Unity's OrthoNormalVectorFast), half a turn
    axis = Math.abs(an[2]) > Math.SQRT1_2 ? [0, -an[2], an[1]] : [-an[1], an[0], 0];
    angle = Math.PI * t;
  } else {
    axis = cross(a, b);
    angle = Math.acos(c) * t;
  }
  const l = len(axis);
  axis = [axis[0] / l, axis[1] / l, axis[2] / l];
  // Rodrigues (axis ⟂ an): an cos + (axis × an) sin
  const k = cross(axis, an), co = Math.cos(angle), si = Math.sin(angle), m = la + (lb - la) * t;
  return [(an[0] * co + k[0] * si) * m, (an[1] * co + k[1] * si) * m, (an[2] * co + k[2] * si) * m];
}

/** Quaternion.AngleAxis(deg, axis) (axis normalized here). */
function angleAxis(deg: number, axis: number[]): Quat {
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  const h = (deg * D2R) / 2, s = Math.sin(h) / l;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(h)];
}

/** Unity's Quaternion.eulerAngles x and y (ZXY order), in degrees. */
function eulerXY(q: Quat): [number, number] {
  const [x, y, z, w] = q;
  const sx = Math.min(1, Math.max(-1, 2 * (w * x - y * z)));
  return [Math.asin(sx) * R2D, Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y)) * R2D];
}

/** RotToLocalDirection: AngleAxis(yRot, up) · AngleAxis(xRot, right) · down. */
function rotToLocalDirection(xRot: number, yRot: number): Vec3 {
  const sx = Math.sin(xRot * D2R), cx = Math.cos(xRot * D2R), sy = Math.sin(yRot * D2R), cy = Math.cos(yRot * D2R);
  // AngleAxis(xRot, right) · down = (0, −cos x, −sin x); then about up by yRot (Unity: x' = x cos + z sin, z' = −x sin + z cos)
  return [-sx * sy, -cx, -sx * cy];
}

interface Trace {
  clip: LookAtClipJson;
  pos: Vec3;
  vel: Vec3;
  reset: boolean;
  /** Taken without every bone (her motion or rig still loading): taken again until it has them all. */
  pending: boolean;
}

/** Plays one segment's look-at tracks. Stateful like the game (the points and their damping). */
export class LightLookAt {
  private traces = new Map<LookAtTrackJson, (Trace | null)[]>();
  /** Each aimed light's last aim and the cue writes it was made over: held after the clip (see header). */
  private held = new Map<number, { aim: PanTilt; writes: number }>();
  private lastT = NaN;
  readonly tracks: LookAtTrackJson[];

  constructor(tracks: LookAtTrackJson[]) {
    this.tracks = tracks;
  }

  /**
   * The aimed lights' pan/tilt at segment time t (segment start `segStart` in video time), over the cues'
   * values: fixture id -> [pan, tilt] into `out`. Lights no clip is playing on are left out.
   */
  aim(t: number, segStart: number, fixtures: Map<number, AimedFixture>, env: LookAtEnv, out: Map<number, PanTilt>): Map<number, PanTilt> {
    const step = t - this.lastT;
    const jump = !(step >= 0 && step < MAX_STEP);
    if (jump) {
      this.traces.clear(); // points taken anew (at their clips' starts where possible)
      this.held.clear();
    }
    const dt = jump ? 0 : step;
    this.lastT = t;
    for (const track of this.tracks) {
      const fx = fixtures.get(track.fixture);
      if (!fx) continue;
      // PlayableBlendWeight: the first two clips with weight, in the track's order
      let c1: LookAtClipJson | null = null, c2: LookAtClipJson | null = null, w1 = 0;
      for (const c of track.clips) {
        const w = clipWeight(c, t);
        if (w < WEIGHT_EPSILON) continue;
        if (!c1) {
          c1 = c;
          w1 = w;
        } else {
          c2 = c;
          break;
        }
      }
      if (!c1 || w1 === 0) {
        const h = this.held.get(track.fixture);
        if (h && h.writes === fx.aimWrites) out.set(track.fixture, h.aim);
        else this.held.delete(track.fixture);
        continue;
      }
      const pose = env.node(track.node);
      if (!pose) continue;
      let traces = this.traces.get(track);
      if (!traces) this.traces.set(track, (traces = [null, null]));
      for (let i = 0; i < 2; i++) if (traces[i] && traces[i]!.clip !== c1 && traces[i]!.clip !== c2) traces[i] = null;
      const p1 = this.trace(traces, c1, t, segStart, dt, env);
      const p2 = c2 ? this.trace(traces, c2, t, segStart, dt, env) : null;
      const aim = this.direction(track, fx, p2 ? lerp3(p2, p1, Math.min(1, Math.max(0, w1))) : p1, pose, w1, !!p2);
      out.set(track.fixture, aim);
      this.held.set(track.fixture, { aim, writes: fx.aimWrites });
    }
    return out;
  }

  /** UpdateLookAtClipState: the clip's point, taken at its start, then damped (IsFollowing) or kept. */
  private trace(traces: (Trace | null)[], clip: LookAtClipJson, t: number, segStart: number, dt: number, env: LookAtEnv): Vec3 {
    let tr = traces.find((x) => x?.clip === clip) ?? null;
    if (!tr || tr.pending) {
      // SetForNewClip, when the clip first has weight. Joined later (a seek into the clip), a clip that keeps
      // its point takes it at its start, where the motion is loaded; a following one snaps to now. A member
      // the stage can't place yet (loading) would give the game's missing-member point (the origin) for the
      // whole clip, so such a point is taken again until every bone is there.
      const t0 = clip.start + (clip.mixIn > 1e-6 ? FRAME : 0);
      let p = !clip.follow && t - t0 > FRAME * 1.5 ? this.point(clip, segStart + t0, env, true) : null;
      p ??= this.point(clip, segStart + t, env);
      const pending = p!.missing > 0;
      if (tr) {
        tr.pos = p!.pos;
        tr.pending = pending;
        return tr.pos;
      }
      tr = { clip, pos: p!.pos, vel: [0, 0, 0], reset: false, pending };
      const i = traces.indexOf(null);
      if (i >= 0) traces[i] = tr;
      return tr.pos;
    }
    if (tr.reset) {
      // ResetPosition (a member was missing from a multi-point mean)
      const p = this.point(clip, segStart + t, env)!;
      tr.pos = p.pos;
      tr.vel = [0, 0, 0];
      tr.reset = !p.complete;
    } else if (clip.follow) {
      const p = this.point(clip, segStart + t, env)!;
      tr.reset = !p.complete;
      smoothDamp(tr.pos, tr.vel, p.pos, clip.smooth, dt);
    }
    return tr.pos;
  }

  /**
   * CalculateBasePositionWithComplexSetting at video time t. `strict`: null if any bone is unknown (a lookup
   * away from now whose motion isn't loaded), rather than the game's missing-member fallbacks.
   */
  private point(clip: LookAtClipJson, t: number, env: LookAtEnv, strict = false): { pos: Vec3; complete: boolean; missing: number } | null {
    const pts = clip.points;
    let pos: Vec3 = [0, 0, 0];
    let complete = true;
    let missing = 0;
    if (pts.length === 1) {
      const b = env.bone(pts[0][0], pts[0][1], t);
      if (!b && strict) return null;
      if (b) pos = [b[0], b[1], b[2]];
      else missing++;
    } else if (pts.length > 1) {
      let sum = 0;
      const acc: Vec3 = [0, 0, 0];
      for (const [cid, bone, w] of pts) {
        const b = env.bone(cid, bone, t);
        if (!b) {
          if (strict) return null;
          complete = false;
          missing++;
          continue;
        }
        sum += w;
        for (let i = 0; i < 3; i++) acc[i] += b[i] * w;
      }
      if (sum === 0) return { pos, complete, missing };
      pos = [acc[0] / sum, acc[1] / sum, acc[2] / sum];
    }
    if (clip.zeroHeight) pos[1] = 0;
    return { pos, complete, missing };
  }

  /** OverwriteLightDirection + LocalDirectionToRot: the pan/tilt aiming the light at `target`. */
  private direction(track: LookAtTrackJson, fx: AimedFixture, target: Vec3, pose: { pos: Vec3; rot: Quat }, w1: number, two: boolean): PanTilt {
    let d: Vec3 = [target[0] - pose.pos[0], target[1] - pose.pos[1], target[2] - pose.pos[2]];
    const l = len(d);
    d = l > 1e-5 ? [d[0] / l, d[1] / l, d[2] / l] : [0, 0, 0];
    let local = qrot(qconj(pose.rot), d);
    if (w1 < FULL_WEIGHT && !two) local = slerp3(this.currentDirection(track, fx), local, w1);
    const pan = Math.atan2(local[0], local[2]) * -R2D;
    const tilt = Math.atan2(Math.hypot(local[0], local[2]), -local[1]) * R2D;
    return [pan, tilt];
  }

  /** CalcCurrentLocalDirection, from the pan/tilt the cues left this frame. */
  private currentDirection(track: LookAtTrackJson, fx: AimedFixture): Vec3 {
    if (track.cache || !fx.j.pan || !fx.j.tilt) return rotToLocalDirection(-fx.s.tilt, -fx.s.pan);
    // the transforms' localEulerAngles: each turned about its axis from an identity rest rotation (dmxRender.ts)
    const yRot = eulerXY(angleAxis(fx.s.pan, fx.j.pan[1]))[1];
    const xRot = eulerXY(angleAxis(fx.s.tilt, fx.j.tilt[1]))[0];
    return rotToLocalDirection(xRot, yRot);
  }
}
