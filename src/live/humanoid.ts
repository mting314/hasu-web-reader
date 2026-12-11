/**
 * Unity humanoid muscles -> bone rotations, in the browser.
 *
 * A per-frame port of HumanoidBaker.bake in scripts/unity_assets.py (main checkout), driven by the
 * <costume>_avatar.json files from scripts/export_live_avatar.py. Everything here is in Unity
 * space (left-handed); convert with toGltfT/toGltfQ before writing to three.js nodes.
 *
 * Quaternions are [x, y, z, w].
 */

import { AVATAR_TWIST, DEFAULT_TWIST } from "./avatarTwist";

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

export interface AvatarJson {
  costume: string;
  model: string;
  /** The Avatar asset's name (avatarTwist.ts looks up older files' twist settings by it). */
  avatar?: string;
  /** [upper arm, lower arm, upper leg, lower leg] twist share kept (export_live_avatar.py; absent in older files). */
  twist?: [number, number, number, number];
  scale: number;
  hips: number;
  nodes: { name: string; parent: number; t: Vec3; r: Quat; axes: number }[];
  axes: { pre: Quat; post: Quat; sgn: Vec3; min: Vec3; max: Vec3 }[];
  muscles: ([number, number] | null)[];
  bones: Record<string, number>;
  mass: Record<string, number>;
  /** Older files: the segment ends of the previous centre-of-mass rule (unused now, see MASS_POINT). */
  segments?: [string, string][];
  /** Helper bones carried by the motion packet, in packet order. */
  subBones?: { move: string[]; rotate: string[] };
}

export const qmul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
export const qconj = (a: Quat): Quat => [-a[0], -a[1], -a[2], a[3]];
export const qnorm = (a: Quat): Quat => {
  const n = Math.hypot(a[0], a[1], a[2], a[3]) || 1;
  return [a[0] / n, a[1] / n, a[2] / n, a[3] / n];
};
export const qrot = (q: Quat, v: Vec3): Vec3 => {
  const r = qmul(qmul(q, [v[0], v[1], v[2], 0]), qconj(q));
  return [r[0], r[1], r[2]];
};
export function qslerp(a: Quat, b: Quat, t: number): Quat {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const s = d < 0 ? -1 : 1;
  d *= s;
  if (d > 0.9995) {
    return qnorm([a[0] + (s * b[0] - a[0]) * t, a[1] + (s * b[1] - a[1]) * t, a[2] + (s * b[2] - a[2]) * t,
      a[3] + (s * b[3] - a[3]) * t]);
  }
  const th = Math.acos(d);
  const k0 = Math.sin((1 - t) * th) / Math.sin(th);
  const k1 = (s * Math.sin(t * th)) / Math.sin(th);
  return [a[0] * k0 + b[0] * k1, a[1] * k0 + b[1] * k1, a[2] * k0 + b[2] * k1, a[3] * k0 + b[3] * k1];
}

/** Unity (left-handed) -> glTF/three.js, the same convention as the costume GLBs. */
export const toGltfT = (t: Vec3): Vec3 => [-t[0], t[1], t[2]];
export const toGltfQ = (q: Quat): Quat => [q[0], -q[1], -q[2], q[3]];

function matToQuat(c0: Vec3, c1: Vec3, c2: Vec3): Quat {
  // columns c0, c1, c2 (right, up, forward), as unity_assets.mat_to_quat
  const m00 = c0[0], m10 = c0[1], m20 = c0[2];
  const m01 = c1[0], m11 = c1[1], m21 = c1[2];
  const m02 = c2[0], m12 = c2[1], m22 = c2[2];
  const t = m00 + m11 + m22;
  if (t > 0) {
    const s = Math.sqrt(t + 1) * 2;
    return qnorm([(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]);
  }
  if (m00 >= m11 && m00 >= m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return qnorm([0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]);
  }
  if (m11 >= m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return qnorm([(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]);
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return qnorm([(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]);
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a: Vec3): Vec3 => scale(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));

export interface Pose {
  /** Local rotation per human skeleton node (Unity space). The hips entry is the hips rotation. */
  localR: Quat[];
  /** Hips local translation (Unity space, relative to the costume root). */
  hipsT: Vec3;
}

/**
 * Where each human bone's mass sits for Unity's body position (HumanPose.bodyPosition, the centre of mass): a
 * weighted mix of joints (unity_assets.MASS_POINT; read off Unity 2022.3, exact to 0.0004 mm on three Avatars).
 * The hips a third of the way to the spine, the upper chest at the mean of itself, the neck and the shoulders,
 * head, hands, feet and toes at their joint, other bones halfway to their child, and the left forearm halfway
 * between the left upper arm and the wrist (Unity's quirk; the right one is elbow-wrist).
 */
const MASS_POINT: Record<string, Record<string, number>> = {
  Hips: { Hips: 2 / 3, Spine: 1 / 3 }, Spine: { Spine: 0.5, Chest: 0.5 }, Chest: { Chest: 0.5, UpperChest: 0.5 },
  UpperChest: { UpperChest: 0.25, Neck: 0.25, LeftShoulder: 0.25, RightShoulder: 0.25 },
  Neck: { Neck: 0.5, Head: 0.5 }, Head: { Head: 1 },
  ...Object.fromEntries(["Left", "Right"].flatMap((s) => [
    [`${s}UpperLeg`, { [`${s}UpperLeg`]: 0.5, [`${s}LowerLeg`]: 0.5 }], [`${s}LowerLeg`, { [`${s}LowerLeg`]: 0.5, [`${s}Foot`]: 0.5 }],
    [`${s}Foot`, { [`${s}Foot`]: 1 }], [`${s}Toes`, { [`${s}Toes`]: 1 }],
    [`${s}Shoulder`, { [`${s}Shoulder`]: 0.5, [`${s}UpperArm`]: 0.5 }], [`${s}UpperArm`, { [`${s}UpperArm`]: 0.5, [`${s}LowerArm`]: 0.5 }],
    [`${s}LowerArm`, { [s === "Left" ? `${s}UpperArm` : `${s}LowerArm`]: 0.5, [`${s}Hand`]: 0.5 }], [`${s}Hand`, { [`${s}Hand`]: 1 }],
  ])),
};

/** HumanTrait indexes of "Left/Right Foot Twist In-Out": Unity's FootInOut, on the foot's y axis (its x has no
 *  range). Avatar files written before unity_assets.MUSCLES was fixed map them to x, which turned nothing. */
const FOOT_TWIST = new Set([27, 35]);

/** (bone, child, index into the twist settings), in the order Unity passes twist down a limb. */
const TWIST_CHAIN: [string, string, number][] = ["Left", "Right"].flatMap((s) => [
  [`${s}UpperArm`, `${s}LowerArm`, 0], [`${s}LowerArm`, `${s}Hand`, 1],
  [`${s}UpperLeg`, `${s}LowerLeg`, 2], [`${s}LowerLeg`, `${s}Foot`, 3],
] as [string, string, number][]);

export class HumanoidSolver {
  readonly av: AvatarJson;
  private driven: { node: number; chans: [number, number][] }[] = [];
  /** Limb bones that hand part of their roll to their child (unity_assets.distribute_twist). */
  private twist: { b: number; c: number; pass: number; axis: Vec3; muscle: number }[] = [];
  private zeroed: Set<number>;
  /** Human nodes whose transforms are forced to identity (the hips' ancestors). */
  readonly hipsAncestors: ReadonlySet<number>;
  /** Per bone with mass: its weight and the joints (node, share) its mass point mixes. */
  private massBones: { m: number; ends: [number, number][] }[] = [];

  /** distributeTwist false: the muscles come from rotations whose twist is already placed (the 2023 SyncMotionData
   *  lives, index.json twistDistribution false: the game showed those rotations as they were). */
  constructor(av: AvatarJson, distributeTwist = true) {
    this.av = av;
    const byNode = new Map<number, [number, number][]>();
    av.muscles.forEach((m, i) => {
      if (!m) return;
      const [node, mapped] = m;
      const axis = FOOT_TWIST.has(i) ? 1 : mapped;
      if (av.nodes[node].axes < 0) return;
      if (!byNode.has(node)) byNode.set(node, []);
      byNode.get(node)!.push([i, axis]);
    });
    this.driven = [...byNode.entries()].map(([node, chans]) => ({ node, chans }));
    const keep = av.twist ?? (av.avatar ? AVATAR_TWIST[av.avatar] : undefined) ?? DEFAULT_TWIST;
    for (const [bone, child, k] of distributeTwist ? TWIST_CHAIN : []) {
      const b = av.bones[bone], c = av.bones[child];
      if (b === undefined || c === undefined || keep[k] >= 1 || av.nodes[b].axes < 0) continue;
      const muscle = byNode.get(b)?.find(([, axis]) => axis === 0)?.[0]; // its twist (roll) muscle
      if (muscle === undefined) continue;
      this.twist.push({ b, c, pass: 1 - keep[k], axis: qrot(av.axes[av.nodes[b].axes].post, [1, 0, 0]), muscle });
    }
    // the hips and every ancestor are posed at the origin when measuring the body frame
    this.zeroed = new Set([av.hips]);
    for (let p = av.nodes[av.hips].parent; p >= 0; p = av.nodes[p].parent) this.zeroed.add(p);
    this.hipsAncestors = new Set([...this.zeroed].filter((i) => i !== av.hips));
    for (const [b, node] of Object.entries(av.bones)) {
      const m = av.mass[b] ?? 0;
      if (m <= 0) continue;
      const ends = Object.entries(MASS_POINT[b] ?? { [b]: 1 }).filter(([k]) => av.bones[k] !== undefined);
      const total = ends.reduce((a, [, w]) => a + w, 0);
      this.massBones.push({ m, ends: ends.length ? ends.map(([k, w]) => [av.bones[k], w / total]) : [[node, 1]] });
    }
  }

  /** The roll angle (radians) a bone's twist muscle applies: ZYRoll's x term. */
  private roll(axesIndex: number, m: number): number {
    const ax = this.av.axes[axesIndex];
    return (m >= 0 ? m * ax.max[0] : -m * ax.min[0]) * ax.sgn[0];
  }

  private unproject(axesIndex: number, m: Vec3): Quat {
    const ax = this.av.axes[axesIndex];
    const h = [0, 1, 2].map((k) => {
      const ang = m[k] >= 0 ? m[k] * ax.max[k] : -m[k] * ax.min[k];
      return Math.tan(0.5 * ang * ax.sgn[k]);
    });
    const [x, y, z] = h;
    const zyroll = qnorm([x, y + x * z, z - x * y, 1]);
    return qnorm(qmul(qmul(ax.pre, zyroll), qconj(ax.post)));
  }

  /** muscles: 95 values in Unity HumanTrait order. rootT: body position (m), rootQ: body rotation. */
  solve(muscles: ArrayLike<number>, rootT: Vec3, rootQ: Quat): Pose {
    const av = this.av;
    const n = av.nodes.length;
    const localR: Quat[] = av.nodes.map((nd) => nd.r);
    for (const { node, chans } of this.driven) {
      const m: Vec3 = [0, 0, 0];
      for (const [i, axis] of chans) m[axis] = muscles[i];
      localR[node] = this.unproject(av.nodes[node].axes, m);
    }
    // Unity's twist distribution: a limb bone keeps its Avatar's share of its own roll and turns its child
    // by the rest, about the same axis (unity_assets.distribute_twist; matches HumanPoseHandler to 0.04 deg)
    for (const { b, c, pass, axis, muscle } of this.twist) {
      const half = 0.5 * pass * this.roll(av.nodes[b].axes, muscles[muscle]);
      const s = Math.sin(half);
      const q: Quat = [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
      localR[b] = qmul(localR[b], qconj(q));
      localR[c] = qmul(q, localR[c]);
    }

    // global pose with the hips (and ancestors) at the origin
    const gt: Vec3[] = new Array(n);
    const gr: Quat[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const nd = av.nodes[i];
      const zero = this.zeroed.has(i);
      const lt: Vec3 = zero ? [0, 0, 0] : nd.t;
      const lr: Quat = zero ? [0, 0, 0, 1] : localR[i];
      if (nd.parent < 0) {
        gt[i] = lt;
        gr[i] = lr;
      } else {
        gt[i] = add(gt[nd.parent], qrot(gr[nd.parent], lt));
        gr[i] = qmul(gr[nd.parent], lr);
      }
    }

    // Unity's body frame: the mass-weighted centre (MASS_POINT) + hips/shoulders orientation
    let cx = 0, cy = 0, cz = 0, den = 0;
    for (const { m, ends } of this.massBones) {
      for (const [n, w] of ends) {
        const p = gt[n], k = m * w;
        cx += p[0] * k; cy += p[1] * k; cz += p[2] * k;
      }
      den += m;
    }
    const com: Vec3 = [cx / den, cy / den, cz / den];
    const B = av.bones;
    const up0 = sub(scale(add(gt[B.LeftUpperArm], gt[B.RightUpperArm]), 0.5),
      scale(add(gt[B.LeftUpperLeg], gt[B.RightUpperLeg]), 0.5));
    let right = add(sub(gt[B.RightUpperLeg], gt[B.LeftUpperLeg]), sub(gt[B.RightUpperArm], gt[B.LeftUpperArm]));
    const up = normalize(up0);
    const fwd = normalize(cross(right, up));
    right = cross(up, fwd);
    const qb = matToQuat(right, up, fwd);

    const hq = qmul(rootQ, qconj(qb));
    localR[av.hips] = hq;
    return { localR, hipsT: sub(rootT, qrot(hq, com)) };
  }


  /** World positions (Unity space) of every human skeleton node for a solved pose. */
  globalPositions(pose: Pose): Vec3[] {
    const av = this.av;
    const gt: Vec3[] = new Array(av.nodes.length);
    const gr: Quat[] = new Array(av.nodes.length);
    for (let i = 0; i < av.nodes.length; i++) {
      const nd = av.nodes[i];
      let lt: Vec3 = nd.t;
      let lr: Quat = pose.localR[i];
      if (i === av.hips) lt = pose.hipsT;
      else if (this.zeroed.has(i)) {
        lt = [0, 0, 0];
        lr = [0, 0, 0, 1];
      }
      if (nd.parent < 0) {
        gt[i] = lt;
        gr[i] = lr;
      } else {
        gt[i] = add(gt[nd.parent], qrot(gr[nd.parent], lt));
        gr[i] = qmul(gr[nd.parent], lr);
      }
    }
    return gt;
  }
}
