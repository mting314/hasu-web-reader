/**
 * The members' own toon shading in the Fes×LIVE viewer: the game's MELPOT/Toon/UberToonShader and
 * Character/ToonShader_CharacterEye programs (src/engine/gameToonMaterial.ts, the same ones the
 * story reader runs; the live costumes use the very same shader objects) with each material's
 * stored values (`extras.unity`, scripts/export_live_costume.py), lit like the venue lights them.
 *
 * Lighting, from the venue scene (3d_stage_39, which LiveSceneControllerLogic.LoadLocationAssets
 * loads through AddSceneViewAsync(name, active: true), so its RenderSettings are the ones in use):
 * - main light = `ChLight`, the scene's only Light: directional, colour (1, 1, 1), intensity 1, world
 *   rotation (45, 180, 0), i.e. shining from the audience side 45° above the stage; culling mask =
 *   layer 21 (the members). No code rotates it.
 * - ambient = the scene's stored ambient probe (Skybox mode; nothing in the client sets ambient: the
 *   RenderSettings ambient setters are stripped from the build). The toon shader only reads the
 *   constant term (unity_SHAr/g/b.w = L0 - L2(m=0) per channel) as a floor under the light colour:
 *   max(sRGB(SH), 0.1). It matters in the songs, whose tracks dim the key light.
 * - the timelines' CharacterLighting AvatarRendererTracks set material values per segment
 *   (_OverrideMainLightColor + _KeyLightColor × _MainLightIntensity replace the light colour,
 *   _MainLightOffset tilts its direction, shadow steps/colours, rim, specular, matcap, ambient
 *   colour); stageLighting.ts mixes them and applyAvatarTrack writes them to these materials.
 * The venue has no additional lights: the DMX moving lights are meshes (dmxRender.ts) whose floor
 * pools the game keeps off the members.
 */
import * as THREE from "three";
import {
  applyGameToonPasses,
  applyStencil,
  bindObjectSpace,
  createGameEyeMaterial,
  createGameToonPasses,
  setToonLighting,
  setUnityWorldMirror,
  unityWorldToThree,
  CHARACTER_EYE_SHADER,
  UBER_EYE_SHADER,
  UBER_TOON_HLSL_SHADER,
  UBER_TOON_SHADER,
  type UnityMaterial,
} from "../engine/gameToonMaterial";
import { createEyeHighlightMaterial } from "../engine/UberToonMaterial";
import type { AvatarValues, RendererTrack } from "./stageLighting";

/** ChLight and the ambient probe of 3d_stage_39 (see the header). */
export const LIVE_LIGHTING = {
  lightEulerUnity: [45, 180, 0] as [number, number, number],
  color: [1, 1, 1] as [number, number, number],
  // RenderSettings.m_AmbientProbe: sh[ch*9 + 0] - sh[ch*9 + 6]
  ambientSH: [0.167068 - 0.011857, 0.209428 - 0.017416, 0.287856 - 0.023270] as [number, number, number],
};

/** Set the toon shaders' globals for the live viewer (x-mirrored world, ChLight, venue ambient). */
export function useLiveLighting() {
  setUnityWorldMirror("x");
  setToonLighting(LIVE_LIGHTING);
}

const TOON = new Set([UBER_TOON_SHADER, UBER_TOON_HLSL_SHADER]);
const EYE = new Set([CHARACTER_EYE_SHADER, UBER_EYE_SHADER]);
const HIGHLIGHT = "Character/ToonShader_CharacterHighlight";
/** The shader's SubShader queue ("Geometry"), for materials that keep the default (-1). */
const SHADER_QUEUE = 2000;

/** One Unity material slot of a renderer, with every pass that reads that material. */
export interface MemberMaterialSlot {
  /** Renderer GameObject name (AvatarRendererTrack meshName). */
  node: string;
  /** Inspix.CharacterMeshCategory (0 Face, 1 Hair, 2 Cloth, 3 Skin, 4 Eye), from CharacterMeshReference. */
  category: number | null;
  /** Material slot (submesh) index. */
  index: number;
  materials: THREE.ShaderMaterial[];
}

/** A drawn mesh with the game's material. */
export interface GameMesh {
  mesh: THREE.Mesh;
  /** The Outline pass's twin mesh (UberToon renderers). */
  outline: THREE.Mesh | null;
  /** Unity render queue: draw order among the member's meshes (the outline follows at + 0.5). */
  order: number;
  /** The exported glTF material (texture and alpha mode), for the plain look and the depth twin. */
  src: THREE.Material;
  /** The lit pass's object-space binding (uObjectToWorld), only valid while it is the mesh's material. */
  objectSpace: THREE.Object3D["onBeforeRender"];
  /** Not drawn in the plain look (eye shadow, highlight). */
  plainHidden: boolean;
}

export interface GameCostume {
  meshes: GameMesh[];
  slots: MemberMaterialSlot[];
}

/** Does this costume GLB carry the full Unity materials (export_live_costume.py with extras.unity)? */
export function hasUnityMaterials(root: THREE.Object3D): boolean {
  let found = false;
  root.traverse((o) => {
    const m = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).material : null;
    if (m && !Array.isArray(m) && m.userData?.unity?.shader) found = true;
  });
  return found;
}

/** pygltflib drops empty objects from extras: put back what gameToonMaterial expects. */
function normalized(u: Partial<UnityMaterial>): UnityMaterial {
  return {
    shader: u.shader ?? null, keywords: u.keywords ?? [], renderQueue: u.renderQueue ?? -1,
    floats: u.floats ?? {}, colors: u.colors ?? {}, textures: u.textures ?? {},
  };
}

/**
 * Give every renderer of a costume its game material (and the outline twin), hide what the prefab
 * has inactive or disabled and what uses a shader we don't run (EyeLens' Highlight_Distortion).
 */
export async function prepareLiveCostume(
  root: THREE.Object3D,
  loadTexture: (index: number) => Promise<THREE.Texture>,
  /** The textures hold the game's own bottom-up rows (an ASTC export, export_astc.py). */
  unityRows = false,
): Promise<GameCostume> {
  const meshes: THREE.Mesh[] = [];
  root.traverse((o) => {
    if (o.userData.active === false || o.userData.rendererEnabled === false) o.visible = false;
    if ((o as THREE.Mesh).isMesh) {
      o.frustumCulled = false; // skinned bounds don't follow the animation
      meshes.push(o as THREE.Mesh);
    }
  });
  // renderer node + slot index of each primitive mesh, before outline twins join the groups
  const place = new Map<THREE.Mesh, { node: THREE.Object3D; index: number }>();
  for (const mesh of meshes) {
    if (mesh.userData.rootBone !== undefined || !mesh.parent) place.set(mesh, { node: mesh, index: 0 });
    else {
      const prims = mesh.parent.children.filter((c) => (c as THREE.Mesh).isMesh);
      place.set(mesh, { node: mesh.parent, index: prims.indexOf(mesh) });
    }
  }
  const out: GameCostume = { meshes: [], slots: [] };
  await Promise.all(
    meshes.map(async (mesh) => {
      const src = mesh.material as THREE.MeshStandardMaterial;
      if (!src?.userData?.unity) return;
      const unity = normalized(src.userData.unity);
      const { node, index } = place.get(mesh)!;
      const rootBoneName: string | undefined = node.userData.rootBone;
      const rootBone = rootBoneName ? (root.getObjectByName(rootBoneName) ?? null) : null;
      const queue = unity.renderQueue >= 0 ? unity.renderQueue : SHADER_QUEUE;
      const slot: MemberMaterialSlot = {
        node: node.name, category: typeof node.userData.meshCategory === "number" ? node.userData.meshCategory : null,
        index, materials: [],
      };
      let outline: THREE.Mesh | null = null;
      if (unity.shader && TOON.has(unity.shader)) {
        const passes = await createGameToonPasses(src.name, unity, loadTexture, unityRows);
        outline = applyGameToonPasses(mesh, passes, rootBone);
        outline.morphTargetDictionary = undefined; // shares the influences; FaceRig drives the mesh once
        outline.frustumCulled = false;
        slot.materials.push(passes.forward, passes.outline);
      } else if (unity.shader && EYE.has(unity.shader)) {
        const eye = await createGameEyeMaterial(src.name, unity, loadTexture, unityRows);
        mesh.material = eye.material;
        bindObjectSpace(mesh, rootBone);
        slot.materials.push(eye.material);
      } else if (unity.shader === HIGHLIGHT && src.map) {
        // the story reader's port of the highlight (its compiled program isn't converted yet)
        const m = createEyeHighlightMaterial(src.map, { clip: unity.floats._AlphaClipThreshold ?? 0.5, unityRows });
        applyStencil(m, unity.floats);
        mesh.material = m;
      } else {
        mesh.visible = false;
        return;
      }
      mesh.renderOrder = queue;
      out.slots.push(slot);
      out.meshes.push({
        mesh, outline, order: queue, src, objectSpace: mesh.onBeforeRender,
        plainHidden: unity.shader === HIGHLIGHT || /^EyeShadow/.test(node.name),
      });
    }),
  );
  for (const g of out.meshes) for (const m of [g.mesh.material, g.outline?.material]) if (m) rememberBlend(m as THREE.Material);
  return out;
}

// --- ghosting (the members' opacity slider) ----------------------------------------------------

interface BlendState {
  blending: THREE.Blending;
  blendSrc: THREE.BlendingSrcFactor;
  blendDst: THREE.BlendingDstFactor;
  blendSrcAlpha: THREE.Material["blendSrcAlpha"];
  blendDstAlpha: THREE.Material["blendDstAlpha"];
  transparent: boolean;
}

function rememberBlend(m: THREE.Material) {
  m.userData.liveBlend = {
    blending: m.blending, blendSrc: m.blendSrc, blendDst: m.blendDst, blendSrcAlpha: m.blendSrcAlpha,
    blendDstAlpha: m.blendDstAlpha, transparent: m.transparent,
  } satisfies BlendState;
}

/** three skips blending for an opaque NormalBlending material, like NoBlending. */
const unblended = (b: BlendState) =>
  b.blending === THREE.NoBlending || (b.blending === THREE.NormalBlending && !b.transparent);

/** Whether a pass draws unblended (One Zero), so constant-alpha ghosting can stand in for it. */
export function isOpaquePass(m: THREE.Material): boolean {
  const b = m.userData.liveBlend as BlendState | undefined;
  return !!b && unblended(b);
}

/**
 * Draw an unblended game pass at `alpha` (1 = as the game draws it): blend with the constant
 * alpha, so the shader's own output is left alone. Blended passes (brow/eye-shadow outlines) can't
 * take a second alpha factor and are hidden by the caller while ghosted.
 */
export function setGhostAlpha(m: THREE.Material, alpha: number) {
  const b = m.userData.liveBlend as BlendState | undefined;
  if (!b || !unblended(b)) return;
  const ghost = alpha < 0.999;
  if (m.transparent !== (b.transparent || ghost)) m.needsUpdate = true;
  m.transparent = b.transparent || ghost;
  if (ghost) {
    m.blending = THREE.CustomBlending;
    m.blendSrc = THREE.ConstantAlphaFactor;
    m.blendDst = THREE.OneMinusConstantAlphaFactor;
    m.blendSrcAlpha = THREE.ConstantAlphaFactor;
    m.blendDstAlpha = THREE.OneMinusConstantAlphaFactor;
    m.blendAlpha = alpha;
  } else {
    m.blending = b.blending;
    m.blendSrc = b.blendSrc;
    m.blendDst = b.blendDst;
    m.blendSrcAlpha = b.blendSrcAlpha;
    m.blendDstAlpha = b.blendDstAlpha;
  }
}

// --- the timelines' avatar renderer tracks -----------------------------------------------------

/** Which of a costume's material slots a track addresses (AvatarRendererTrack.ResolveControlMaterialIndex). */
function trackSlots(track: RendererTrack, slots: MemberMaterialSlot[]): MemberMaterialSlot[] {
  if (track.meshes) {
    // materialRefDataArray: the named renderers' listed slots
    return slots.filter((s) => track.meshes!.some((m) => m.name === s.node && m.materialIndexes.includes(s.index)));
  }
  // AvatarModelsMaterialSlotResolver: every slot of the renderers in those categories
  const parts = track.parts ?? [];
  return slots.filter((s) => s.category !== null && parts.includes(s.category));
}

/** How an avatar-track value goes into a uniform: a colour, a float, a vector, or the light offset. */
const enum AvatarKind { Color, Float, Vector, LightOffset }

/** One uniform an avatar track writes on a rig, and which of the track's values (bindAvatarTrack). */
export interface AvatarBinding {
  u: THREE.IUniform;
  kind: AvatarKind;
  i: number;
}

/**
 * The uniforms a track writes on a rig: the material slots it addresses (trackSlots) out of all the
 * rig's, worked out once per track and rig instead of looking each property up by name every frame.
 */
export function bindAvatarTrack(track: RendererTrack, rigSlots: MemberMaterialSlot[]): AvatarBinding[] {
  const out: AvatarBinding[] = [];
  for (const slot of trackSlots(track, rigSlots)) {
    for (const m of slot.materials) {
      const un = m.uniforms;
      track.colors.forEach((name, i) => un[name] && out.push({ u: un[name], kind: AvatarKind.Color, i }));
      track.floats.forEach((name, i) => typeof un[name]?.value === "number" && out.push({ u: un[name], kind: AvatarKind.Float, i }));
      (track.vectors ?? []).forEach((name, i) =>
        un[name] && out.push({ u: un[name], kind: name === "_MainLightOffset" ? AvatarKind.LightOffset : AvatarKind.Vector, i }));
    }
  }
  return out;
}

type SavedValue = number | THREE.Vector2 | THREE.Vector3 | THREE.Vector4;

/**
 * Writes avatar-track values into material uniforms, remembering each uniform's own value the
 * first time so reset() can put it back (a blank track leaves the material's value, like the
 * game's RendererTrackCore, which copies the original material back for blank tracks).
 */
export class AvatarTrackWriter {
  /** The uniforms written since the last reset, and their own values. */
  private saved = new Map<THREE.IUniform, SavedValue>();
  /** A reusable copy per vector uniform, so saving doesn't allocate every frame (weak: rigs get freed). */
  private copies = new WeakMap<THREE.IUniform, Exclude<SavedValue, number>>();

  private save(u: THREE.IUniform) {
    if (this.saved.has(u)) return;
    const v = u.value as SavedValue;
    if (typeof v === "number") {
      this.saved.set(u, v);
      return;
    }
    let c = this.copies.get(u);
    // the same kind of vector as the value (a replaced value object gets a fresh copy)
    if (c && c.constructor === v.constructor) (c as THREE.Vector4).copy(v as THREE.Vector4);
    else this.copies.set(u, (c = v.clone()));
    this.saved.set(u, c);
  }

  reset() {
    for (const [u, v] of this.saved) {
      if (typeof v === "number") u.value = v;
      else (u.value as THREE.Vector4).copy(v as THREE.Vector4);
    }
    this.saved.clear();
  }

  get dirty(): boolean {
    return this.saved.size > 0;
  }

  apply(values: AvatarValues, bindings: AvatarBinding[]) {
    for (const { u, kind, i } of bindings) {
      if (kind === AvatarKind.Float) {
        const v = values.floats[i];
        if (v === null || v === undefined) continue;
        this.save(u);
        u.value = v;
        continue;
      }
      const v = kind === AvatarKind.Color ? values.colors[i] : values.vectors[i];
      if (!v) continue;
      this.save(u);
      // a world-space offset added to the light direction (converted like gameToonMaterial does)
      if (kind === AvatarKind.LightOffset) (u.value as THREE.Vector3).copy(unityWorldToThree([v[0], v[1], v[2]]));
      else setVector(u, v[0], v[1], v[2], v[3]);
    }
  }
}

function setVector(u: THREE.IUniform, x: number, y: number, z: number, w: number) {
  const val = u.value as THREE.Vector4 | THREE.Vector3 | THREE.Vector2;
  if ((val as THREE.Vector4).isVector4) (val as THREE.Vector4).set(x, y, z, w);
  else if ((val as THREE.Vector3).isVector3) (val as THREE.Vector3).set(x, y, z);
  else if ((val as THREE.Vector2).isVector2) (val as THREE.Vector2).set(x, y);
}
