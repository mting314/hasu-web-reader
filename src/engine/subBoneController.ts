import * as THREE from "three";
import { SUB_BONE_DEFINITIONS, type SubBoneDefinition } from "./subBoneDefinitions";

/**
 * The game's `Inspix.SubBoneController` (5.1.0 libil2cpp.so): every LateUpdate it drives a costume's helper
 * bones (`*Roll`, `*RollHalf`, `*BendHalf`, `*Slide`, `*Sub*`) from the arm and leg bones, which spreads a
 * twist along the forearm instead of wringing the wrist, and keeps elbows, knees and hips from collapsing.
 * The live streams carry these bones ready-made (src/live/subbones.ts); the story reader computes them here.
 *
 * Rules: subBoneDefinitions.ts (the dump's one BonePairDefinitionMaster). Per helper, with `q` the input
 * bone's local rotation and `init` its rest local rotation (SubBoneMetaData holds the rest pose: initial
 * main / sub rotation and sub position are the bones' rest locals, initialMainRight the input's world right):
 * - twist (TwistSubBone.UpdateTransform, RVA 0x4F64FA0): the twist of q·init⁻¹ about init·right
 *   (QuaternionUtil.DecompositeSwingAndTwist), as AngleAxis(angle, init⁻¹·axis), then
 *   localRotation = SlerpUnclamped(identity, that, magnification).
 * - swing (SwingSubBone.UpdateTransform, 0x4F64C00): Slerp(identity, q·init⁻¹, magnification), its swing
 *   about initialMainRight, then localRotation = swing · the helper's rest rotation.
 * - move (MoveSubBone.UpdateTransform, 0x4F63680): the input's localEulerAngles minus its rest ones on the
 *   input axis, wrapped to (-180, 180], clamped to [min, max] (and measured from the nearer limit when the
 *   range excludes 0), then localPosition = rest position + outputAxis · magnification / 180 · angle.
 * Checked against the game's own helper values in the Bloom Garden Party stream (Ceras, 40 frames):
 * rotations median 0.03°, positions within the packet's 1 mm truncation.
 *
 * The math runs in Unity space (the costume GLBs flip x: t (-x, y, z), q (x, -y, -z, w)).
 */

type Quat = [number, number, number, number];
type Vec3 = [number, number, number];

const qmul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qinv = (a: Quat): Quat => [-a[0], -a[1], -a[2], a[3]];
const qrot = (q: Quat, v: Vec3): Vec3 => {
  const r = qmul(qmul(q, [v[0], v[1], v[2], 0]), qinv(q));
  return [r[0], r[1], r[2]];
};
const IDENTITY: Quat = [0, 0, 0, 1];
const RIGHT: Vec3 = [1, 0, 0];
const AXIS: Record<number, Vec3> = { 1: [0, 0, 1], 2: [0, 1, 0], 3: [1, 0, 0] };

/** Unity's Quaternion.Slerp(Unclamped) from a to b by t (shortest path). */
export function slerp(a: Quat, b: Quat, t: number): Quat {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  let s = 1;
  if (d < 0) [d, s] = [-d, -1];
  const th = Math.acos(Math.min(1, d));
  if (th < 1e-6) return a.map((x, i) => x + (s * b[i] - x) * t) as Quat;
  const k0 = Math.sin((1 - t) * th) / Math.sin(th), k1 = (s * Math.sin(t * th)) / Math.sin(th);
  return a.map((x, i) => x * k0 + b[i] * k1) as Quat;
}

/** QuaternionUtil.DecompositeSwingAndTwist: [swing, twist] with q = swing · twist, twist about direction d. */
export function swingTwist(q: Quat, d: Vec3): [Quat, Quat] {
  const p = q[0] * d[0] + q[1] * d[1] + q[2] * d[2];
  let tw: Quat = [d[0] * p, d[1] * p, d[2] * p, q[3]];
  const n = Math.hypot(...tw);
  tw = n > 1e-12 ? (tw.map((x) => x / n) as Quat) : IDENTITY;
  return [qmul(q, qinv(tw)), tw];
}

/** Unity's Quaternion.eulerAngles (Z, then X, then Y), degrees in [0, 360). */
export function eulerAngles(q: Quat): Vec3 {
  const [x, y, z, w] = q;
  const deg = 180 / Math.PI;
  const ex = Math.asin(Math.max(-1, Math.min(1, 2 * (w * x - y * z)))) * deg;
  const ey = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y)) * deg;
  const ez = Math.atan2(2 * (w * z + x * y), 1 - 2 * (x * x + z * z)) * deg;
  return [ex, ey, ez].map((a) => ((a % 360) + 360) % 360) as Vec3;
}

/** One helper bone's rule and the rest pose it was set up from (Unity space). The optional fields are
 *  derived from the others (prepareSubBone) so the per-frame solve doesn't redo them. */
export interface SubBoneRest {
  def: SubBoneDefinition;
  /** The input bone's rest local rotation (initialMainRotation). */
  initMain: Quat;
  /** The helper's rest local rotation and position (initialSubRotation, initialSubPosition). */
  initSub: Quat;
  initPos: Vec3;
  /** The input bone's rest world right (initialMainRight). */
  mainRight: Vec3;
  initInv?: Quat;
  twistAxis?: Vec3;
  initEuler?: Vec3;
}

/** Fill a rest entry's derived values. */
export function prepareSubBone(r: SubBoneRest): SubBoneRest {
  r.initInv = qinv(r.initMain);
  r.twistAxis = qrot(r.initMain, RIGHT);
  r.initEuler = eulerAngles(r.initMain);
  return r;
}

/** A helper bone's local transform for its input bone's local rotation q (Unity space). */
export function solveSubBone(r: SubBoneRest, q: Quat): { rotation?: Quat; position?: Vec3 } {
  const [category, , , mag, outAxis, inAxis, min, max] = r.def;
  if (category === "move") {
    const k = inAxis === 1 ? 2 : inAxis === 2 ? 1 : 0; // Forward z, Up y, Right x
    let diff = eulerAngles(q)[k] - (r.initEuler ?? eulerAngles(r.initMain))[k];
    diff -= Math.floor(diff / 360) * 360;
    if (diff > 180) diff -= 360;
    diff = Math.min(Math.max(diff, min), max); // LimitDiff
    if (max < 0) diff -= max;
    if (min > 0) diff -= min;
    const a = AXIS[outAxis] ?? [0, 0, 0];
    const s = (mag / 180) * diff;
    return { position: [r.initPos[0] + a[0] * s, r.initPos[1] + a[1] * s, r.initPos[2] + a[2] * s] };
  }
  const initInv = r.initInv ?? qinv(r.initMain);
  const dev = qmul(q, initInv); // the rotation away from rest, in the parent's frame
  if (category === "twist") {
    // (TwistSubBone reads neither the input axis nor the angle limits: RHandRollHalf2's are unused)
    const [, tw] = swingTwist(dev, r.twistAxis ?? qrot(r.initMain, RIGHT));
    const s = Math.hypot(tw[0], tw[1], tw[2]);
    if (s < 1e-9) return { rotation: IDENTITY };
    const angle = 2 * Math.atan2(s, tw[3]);
    const ax = qrot(initInv, [tw[0] / s, tw[1] / s, tw[2] / s]);
    const h = Math.sin(angle / 2);
    return { rotation: slerp(IDENTITY, [ax[0] * h, ax[1] * h, ax[2] * h, Math.cos(angle / 2)], mag) };
  }
  const [swing] = swingTwist(slerp(IDENTITY, dev, mag), r.mainRight);
  return { rotation: qmul(swing, r.initSub) };
}

const toUnityQ = (q: THREE.Quaternion): Quat => [q.x, -q.y, -q.z, q.w];
const toUnityT = (v: THREE.Vector3): Vec3 => [-v.x, v.y, v.z];

/** A costume's helper bones' rest data, kept on its scene (the reader reuses a loaded costume's scene). */
const REST_KEY = "subBoneRest";
type RestEntry = { input: string; output: string; rest: SubBoneRest };

/**
 * A costume's helper bones, set up from its rest pose: the first call on a scene must come before any motion
 * moves it. It records the rest pose on the scene's userData, which later calls reuse and which a clone
 * (Object3D.clone copies userData) inherits, so a clone of a posed rig still gets its rest. Returns the
 * per-frame update (run it after the body is posed), or null if the costume has no helper bones.
 */
export function createSubBoneController(root: THREE.Object3D): (() => void) | null {
  let entries = root.userData[REST_KEY] as RestEntry[] | undefined;
  if (!entries) {
    entries = [];
    let prefix: string | null = null;
    root.traverse((o) => {
      if (prefix === null && o.name.endsWith("_LArmRoll")) prefix = o.name.slice(0, -"LArmRoll".length);
    });
    if (prefix !== null) {
      root.updateMatrixWorld(true);
      const rootInv = root.getWorldQuaternion(new THREE.Quaternion()).invert();
      const world = new THREE.Quaternion();
      for (const def of SUB_BONE_DEFINITIONS) {
        const input = root.getObjectByName(prefix + def[1]);
        const output = root.getObjectByName(prefix + def[2]);
        if (!input || !output) continue;
        input.getWorldQuaternion(world).premultiply(rootInv); // relative to the costume root
        entries.push({
          input: input.name, output: output.name,
          rest: {
            def, initMain: toUnityQ(input.quaternion), initSub: toUnityQ(output.quaternion),
            initPos: toUnityT(output.position), mainRight: qrot(toUnityQ(world), RIGHT),
          },
        });
      }
    }
    root.userData[REST_KEY] = entries;
  }
  const bones = entries.flatMap(({ input, output, rest }) => {
    const i = root.getObjectByName(input), o = root.getObjectByName(output);
    return i && o ? [{ rest: prepareSubBone({ ...rest }), input: i, output: o }] : [];
  });
  if (!bones.length) return null;
  return () => {
    for (const { rest, input, output } of bones) {
      const r = solveSubBone(rest, toUnityQ(input.quaternion));
      if (r.rotation) output.quaternion.set(r.rotation[0], -r.rotation[1], -r.rotation[2], r.rotation[3]);
      if (r.position) output.position.set(-r.position[0], r.position[1], r.position[2]);
    }
  };
}
