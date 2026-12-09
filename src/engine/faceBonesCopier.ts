import * as THREE from "three";

/** FaceBonesCopier's fields: {field: [face bone, body bone]} (node names). */
export type FaceBonePairs = Partial<Record<"spine03" | "neck" | "head" | "leftEye" | "rightEye", [string, string]>>;

/** The pairs scripts/export_costume.py records as node extras `faceBonesCopier`, or null. */
function recordedPairs(root: THREE.Object3D): FaceBonePairs | null {
  let pairs: FaceBonePairs | null = null;
  root.traverse((node) => {
    if (node.userData.faceBonesCopier) pairs = node.userData.faceBonesCopier;
  });
  return pairs;
}

/**
 * The game's `Inspix.FaceBonesCopier`. The face rig (`3d_face_<id>`) is a sibling of the body,
 * not its child; every frame after animation (LateUpdate, RVA 0x4F4A440) the game copies the body
 * onto it: the face's spine03 takes the body UpperChest's world position and rotation, and its
 * neck, head and eyes take the local rotations of the body's Neck, Head and eyes.
 *
 * The pairs default to the ones scripts/export_costume.py records as node extras `faceBonesCopier`
 * ({field: [face bone, body bone]}); the choreo viewer's costumes don't record them and pass their
 * own (LiveStage). Returns the per-frame copy, or null if the costume has none.
 */
export function createFaceBonesCopier(
  root: THREE.Object3D,
  pairs: FaceBonePairs | null = recordedPairs(root),
): (() => void) | null {
  if (!pairs) return null;
  const find = ([face, body]: [string, string]) => {
    const f = root.getObjectByName(face);
    const b = root.getObjectByName(body);
    return f && b ? { face: f, body: b } : null;
  };
  const spine = pairs.spine03 ? find(pairs.spine03) : null;
  const locals = (["neck", "head", "leftEye", "rightEye"] as const)
    .map((k) => (pairs[k] ? find(pairs[k]) : null))
    .filter((x): x is { face: THREE.Object3D; body: THREE.Object3D } => x !== null);
  if (!spine && !locals.length) return null;
  // the choreo viewer's face hangs under the body head: walking its parent's chain covers UpperChest's
  let bodyAbove = false;
  for (let o = spine?.face.parent ?? null; o && !bodyAbove; o = o.parent) bodyAbove = o === spine!.body;

  const world = new THREE.Matrix4();
  const parentInv = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  return () => {
    if (spine?.face.parent) {
      spine.face.parent.updateWorldMatrix(true, false);
      if (!bodyAbove) spine.body.updateWorldMatrix(true, false);
      // spine03.position / .rotation = UpperChest's (world space); its own scale stays
      spine.body.matrixWorld.decompose(pos, quat, scale);
      world.compose(pos, quat, spine.face.scale);
      parentInv.copy(spine.face.parent.matrixWorld).invert();
      world.premultiply(parentInv).decompose(spine.face.position, spine.face.quaternion, scale);
    }
    for (const { face, body } of locals) face.quaternion.copy(body.quaternion);
  };
}
