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
  /** The pictures on its screens (AlstTvScreenReceiver.JoinedImageFileName: comma-separated, one per screen). */
  images?: [number, string][];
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

/**
 * A prop's picture screens (the TvScreenObjects' image renderers: the meshes named `*screen*`), in
 * TvScreenObject.Sort order (left to right as seen from the front: glTF x falls as Unity x rises). The game
 * downloads each picture from the asset server's wiht_fes_images/, which is gone; the ones recovered from the
 * archive videos (scripts/withmeets_tv_images.py) are live/tv/<name>.webp. A screen without a picture keeps
 * its own material.
 */
export class TvScreens {
  private readonly screens: { mesh: THREE.Mesh; own: THREE.Material; name: string }[] = [];
  private shown = "";
  /** One material per picture, shared by every screen showing it (textures load once). */
  private static cache = new Map<string, Promise<THREE.MeshBasicMaterial | null>>();

  constructor(root: THREE.Object3D, private readonly assetBase: string, private readonly invalidate: () => void) {
    const found: { mesh: THREE.Mesh; x: number }[] = [];
    root.updateMatrixWorld(true); // just loaded: node transforms aren't in the world matrices yet
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && /screen/i.test(m.name)) {
        m.geometry.computeBoundingBox();
        const c = m.geometry.boundingBox!.getCenter(new THREE.Vector3());
        found.push({ mesh: m, x: m.localToWorld(c).x });
      }
    });
    found.sort((a, b) => b.x - a.x);
    for (const f of found) this.screens.push({ mesh: f.mesh, own: f.mesh.material as THREE.Material, name: "" });
  }

  get count() {
    return this.screens.length;
  }

  /** Show the pictures named at t ("" = none); screens whose picture didn't change are left alone. */
  show(joined: string) {
    if (joined === this.shown) return;
    this.shown = joined;
    const names = joined ? joined.split(",") : [];
    this.screens.forEach((s, i) => {
      const name = names[i] ?? "";
      if (name === s.name) return;
      s.name = name;
      if (!name) {
        s.mesh.material = s.own;
        return;
      }
      const stem = name.replace(/\.[^.]+$/, "");
      const side = (s.own as THREE.MeshBasicMaterial).side;
      const key = `${stem}|${side}`;
      let mat = TvScreens.cache.get(key);
      if (!mat) {
        mat = new THREE.TextureLoader().loadAsync(`${this.assetBase}/tv/${stem}.webp`).then((t) => {
          t.colorSpace = THREE.SRGBColorSpace;
          t.flipY = false; // the export flips v (v' = 1 - v): the picture's top row is v' = 0
          return new THREE.MeshBasicMaterial({ map: t, side });
        }).catch(() => null);
        TvScreens.cache.set(key, mat);
      }
      mat.then((m) => {
        if (s.name !== name) return; // changed again meanwhile
        s.mesh.material = m ?? s.own; // a picture that wasn't recovered: the screen's own material
        this.invalidate();
      });
    });
  }
}

/** The pictures a prop's screens show at t. */
export function imagesAt(e: PropEntry, t: number): string {
  return valueAt(e.images ?? [], t) ?? "";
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
      if (mesh.userData.rendererEnabled === false) mesh.visible = false;
    }),
  );
  // the prefab's inactive GameObjects, meshes or not (their children go with them)
  gltf.scene.traverse((o) => {
    if (o.userData.active === false) o.visible = false;
  });
  return gltf.scene;
}
