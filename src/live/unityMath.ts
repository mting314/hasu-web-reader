/** Unity maths the ported cameras share (timelineCamera.ts, idolCamera.ts). */

/**
 * Unity's Vector3/Vector2.SmoothDamp with no speed limit, in place on (cur, vel), any number of
 * components, with its overshoot clamp (on the vector as a whole, as Unity does). For angles, damp
 * each axis on its own (Mathf.SmoothDampAngle).
 */
export function smoothDamp(cur: number[], vel: number[], target: ArrayLike<number>, smoothTime: number, dt: number) {
  const st = Math.max(0.0001, smoothTime);
  const omega = 2 / st;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const out = cur.map((c, i) => {
    const change = c - target[i];
    const temp = (vel[i] + omega * change) * dt;
    vel[i] = (vel[i] - omega * temp) * exp;
    return target[i] + (change + temp) * exp;
  });
  // don't overshoot the target
  let dot = 0;
  for (let i = 0; i < cur.length; i++) dot += (target[i] - cur[i]) * (out[i] - target[i]);
  if (dot > 0) {
    for (let i = 0; i < cur.length; i++) {
      out[i] = target[i];
      vel[i] = 0;
    }
  }
  for (let i = 0; i < cur.length; i++) cur[i] = out[i];
}

/** Unity's Mathf.DeltaAngle: the shortest signed difference target − current, in degrees. */
export function deltaAngle(current: number, target: number): number {
  let d = (target - current) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}
