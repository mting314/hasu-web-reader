/**
 * The game's Arena view and Stand view (LiveCameraType 2 / 3): FesLiveFixedCamera, ported from the 5.1.0
 * code. A fixed camera per venue (stageCameras.json, scripts/export_stage_cameras.py, from the venue's
 * 3d_cameraparam_NN) that the player can turn, slide and zoom within limits. Unity world space; the stage
 * converts to three.js. Driven by the same gestures as the idol camera (IdolCameraInput: drag = pan,
 * two fingers or right-drag = track, pinch or wheel = zoom).
 */
import { unityEuler, type CameraPose } from "./broadcastCamera";
import type { Vec3 } from "./humanoid";
import STAGE_CAMERAS from "./stageCameras.json";

/** FesLiveFixedCameraSetting, as exported. */
export interface FixedCameraSetting {
  position: Vec3;
  euler: Vec3;
  fov: number;
  fovRange: [number, number];
  moveRadiusLimit: number;
  rotateAngleLimit: number;
  panSensitivity: number;
  trackSensitivity: number;
  zoomSensitivity: number;
}

export type FixedView = "arena" | "stand";

/** A venue's Arena and Stand cameras, by its stage id (index.json stage, "3d_stage_39"), or null. */
export function stageCameras(stage: string | undefined): Record<FixedView, FixedCameraSetting> | null {
  const n = stage?.match(/(\d+)$/)?.[1];
  return (n && (STAGE_CAMERAS as unknown as Record<string, Record<FixedView, FixedCameraSetting>>)[n.padStart(2, "0")]) || null;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export class FixedCamera {
  private position: Vec3;
  /** rotateAngle: the player's pitch / yaw from the default angle, degrees. */
  private angle: [number, number] = [0, 0];
  private fov: number;
  /** ApplySetting: moveForward / moveRight = AngleAxis(default yaw, up) × forward / right. */
  private readonly forward: Vec3;
  private readonly right: Vec3;

  constructor(readonly setting: FixedCameraSetting) {
    const yaw = (setting.euler[1] * Math.PI) / 180;
    this.forward = [Math.sin(yaw), 0, Math.cos(yaw)];
    this.right = [Math.cos(yaw), 0, -Math.sin(yaw)];
    this.position = [...setting.position];
    this.fov = setting.fov;
  }

  /** ResetToDefaultAngle: the default position, angle and field of view. */
  reset() {
    this.position = [...this.setting.position];
    this.angle = [0, 0];
    this.fov = this.setting.fov;
  }

  /** PanPerFrame: a drag (screen pixels, y up) turns the view, each axis up to rotateAngleLimit from the default. */
  pan(dx: number, dy: number) {
    const { panSensitivity: s, rotateAngleLimit: lim } = this.setting;
    this.angle = [clamp(this.angle[0] - dy * s, -lim, lim), clamp(this.angle[1] + dx * s, -lim, lim)];
  }

  /** TrackPerFrame: a drag slides the camera along its default right / forward, up to moveRadiusLimit from the default. */
  track(dx: number, dy: number) {
    const { trackSensitivity: s, moveRadiusLimit: lim, position: home } = this.setting;
    const off: Vec3 = [0, 1, 2].map((k) => this.position[k] + (this.right[k] * dx + this.forward[k] * dy) * s - home[k]) as Vec3;
    const l = Math.hypot(off[0], off[1], off[2]);
    const k = l > lim ? lim / l : 1;
    this.position = [home[0] + off[0] * k, home[1] + off[1] * k, home[2] + off[2] * k];
  }

  /** ZoomPerFrame: a pinch's change in finger distance (pixels; apart = in) narrows the field of view, within fovRange. */
  zoom(pinchDelta: number) {
    this.fov = clamp(this.fov - pinchDelta / this.setting.zoomSensitivity, ...this.setting.fovRange);
  }

  pose(): CameraPose {
    const [ex, ey, ez] = this.setting.euler;
    return { position: this.position, rotation: unityEuler([ex + this.angle[0], ey + this.angle[1], ez]), fov: this.fov };
  }
}
