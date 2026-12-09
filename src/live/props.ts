/**
 * Room props in the With×MEETS recordings (the whiteboard, furniture, a member's gaming chair...).
 *
 * The stream spawns one `ScenePropManipulator` per prop (scripts/alst_export.py writes them to
 * <live>/props.json); the props are the game's `3d_prop_<id:03>` prefabs (masterdata liveprops,
 * exported with export_costume.py to live/prop/). `CreatePropFromMasterId` instantiates the prefab at
 * its own world pose, so most props stay where the prefab root puts them; the few the stream moves
 * get world WorldPosition / WorldRotation values, which replace the root's transform.
 */
import * as THREE from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { gamePropMaterial } from "../engine/gamePropMaterial";
import { toGltfQ, toGltfT, type Quat, type Vec3 } from "./humanoid";
import { ROOM_BG_SHADER, createRoomBgMaterial } from "./stageLighting";

/** One spawned prop, with its state changes (video seconds; Unity world space). */
export interface PropEntry {
  prop: number;
  from: number;
  until: number | null;
  visible: [number, number][];
  position: [number, Vec3][];
  rotation: [number, Quat][];
  trigger: [number, string][];
}

export interface PropsJson {
  format: string;
  props: PropEntry[];
}

/** Unity's built-in Unlit/Texture (unity_builtin_extra in the APK's data.unity3d, path id 10752). */
export const BUILTIN_UNLIT_TEXTURE = /^unity_builtin_extra:10752$/;

export const propAssetId = (prop: number) => `3d_prop_${String(prop).padStart(3, "0")}`;

/** The last value set at or before t (changes are in time order), or null before the first. */
function valueAt<T>(changes: [number, T][], t: number): T | null {
  let v: T | null = null;
  for (const [at, x] of changes) {
    if (at > t) break;
    v = x;
  }
  return v;
}

/** Whether the prop is up at t, and its world pose there (null = the prefab's own). */
export function propStateAt(e: PropEntry, t: number): { visible: boolean; position: Vec3 | null; rotation: Quat | null } {
  const alive = t >= e.from && (e.until === null || t < e.until);
  return {
    visible: alive && (valueAt(e.visible, t) ?? 1) !== 0,
    position: valueAt(e.position, t),
    rotation: valueAt(e.rotation, t),
  };
}

/** Place a prop's root (the prefab root under the GLB scene) at its pose at t. */
export function placeProp(root: THREE.Object3D, rest: { position: THREE.Vector3; quaternion: THREE.Quaternion }, e: PropEntry, t: number): boolean {
  const s = propStateAt(e, t);
  if (s.position) root.position.fromArray(toGltfT(s.position));
  else root.position.copy(rest.position);
  if (s.rotation) root.quaternion.fromArray(toGltfQ(s.rotation));
  else root.quaternion.copy(rest.quaternion);
  return s.visible;
}

/**
 * A prop's model with the game's shading: the rooms' background shader (base × its own lightmap,
 * stageLighting.ts) where the material uses it, else an unlit port (URP Unlit and Unity's built-in
 * Unlit/Texture, unity_builtin_extra 10752, both texture × colour).
 */
export async function prepareProp(gltf: GLTF): Promise<THREE.Object3D> {
  const loadTexture = (i: number) => gltf.parser.getDependency("texture", i) as Promise<THREE.Texture>;
  const meshes: THREE.Mesh[] = [];
  gltf.scene.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
  });
  await Promise.all(
    meshes.map(async (mesh) => {
      const src = mesh.material as THREE.Material;
      const unity = src.userData?.unity;
      if (unity?.shader === ROOM_BG_SHADER) {
        // export_costume.py keeps each slot as {index, scale, offset}
        const tex: Record<string, { index: number; scale: [number, number]; offset: [number, number] }> = unity.textures ?? {};
        const base = tex._BaseMap;
        mesh.material = await createRoomBgMaterial(
          src.name,
          { floats: unity.floats ?? {}, colors: unity.colors ?? {}, textures: Object.fromEntries(Object.entries(tex).map(([k, v]) => [k, v.index])) },
          loadTexture,
          base ? [base.scale[0], base.scale[1], base.offset[0], base.offset[1]] : [1, 1, 0, 0],
        );
      } else {
        const m = (mesh.material = await gamePropMaterial(src, gltf.parser)) as THREE.MeshBasicMaterial;
        if (BUILTIN_UNLIT_TEXTURE.test(unity?.shader ?? "")) m.color.setRGB(1, 1, 1); // tex2D(_MainTex) alone
      }
      mesh.visible = mesh.userData.active !== false && mesh.userData.rendererEnabled !== false;
    }),
  );
  return gltf.scene;
}
