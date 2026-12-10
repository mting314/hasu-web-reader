/**
 * The game's member-focus cameras, ported from the 5.1.0 code (CLAUDE.md "Idol camera"). Unity space
 * (left-handed, a camera looks down +z); the stage converts to three.js.
 *
 * - IdolCamera: the player's idol camera in a Fes×LIVE (LiveCameraType 4, Inspix IdolTargetingCamera:
 *   IdolFrontCraneCamera + FesLiveManualTargetFieldOfView on Inspix2DCamera, under AudienceRoot's 180°
 *   yaw). 5 m audience-side of the member's head, both trailing it with SmoothDamp(0.25 s); the camera
 *   turns toward the head by angles measured in its own frame, so it settles about halfway; the field of
 *   view keeps a box of `boundSize` round the head in frame. Pan / track / zoom offsets from the player.
 *   It runs in FixedUpdate (0.02 s steps).
 * - BroadcastTargetCamera: the stream switcher's Target camera (CameraType 2, id = characterId × 100 +
 *   index; Inspix.TargetCamera: CraneCamera + ManualTargetFieldOfView). 2.3 m audience-side of the head,
 *   trailing it with SmoothDamp(0.25 s), facing Euler(0, 180, 0); the field of view eases to its target over
 *   1 s (LateUpdate).
 */
import * as THREE from "three";
import { qconj, qmul, qrot, type Quat, type Vec3 } from "./humanoid";
import { unityEuler, type CameraPose } from "./broadcastCamera";
import { deltaAngle, smoothDamp } from "./unityMath";

const R2D = 180 / Math.PI;
const FIXED_DT = 0.02; // TimeManager's fixed step

/** FesLiveIdolCameraSetting "IdolCamera" (APK sharedassets14) and IdolTargetingCamera's constants. */
export const IDOL_CAMERA = {
  distance: 5, // DISTANCE_FROM_TARGET: Vector3.forward * 5 from the head
  followSpeed: 0.25, // SmoothDamp smoothTime of the angles and the position
  rotationRange: [60, 180] as const, // pitch ±30°, yaw ±90°
  boundSize: 1.0,
  boundSizeRange: [0.1, 3.0] as const,
  zoomAmountMultiplier: 2.0,
  moveRadiusLimit: 2, // track offset length
  rotateAngleLimit: 90, // pan angle
  panSensitivity: 0.01,
  trackSensitivity: 0.001,
  zoomSensitivity: 0.0005,
  /** Where it waits while the member can't be focused: the arena camera. */
  nonTrace: { position: [0, 0.856, 6.223] as Vec3, euler: [2, 180, 0] as Vec3, fov: 41.781 },
};

/**
 * 3d_cameraparam_35…39 focusCameraAreaLimit on the hips' x and z (IsFocusableChecker.IsInFocusableArea,
 * strict). Its y bounds (−0.01, 10) test the avatar root's height, which stays at the floor here.
 */
const FOCUS_AREA = { min: [-5, -10], max: [5, 10] };

/** AudienceRoot's rotation (0, 1, 0, 0): the idol camera's parent turns 180° about y. */
const AUDIENCE_ROOT: Quat = [0, 1, 0, 0];

const _e = new THREE.Euler(0, 0, 0, "YXZ");
const _q = new THREE.Quaternion();

/** Unity's Quaternion.Euler(x, y, z) in degrees. */
const euler = (x: number, y: number, z: number): Quat => unityEuler([x, y, z]);

/** Unity's quaternion.eulerAngles (degrees, ZXY decomposition). */
function eulerAngles(q: Quat): Vec3 {
  _e.setFromQuaternion(_q.set(q[0], q[1], q[2], q[3]), "YXZ");
  return [_e.x * R2D, _e.y * R2D, _e.z * R2D];
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Unity's quaternion nlerp(identity, q, t) (Quaternion.Lerp: normalized, along the shorter way). */
function nlerpFromIdentity(q: Quat, t: number): Quat {
  const s = q[3] < 0 ? -1 : 1;
  const r: Quat = [q[0] * s * t, q[1] * s * t, q[2] * s * t, 1 - t + q[3] * s * t];
  const n = Math.hypot(r[0], r[1], r[2], r[3]) || 1;
  return [r[0] / n, r[1] / n, r[2] / n, r[3] / n];
}

/** Quaternion.Angle(identity, q) in degrees. */
const angleFromIdentity = (q: Quat) => 2 * Math.acos(Math.min(1, Math.abs(q[3]))) * R2D;

/** A member's head and hips (Unity world), or null while she isn't drawn. */
export interface FocusTarget {
  head: Vec3;
  hips: Vec3;
}

/** IsFocusableChecker: on stage (drawn) and her hips inside the focus area. */
export function focusable(t: FocusTarget | null): t is FocusTarget {
  if (!t) return false;
  const p = t.hips;
  return p[0] > FOCUS_AREA.min[0] && p[0] < FOCUS_AREA.max[0] && p[2] > FOCUS_AREA.min[1] && p[2] < FOCUS_AREA.max[1];
}

/**
 * The player's idol camera (IdolFrontCraneCamera.FollowTarget / Reset / CalculateDefaultLocalRotation,
 * FesLiveManualTargetFieldOfView.CalculateFov, PanPerFrame / TrackPerFrame / ZoomPerFrame). Call step()
 * every frame with the member's head; it advances in 0.02 s fixed steps of the time given.
 */
export class IdolCamera {
  boundSize = IDOL_CAMERA.boundSize;
  private gapRot: Quat = [0, 0, 0, 1];
  private gapVec: Vec3 = [0, 0, 0];
  private f = [0, 0];
  private fVel = [0, 0];
  private fp: Vec3 = [0, 0, 0];
  private fpVel: Vec3 = [0, 0, 0];
  private camPos: Vec3 = [0, 0, 0];
  private localRot: Quat = [0, 0, 0, 1];
  private tracing = false;
  private acc = 0;
  private lastT = NaN;

  /** Back to the game's default framing (a new target, the camera re-enabled, a seek). */
  reset() {
    this.tracing = false;
    this.boundSize = IDOL_CAMERA.boundSize;
    this.gapRot = [0, 0, 0, 1];
    this.gapVec = [0, 0, 0];
    this.localRot = [0, 0, 0, 1];
    this.lastT = NaN;
  }

  private worldRot(): Quat {
    return qmul(AUDIENCE_ROOT, this.localRot);
  }

  /** CalculateDefaultLocalRotation: the head's pitch and yaw in the camera's own frame, clamped. */
  private angles(head: Vec3): [number, number] {
    const v = qrot(this.gapRot, qrot(qconj(this.worldRot()), sub(head, this.camPos))); // gapRot · InverseTransformPoint
    const pitch = clamp(Math.atan2(v[1], v[2]) * R2D, -IDOL_CAMERA.rotationRange[0] / 2, IDOL_CAMERA.rotationRange[0] / 2);
    const yaw = clamp(Math.atan2(v[0], v[2]) * R2D, -IDOL_CAMERA.rotationRange[1] / 2, IDOL_CAMERA.rotationRange[1] / 2);
    return [this.f[0] + deltaAngle(this.f[0], pitch), this.f[1] + deltaAngle(this.f[1], yaw)];
  }

  /**
   * IdolFrontCraneCamera.Reset: the camera straight out from the head, no damping, the player's gaps
   * cleared. A jump of the viewer's clock (a seek, a loop wrap, a step back) snaps the same way but keeps
   * the player's pan and track, which the game has no reason to drop.
   */
  private snap(head: Vec3, clearGaps: boolean) {
    if (clearGaps) {
      this.gapRot = [0, 0, 0, 1];
      this.gapVec = [0, 0, 0];
    }
    this.localRot = [0, 0, 0, 1]; // measure from straight on, not from the old rotation
    this.f = [0, 0];
    this.camPos = add(add(head, this.gapVec), [0, 0, IDOL_CAMERA.distance]);
    this.fp = [...head];
    this.fpVel = [0, 0, 0];
    const a = this.angles(head);
    this.localRot = qmul(this.gapRot, euler(-a[0], a[1], 0));
    this.f = [...a];
    this.fVel = [0, 0];
  }

  private follow(head: Vec3, dt: number) {
    const a = this.angles(head);
    // Mathf.SmoothDampAngle per axis (angles() already unwrapped the target next to the current value)
    for (const i of [0, 1]) {
      const f = [this.f[i]];
      const v = [this.fVel[i]];
      smoothDamp(f, v, [a[i]], IDOL_CAMERA.followSpeed, dt);
      this.f[i] = f[0];
      this.fVel[i] = v[0];
    }
    this.localRot = qmul(this.gapRot, euler(-this.f[0], this.f[1], 0));
    smoothDamp(this.fp, this.fpVel, head, IDOL_CAMERA.followSpeed, dt);
    this.camPos = add(add(this.fp, this.gapVec), [0, 0, IDOL_CAMERA.distance]);
  }

  /** Still easing toward its goal (keep drawing while paused). */
  get settling(): boolean {
    return this.tracing && Math.hypot(this.fVel[0], this.fVel[1]) + len(this.fpVel) > 1e-3;
  }

  /**
   * The camera at time t (the live's clock), following `target` (null or unfocusable: the arena view).
   * The game's camera runs on real time; with the clock stopped (paused) it steps by `realDt` instead, so
   * it still settles and answers drags, while a clock that moves (playback, a frame-stepped render) drives
   * it deterministically.
   */
  step(target: FocusTarget | null, t: number, realDt = 0): CameraPose {
    const nt = IDOL_CAMERA.nonTrace;
    if (!focusable(target)) {
      this.tracing = false; // SetNonTracePosition
      this.lastT = t;
      return { position: nt.position, rotation: euler(...nt.euler), fov: nt.fov };
    }
    const dt = t === this.lastT ? Math.min(realDt, 0.1) : t - this.lastT;
    this.lastT = t;
    if (!this.tracing || !(dt >= 0 && dt < 0.5)) {
      // the target became focusable (ResetPositionImmediately: a full reset), or the clock jumped
      this.acc = 0;
      this.snap(target.head, !this.tracing);
      this.tracing = true;
    } else {
      this.acc += dt;
      for (; this.acc >= FIXED_DT; this.acc -= FIXED_DT) this.follow(target.head, FIXED_DT);
    }
    const fov = Math.atan2(this.boundSize, len(sub(target.head, this.camPos))) * R2D * IDOL_CAMERA.zoomAmountMultiplier;
    return { position: [...this.camPos], rotation: this.worldRot(), fov };
  }

  /** PanPerFrame: turn the view by a drag (screen pixels, y up), up to rotateAngleLimit from straight on. */
  pan(dx: number, dy: number) {
    const q = nlerpFromIdentity(euler(-dy, dx, 0), IDOL_CAMERA.panSensitivity);
    const [ex, ey] = eulerAngles(qmul(q, this.gapRot));
    let g = euler(ex, ey, 0); // no roll
    const angle = angleFromIdentity(g);
    if (angle > IDOL_CAMERA.rotateAngleLimit) g = nlerpFromIdentity(g, IDOL_CAMERA.rotateAngleLimit / angle);
    this.gapRot = g;
  }

  /** TrackPerFrame: slide the camera sideways / toward the stage by a drag (pixels, y up), up to moveRadiusLimit. */
  track(dx: number, dy: number) {
    const s = IDOL_CAMERA.trackSensitivity;
    const g: Vec3 = [this.gapVec[0] - dx * s, 0, this.gapVec[2] - dy * s];
    const l = len(g);
    this.gapVec = l > IDOL_CAMERA.moveRadiusLimit ? [(g[0] / l) * IDOL_CAMERA.moveRadiusLimit, 0, (g[2] / l) * IDOL_CAMERA.moveRadiusLimit] : g;
  }

  /** ZoomPerFrame: a pinch's change in finger distance (pixels; apart = in) narrows the box kept in frame. */
  zoom(pinchDelta: number) {
    this.boundSize = clamp(this.boundSize - IDOL_CAMERA.zoomSensitivity * pinchDelta, ...IDOL_CAMERA.boundSizeRange);
  }
}

/** CraneCamera + ManualTargetFieldOfView defaults as TargetCamera sets them up. */
const TARGET_CAMERA = { offset: [0, 0, 2.3] as Vec3, followSpeed: 0.25, bound: 0.3, fovSmooth: 1.0, hiddenFov: 60 };

/**
 * The broadcast switcher's Target camera for one member (CraneCamera.FollowTarget never turns it:
 * position only; ManualTargetFieldOfView.FollowTarget eases the fov). The game runs these all the time;
 * the viewer starts one when it comes on air, from its settled state.
 */
export class BroadcastTargetCamera {
  private pos: Vec3 = [0, 0, 0];
  private vel: Vec3 = [0, 0, 0];
  private fov = TARGET_CAMERA.hiddenFov;
  private fovVel = [0];
  private acc = 0;
  private lastT = NaN;
  private started = false;

  /** The camera at time t, or null (hold the last view) if it comes on air before its member can be focused. */
  step(target: FocusTarget | null, t: number): CameraPose | null {
    const rotation = euler(0, 180, 0);
    const dt = t - this.lastT;
    this.lastT = t;
    if (!focusable(target)) {
      if (!this.started) return null;
      // followers off: the position stays where it was, the fov goes back to the default
      this.fov = TARGET_CAMERA.hiddenFov;
      return { position: add(this.pos, TARGET_CAMERA.offset), rotation, fov: this.fov };
    }
    const goal = () => Math.atan2(TARGET_CAMERA.bound, len(sub(target.head, add(this.pos, TARGET_CAMERA.offset)))) * R2D * 2;
    if (!this.started || !(dt >= 0 && dt < 0.5)) {
      this.started = true;
      this.pos = [...target.head];
      this.vel = [0, 0, 0];
      this.fov = goal();
      this.fovVel = [0];
      this.acc = 0;
    } else {
      this.acc += dt;
      for (; this.acc >= FIXED_DT; this.acc -= FIXED_DT) smoothDamp(this.pos, this.vel, target.head, TARGET_CAMERA.followSpeed, FIXED_DT);
      const f = [this.fov];
      smoothDamp(f, this.fovVel, [goal()], TARGET_CAMERA.fovSmooth, dt);
      this.fov = f[0];
    }
    return { position: add(this.pos, TARGET_CAMERA.offset), rotation, fov: this.fov };
  }
}

/**
 * The game's idol-camera gestures on the viewer's canvas: drag = pan (one finger), right-drag or a
 * two-finger drag = track, wheel or pinch = zoom. Screen y is flipped to Unity's (up positive).
 */
/** A camera the gestures drive: the idol camera, or the Arena / Stand view (fixedCamera.ts). */
export interface GestureCamera {
  pan(dx: number, dy: number): void;
  track(dx: number, dy: number): void;
  zoom(pinchDelta: number): void;
}

export class IdolCameraInput {
  private pointers = new Map<number, { x: number; y: number; button: number }>();
  private pinch = 0;
  enabled = false;

  constructor(private el: HTMLElement, private cam: () => GestureCamera | null, private changed: () => void) {
    el.addEventListener("pointerdown", this.down);
    el.addEventListener("pointermove", this.move);
    el.addEventListener("pointerup", this.up);
    el.addEventListener("pointercancel", this.up);
    el.addEventListener("wheel", this.wheel, { passive: false });
    el.addEventListener("contextmenu", this.menu);
  }

  dispose() {
    this.el.removeEventListener("pointerdown", this.down);
    this.el.removeEventListener("pointermove", this.move);
    this.el.removeEventListener("pointerup", this.up);
    this.el.removeEventListener("pointercancel", this.up);
    this.el.removeEventListener("wheel", this.wheel);
    this.el.removeEventListener("contextmenu", this.menu);
  }

  private spread() {
    const [a, b] = [...this.pointers.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }

  private down = (e: PointerEvent) => {
    if (!this.enabled) return;
    this.el.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button });
    this.pinch = this.spread();
  };

  private move = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    const cam = this.cam();
    if (!this.enabled || !p || !cam) return;
    const dx = e.clientX - p.x;
    const dy = -(e.clientY - p.y); // Unity's screen y points up
    if (this.pointers.size >= 2) {
      // two fingers: their midpoint tracks, their spread zooms
      cam.track(dx / this.pointers.size, dy / this.pointers.size);
      p.x = e.clientX;
      p.y = e.clientY;
      const s = this.spread();
      cam.zoom(s - this.pinch);
      this.pinch = s;
    } else {
      if (p.button === 2) cam.track(dx, dy);
      else cam.pan(dx, dy);
      p.x = e.clientX;
      p.y = e.clientY;
    }
    this.changed();
  };

  private up = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    this.pinch = this.spread();
  };

  private wheel = (e: WheelEvent) => {
    const cam = this.cam();
    if (!this.enabled || !cam) return;
    e.preventDefault();
    const px = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 800 : 1; // lines / pages to pixels
    cam.zoom(-e.deltaY * px); // scrolling up = fingers apart = in
    this.changed();
  };

  private menu = (e: Event) => {
    if (this.enabled) e.preventDefault();
  };
}
