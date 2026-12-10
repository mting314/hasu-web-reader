/**
 * The broadcast's camera: which camera the stream's switcher had on air, and where it was
 * (camera.json, scripts/alst_export.py; Unity world space, video seconds).
 *
 * SwitcherPacket.ProgramPassCameraType (5.1.0 dump.cs CameraType): 1 FixedCamera (a director camera the
 * stream created, index.json cameras, matched by its Index), 3 VirtualCamera (VirtualCameraContainer's
 * moving camera), 4 CameraMan (Prefabs/Camera/Cameraman's MoveHandyCameraPacket). 10 Timeline is the
 * song timeline's own camera (timelineCamera.ts, LiveStage.timelinePose) and 2 Target follows a member
 * (id = characterId × 100 + index; idolCamera.ts BroadcastTargetCamera). The others (LookAt, ...) aren't
 * ported; while one of them is on air the view holds the last pose. In the With×MEETS the switcher stays on the room's fixed camera except
 * for a few cuts to the virtual camera; the archive video's other framings were edited outside the game.
 * Field of view: a created fixed camera uses viewSize as the vertical fov (FixedCamera.
 * ConvertPhysicalCameraParamsIfNeeded), the Cameraman sends it, the virtual camera's is a byte in degrees.
 */
import { qslerp, type Quat, type Vec3 } from "./humanoid";

export interface CameraJson {
  format: string;
  switch: [number, number, number][];
  cameraman: [number, ...number[]][];
  virtual: [number, ...number[]][];
  virtualFov: [number, number][];
}

export interface FixedCamera {
  position: Vec3;
  euler: Vec3;
  fov: number;
  index: number;
}

export interface CameraPose {
  position: Vec3;
  rotation: Quat;
  /** vertical, degrees */
  fov: number;
}

/** Unity's Quaternion.Euler(x, y, z) (ZXY: q = qy · qx · qz), degrees -> x, y, z, w. */
export function unityEuler([ex, ey, ez]: Vec3): Quat {
  const [x, y, z] = [ex, ey, ez].map((d) => (d * Math.PI) / 360);
  const [sx, cx, sy, cy, sz, cz] = [Math.sin(x), Math.cos(x), Math.sin(y), Math.cos(y), Math.sin(z), Math.cos(z)];
  // qy * qx
  const a: Quat = [cy * sx, sy * cx, -sy * sx, cy * cx];
  // (qy * qx) * qz
  return [a[0] * cz + a[1] * sz, a[1] * cz - a[0] * sz, a[3] * sz + a[2] * cz, a[3] * cz - a[2] * sz];
}

/** Index of the last row at or before t (rows sorted by time), or -1. */
function rowAt<T extends [number, ...unknown[]]>(rows: T[], t: number): number {
  let lo = 0, hi = rows.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** The switcher's program camera type at t (CameraType: 1 Fixed, 3 Virtual, 4 CameraMan, 10 Timeline, ...), or null before its first state. */
export function programCameraType(cam: CameraJson, t: number): number | null {
  return programCamera(cam, t)?.[0] ?? null;
}

/** The switcher's program camera at t: [CameraType, camera id], or null before its first state. */
export function programCamera(cam: CameraJson, t: number): [number, number] | null {
  const s = rowAt(cam.switch, t);
  return s < 0 ? null : [cam.switch[s][1], cam.switch[s][2]];
}

/** The program camera's pose at t, or null while the switcher shows a camera type camera.json doesn't have. */
export function broadcastPose(cam: CameraJson, fixed: FixedCamera[], t: number): CameraPose | null {
  const s = rowAt(cam.switch, t);
  if (s < 0) return null;
  const [, type, id] = cam.switch[s];
  if (type === 1) {
    const f = fixed.find((c) => c.index === id);
    return f ? { position: f.position, rotation: unityEuler(f.euler), fov: f.fov } : null;
  }
  if (type === 4) {
    const i = rowAt(cam.cameraman, t);
    if (i < 0) return null;
    const r = cam.cameraman[i] as number[];
    return { position: [r[1], r[2], r[3]], rotation: [r[4], r[5], r[6], r[7]], fov: r[8] };
  }
  if (type === 3) {
    const i = rowAt(cam.virtual, t);
    if (i < 0) return null;
    const a = cam.virtual[i] as number[];
    const b = (cam.virtual[i + 1] ?? a) as number[];
    // samples are 30 Hz while it moves; interpolate between them, hold across pauses longer than 0.2 s
    const k = b !== a && b[0] - a[0] < 0.2 ? (t - a[0]) / (b[0] - a[0]) : 0;
    const fi = rowAt(cam.virtualFov, t);
    return {
      position: [a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, a[3] + (b[3] - a[3]) * k],
      rotation: qslerp([a[4], a[5], a[6], a[7]], [b[4], b[5], b[6], b[7]], k),
      fov: fi >= 0 ? cam.virtualFov[fi][1] : 40,
    };
  }
  return null;
}
