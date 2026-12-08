/**
 * Hand props (microphones, fans, ...) in the Fes×LIVE recordings.
 *
 * The stream spawns one `CharacterItemManipulator` per prop (scripts/alst_export.py --items writes
 * them to <live>/items.json); the props themselves are the game's `3d_item_<id:D9>` prefabs
 * (scripts/export_live_items.py, under live/item/ with the masterdata liveitems records). In the game
 * `ItemManipulator.CreateItemObject` instantiates the prefab under the manipulator, keeping the
 * prefab root's own transform (the grip offset), and `ItemSyncTransform` copies the bound bone's
 * world position and rotation, not its scale, onto the manipulator every frame.
 */
import * as THREE from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { hasUnityMaterials, prepareLiveCostume } from "./memberToon";
import { gamePropMaterial } from "../engine/gamePropMaterial";

/** One spawned prop: shown from `from` until its DestroyObject (null = the end), visible per IsVisible. */
export interface ItemEntry {
  item: number;
  from: number;
  until: number | null;
  visible: [number, number][];
}

export interface ItemsJson {
  format: string;
  members: Record<string, ItemEntry[]>;
}

/** The masterdata liveitems records: bone is Unity's HumanBodyBones, pose a liveposes id. */
export interface ItemTable {
  format: string;
  items: Record<string, { label: string; bone: number; pose: number | null }>;
}

/** Unity's HumanBodyBones enum, by value (names as in AvatarJson.bones). */
const HUMAN_BODY_BONES = [
  "Hips", "LeftUpperLeg", "RightUpperLeg", "LeftLowerLeg", "RightLowerLeg", "LeftFoot", "RightFoot", "Spine", "Chest",
  "Neck", "Head", "LeftShoulder", "RightShoulder", "LeftUpperArm", "RightUpperArm", "LeftLowerArm", "RightLowerArm",
  "LeftHand", "RightHand", "LeftToes", "RightToes", "LeftEye", "RightEye", "Jaw",
  "LeftThumbProximal", "LeftThumbIntermediate", "LeftThumbDistal", "LeftIndexProximal", "LeftIndexIntermediate",
  "LeftIndexDistal", "LeftMiddleProximal", "LeftMiddleIntermediate", "LeftMiddleDistal", "LeftRingProximal",
  "LeftRingIntermediate", "LeftRingDistal", "LeftLittleProximal", "LeftLittleIntermediate", "LeftLittleDistal",
  "RightThumbProximal", "RightThumbIntermediate", "RightThumbDistal", "RightIndexProximal", "RightIndexIntermediate",
  "RightIndexDistal", "RightMiddleProximal", "RightMiddleIntermediate", "RightMiddleDistal", "RightRingProximal",
  "RightRingIntermediate", "RightRingDistal", "RightLittleProximal", "RightLittleIntermediate", "RightLittleDistal",
  "UpperChest",
];

export function humanBoneName(bone: number): string | null {
  return HUMAN_BODY_BONES[bone] ?? null;
}

/** The props a member holds and shows at time t (a mic and a fan at once in A Day in Summer Light's encore). */
export function itemsAt(entries: ItemEntry[] | undefined, t: number): ItemEntry[] {
  const out: ItemEntry[] = [];
  for (const entry of entries ?? []) {
    if (t < entry.from || (entry.until !== null && t >= entry.until)) continue;
    let visible = false;
    for (const [at, v] of entry.visible) {
      if (at > t) break;
      visible = v !== 0;
    }
    if (visible) out.push(entry);
  }
  return out;
}

export const itemAssetId = (item: number) => `3d_item_${String(item).padStart(9, "0")}`;

/** Shaders prepareLiveCostume runs (the game's toon, eye and highlight programs). */
const CHARACTER_SHADER = /^(MELPOT\/Toon\/|Character\/)/;

/**
 * A prop's model, ready to place: the game's toon materials (prepareLiveCostume) for UberToon
 * renderers, and gamePropMaterial (an unlit port of Universal Render Pipeline/Unlit, e.g. the fans)
 * for every other shader, which prepareLiveCostume would leave hidden.
 */
export async function prepareItem(gltf: GLTF): Promise<THREE.Object3D> {
  const root = gltf.scene;
  const loadTexture = (i: number) => gltf.parser.getDependency("texture", i) as Promise<THREE.Texture>;
  const unlit: THREE.Mesh[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    const m = mesh.isMesh ? (mesh.material as THREE.Material) : null;
    const shader: string | undefined = m && !Array.isArray(m) ? m.userData?.unity?.shader : undefined;
    if (shader && !CHARACTER_SHADER.test(shader)) unlit.push(mesh);
  });
  const plain = await Promise.all(unlit.map((mesh) => gamePropMaterial(mesh.material as THREE.Material, gltf.parser)));
  if (hasUnityMaterials(root)) await prepareLiveCostume(root, loadTexture);
  unlit.forEach((mesh, i) => {
    mesh.material = plain[i];
    mesh.visible = mesh.userData.active !== false && mesh.userData.rendererEnabled !== false;
  });
  return root;
}
