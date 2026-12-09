/**
 * The venue's baked lighting and the per-segment material changes the live's timelines make
 * (renderers.json, scripts/export_live_lighting.py).
 *
 * Lightbake shading, from the game's RS_LightBake_* programs (all variants share it):
 *   layers = Σ_c A_Lightmap(uv2).c × _A_Lightmap_c_Intensity × _A_Lightmap_c     (c = R, G, B, A)
 *   colour = base(uv0) × _BaseColor × _BaseColor_intensity [× _BaseColorSuppress]
 *            × clamp(vertexColour + _VertexColor) [× _DefaultLightMap_Color] × _Default_LightMap(uv1)
 *            + layers
 * RS_LightMap_Unlit / _UnlitCutOut (3d_stage_02's plaza floor, props, fountain and roof lattice) take the
 * same material and differ only in the middle factor: vertex colour (Unlit) or Overlay(_VertexColor,
 * vertex colour) (CutOut), and sRGB(_DefaultLightMap_Color), with no layers or intensity.
 * In RS_LightBake_Add* that is the output. RS_LightBake_Ref (stage floor) and RS_FlowerSeal (the
 * flower seal) feed it to URP's Lit lighting as the albedo instead: diffuse = albedo × 0.96(1 - m)
 * × (ambient + main light + additional lights) + the reflection probe × specular. In the venue the
 * ambient is 0 (Skybox ambient at intensity 0), ChLight only lights layer 21 (the members) and the
 * scene has no other light (the floor's light pools are the DMX fixtures' BeamDecal meshes drawn
 * over it, dmxRender.ts), so these surfaces show only their probe reflection: env(reflect, mip = pr(1.7 - 0.7pr)·6) × intensity × 1/(r² + 1) ×
 * lerp(F0, grazing, (1 - N·V)⁴), F0 = lerp(0.04, albedo, m), grazing = saturate(smoothness + 1 -
 * 0.96(1 - m)), pr = 1 - smoothness, r = max(pr², 1/128). The project renders in gamma space, so
 * textures are sampled raw and the result is written as is.
 *
 * Timeline mixing, as RendererMixerBehaviour / IntegratedRendererClip.FindActiveClips: one clip
 * covering t -> its values; two (a, then b) -> w = mixOut((t - b.start) / (a.end - b.start)),
 * mixOut = EaseInOut(0, 1, 1, 0), value = a·w + b·(1 - w) (w > 0.99 -> a, w < 0.01 -> b; textures
 * aren't blended); none -> the track is blank and the material keeps its own value. Avatar tracks
 * (CharacterLighting) mix the same way, and their values go to the members' toon materials
 * (memberToon.ts), vectors included (_MainLightOffset, set with Material.SetVector).
 */
import * as THREE from "three";
import { resolveSegments, type Segment } from "./segments";

export interface RendererTrack {
  name: string;
  kind: "renderer" | "avatar";
  targets?: string[];
  characters?: number[];
  /** Avatar tracks: CharacterMeshCategory indexes (every slot of those renderers)... */
  parts?: number[];
  /** ...or named renderers and their slots (AvatarRendererTrack.materialRefDataArray). */
  meshes?: { name: string; materialIndexes: number[] }[];
  materialIndex: number;
  colors: string[];
  floats: string[];
  textures: string[];
  /** Vector properties (the track's textureStPropertyNames, set with Material.SetVector). */
  vectors?: string[];
  /** [start, end, colours rgba[], floats[], texture names (or null)[], vectors xyzw[] (with vectors)], sorted by start. */
  clips: [number, number, number[][], number[], (string | null)[], number[][]?][];
}

export interface RenderersJson {
  format: string;
  textures: Record<string, string>;
  timelines: Record<string, { tracks: RendererTrack[]; standIn?: string }>;
  /** The timeline whose venue lighting segments without their own use (export_live_lighting.py --fallback). */
  fallback?: string;
}

const VERT = /* glsl */ `
attribute vec2 uv1;
attribute vec2 uv2;
attribute vec4 color;
varying vec2 vUv0;
varying vec2 vUv1;
varying vec2 vUv2;
varying vec3 vColor;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
#include <batching_pars_vertex>
void main() {
  vUv0 = uv;
  vUv1 = uv1;
  vUv2 = uv2;
  vColor = color.rgb;
  mat4 model = modelMatrix;
#ifdef USE_BATCHING
  #include <batching_vertex>
  model = modelMatrix * batchingMatrix; // a venue batch (venueBatch.ts): the renderer's own matrix
#endif
  vec4 wp = model * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(model) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

/** A reflection probe's cube along a world-space direction (the export's faces are in Unity's axes: x flips). */
const PROBE_GLSL = /* glsl */ `
vec3 sampleProbe(samplerCube env, vec3 dir, float lod) {
  return textureLod(env, vec3(-dir.x, dir.y, dir.z), lod).rgb;
}`;

const FRAG = /* glsl */ `
uniform sampler2D uBase;
uniform sampler2D uDlm;
uniform sampler2D uALm;
uniform vec4 uBaseColor;
uniform float uBaseIntensity;
uniform float uSuppress;
uniform vec3 uVertexColor;
uniform int uVcMode;
uniform vec3 uDlmColor;
uniform vec4 uRepeat;
uniform vec3 uAColor[4];
uniform float uAIntensity[4];
uniform float uAlphaTest;
uniform float uBlend;
uniform samplerCube uEnv;
uniform float uEnvIntensity;
uniform sampler2D uMetalMap;
uniform float uMetalUv2;
uniform float uMetallic;
uniform float uSmoothness;
varying vec2 vUv0;
varying vec2 vUv1;
varying vec2 vUv2;
varying vec3 vColor;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
${PROBE_GLSL}
void main() {
  vec4 base = texture2D(uBase, vUv0 * uRepeat.xy + uRepeat.zw);
  if (uAlphaTest > 0.0 && base.a < uAlphaTest) discard;
  vec3 c = base.rgb * uBaseColor.rgb * uBaseIntensity * uSuppress;
  vec3 vc;
  if (uVcMode == 1) vc = vColor; // RS_LightMap_Unlit
  else if (uVcMode == 2) // RS_LightMap_UnlitCutOut: Shader Graph Overlay(base = _VertexColor, blend = vertex colour)
    vc = mix(1.0 - 2.0 * (1.0 - uVertexColor) * (1.0 - vColor), 2.0 * uVertexColor * vColor, step(uVertexColor, vec3(0.5)));
  else vc = clamp(vColor + uVertexColor, 0.0, 1.0);
  vc *= uDlmColor;
  vec3 dlm = texture2D(uDlm, vUv1).rgb;
  vec4 a = texture2D(uALm, vUv2) * vec4(uAIntensity[0], uAIntensity[1], uAIntensity[2], uAIntensity[3]);
  vec3 layers = a.r * uAColor[0] + a.g * uAColor[1] + a.b * uAColor[2] + a.a * uAColor[3];
  vec3 core = c * vc * dlm + layers;
#ifdef PBR
  // URP Lit with core as the albedo: no ambient, no main light (see the header), probe reflection
  float k = texture2D(uMetalMap, uMetalUv2 > 0.5 ? vUv2 : vUv1).r;
  float metallic = clamp(k * uMetallic, 0.0, 1.0);
  float smoothness = clamp(k * uSmoothness, 0.0, 1.0);
  float oneMinusReflectivity = 0.96 - 0.96 * metallic;
  vec3 f0 = mix(vec3(0.04), core, metallic);
  float pr = 1.0 - smoothness;
  float r = max(pr * pr, 0.0078125);
  vec3 n = normalize(vWorldNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 v = normalize(cameraPosition - vWorldPos);
  vec3 refl = reflect(-v, n);
  vec3 env = sampleProbe(uEnv, refl, pr * (1.7 - 0.7 * pr) * 6.0) * uEnvIntensity;
  float fresnel = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 4.0);
  float grazing = clamp(smoothness + 1.0 - oneMinusReflectivity, 0.0, 1.0);
  core = env * (1.0 / (r * r + 1.0)) * mix(f0, vec3(grazing), fresnel);
#endif
  gl_FragColor = vec4(core, uBlend > 0.5 ? base.a * uBaseColor.a : 1.0);
}`;

const CHANNELS = ["R", "G", "B", "A"] as const;

function solid(r: number, g: number, b: number, a: number): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
}
const WHITE = solid(255, 255, 255, 255);
const BLACK = solid(0, 0, 0, 0);

export interface UnityMaterial {
  floats: Record<string, number>;
  colors: Record<string, number[]>;
  textures: Record<string, number>;
}

/** Unity's LinearToSRGB (Shader Graph's Colorspace Conversion), as the programs inline it: pow(c, 1/2.4) form, unclamped above 1. */
const linearToSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92321 : 1.055 * Math.pow(Math.abs(v), 1 / 2.4) - 0.055);

const vec3Of = (c: number[] | undefined, d: number): THREE.Vector3 =>
  c ? new THREE.Vector3(c[0], c[1], c[2]) : new THREE.Vector3(d, d, d);

/** Is this exported venue material one of the lightbake shaders (it has a house lightmap)? */
export function isLightbake(src: THREE.Material): boolean {
  const u = src.userData.unity as UnityMaterial | undefined;
  return !!u?.textures && u.textures._Default_LightMap !== undefined;
}

/** A lightbake material with the game's shading, from an exported venue material. */
export interface ReflectionProbe {
  name: string;
  intensity: number;
  cube: THREE.CubeTexture;
  /** The probe's box (glTF space): centre and size. */
  position?: number[];
  boxSize?: number[];
}

/**
 * The probe Unity gives a renderer with these world bounds: of the probes whose boxes its bounds
 * touch, the one with the most overlap (the exports don't keep importance, so ties go by order).
 * Unity falls back to the skybox reflection when none touch, which isn't exported: the nearest
 * probe stands in.
 */
export function probeFor(probes: ReflectionProbe[], bounds: THREE.Box3): ReflectionProbe | undefined {
  const box = (r: ReflectionProbe) =>
    new THREE.Box3().setFromCenterAndSize(new THREE.Vector3().fromArray(r.position ?? [0, 0, 0]), new THREE.Vector3().fromArray(r.boxSize ?? [0, 0, 0]));
  let best: ReflectionProbe | undefined, bestVolume = 0;
  for (const r of probes) {
    const overlap = box(r).intersect(bounds);
    if (overlap.isEmpty()) continue;
    const s = overlap.getSize(new THREE.Vector3());
    const volume = s.x * s.y * s.z;
    if (!best || volume > bestVolume) [best, bestVolume] = [r, volume];
  }
  if (best) return best;
  const centre = bounds.getCenter(new THREE.Vector3());
  return probes.reduce<ReflectionProbe | undefined>((a, r) =>
    !a || box(r).distanceToPoint(centre) < box(a).distanceToPoint(centre) ? r : a, undefined);
}

export const GLASS_SHADER = "Shader Graphs/RS_Glass";
/** Is this exported venue material RS_Glass (3d_stage_02's dome), with its Unity values? */
export function isGlass(src: THREE.Material): boolean {
  return (src.userData.unityShader ?? "") === GLASS_SHADER && !!(src.userData.unity as UnityMaterial | undefined)?.floats;
}

const GLASS_FRAG = /* glsl */ `
uniform samplerCube uEnv;
uniform float uEnvIntensity;
uniform float uReflection;
uniform float uAlpha;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
${PROBE_GLSL}
void main() {
  vec3 n = normalize(vWorldNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 v = normalize(cameraPosition - vWorldPos);
  gl_FragColor = vec4(sampleProbe(uEnv, reflect(-v, n), 0.0) * uEnvIntensity * uReflection, uAlpha);
}`;

/**
 * RS_Glass, from its forward programs: a URP Lit-style surface (albedo = Overlay(sRGB(_BaseColor) ×
 * vertex colour, texture × sRGB(_GlassColor)), _Metalic, _Smoothness) lit by the main and additional
 * lights and ambient, plus its reflection probe sampled at mip 0 × _ReflectionStrength, with alpha
 * _GlassColor.a (Blend SrcAlpha OneMinusSrcAlpha, ZWrite off). In the venue none of the lights reach it
 * (see the header: ambient 0, ChLight only on the members), so what's left is the probe reflection
 * at about 35% opacity: the dome is a faint mirror you see the station and the Shinkansen through.
 */
export function createGlassMaterial(src: THREE.Material): THREE.ShaderMaterial {
  const u = src.userData.unity as UnityMaterial;
  const m = new THREE.ShaderMaterial({
    name: src.name,
    vertexShader: VERT,
    fragmentShader: GLASS_FRAG,
    uniforms: {
      uEnv: { value: null },
      uEnvIntensity: { value: 0 },
      uReflection: { value: u.floats._ReflectionStrength ?? 1 },
      uAlpha: { value: Math.min(1, Math.max(0, u.colors?._GlassColor?.[3] ?? 1)) },
    },
    transparent: true,
    depthWrite: false,
    side: src.side,
  });
  m.userData = { ...src.userData, glass: true };
  return m;
}

/** One renderer's glass, with its reflection probe (Unity picks probes per renderer); shares the probe's cube. */
export function copyGlassMaterial(m: THREE.ShaderMaterial, probe: ReflectionProbe | undefined): THREE.ShaderMaterial {
  const c = new THREE.ShaderMaterial({
    name: m.name, vertexShader: m.vertexShader, fragmentShader: m.fragmentShader,
    transparent: true, depthWrite: false, side: m.side,
    uniforms: {
      uEnv: { value: probe?.cube ?? null },
      uEnvIntensity: { value: probe?.intensity ?? 0 },
      uReflection: { value: m.uniforms.uReflection.value },
      uAlpha: { value: m.uniforms.uAlpha.value },
    },
  });
  c.userData = m.userData;
  return c;
}

export async function createLightbakeMaterial(
  src: THREE.MeshStandardMaterial,
  texture: (index: number) => Promise<THREE.Texture>,
  probes: ReflectionProbe[],
): Promise<THREE.ShaderMaterial> {
  const u = src.userData.unity as UnityMaterial;
  const shader: string = src.userData.unityShader ?? "";
  const raw = async (slot: string, fallback: THREE.Texture) => {
    const i = u.textures[slot];
    if (i === undefined) return fallback;
    const t = (await texture(i)).clone(); // the loader caches textures; another material may use it differently
    t.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    t.needsUpdate = true;
    return t;
  };
  const baseSlot = ["_Base_color", "_BaseMap", "_MainTex", "_Base"].find((s) => u.textures[s] !== undefined);
  const f = u.floats, c = u.colors;
  // RS_LightMap_Unlit(CutOut): base(uv0 × (_RepeatX, _RepeatY)) × _BaseColor × _Default_LightMap(uv1) ×
  // vertex colour (Unlit) or Overlay(_VertexColor, vertex colour) (CutOut) × _DefaultLightMap_Color, which
  // Shader Graph converts linear -> sRGB first (an HDR colour in a gamma-space project)
  const lmUnlit = shader.includes("RS_LightMap_Unlit");
  const cutOut = shader.includes("RS_LightMap_UnlitCutOut");
  const ry = f._RepeatY ?? 1;
  const repeat = shader.includes("RS_LightBake_Ref") && c._Repeat ? c._Repeat
    : lmUnlit ? [f._RepeatX ?? 1, ry, 0, 1 - ry] // in Unity's v-up UVs; the export flips v
    : [1, 1, 0, 0];
  const dlmColor = vec3Of(c._DefaultLightMap_Color, 1);
  if (lmUnlit) dlmColor.set(linearToSrgb(dlmColor.x), linearToSrgb(dlmColor.y), linearToSrgb(dlmColor.z));
  // URP Lit variants: metallic/smoothness from _MetallicMap (uv2, × _Metallic/_Glossiness) on the
  // floor, from _Mask (uv1, × _Metallic/_Smoothness) on the seal; the seal reflects its own probe
  const seal = shader.includes("RS_FlowerSeal");
  const pbr = seal || shader.includes("RS_LightBake_Ref");
  const probe = probes.find((p) => p.name.includes("Seal") === seal) ?? probes[0];
  const m = new THREE.ShaderMaterial({
    name: src.name,
    vertexShader: VERT,
    fragmentShader: FRAG,
    defines: pbr && probe ? { PBR: "" } : {},
    uniforms: {
      uEnv: { value: probe?.cube ?? null },
      uEnvIntensity: { value: probe?.intensity ?? 0 },
      uMetalMap: { value: await raw(seal ? "_Mask" : "_MetallicMap", WHITE) },
      uMetalUv2: { value: seal ? 0 : 1 },
      uMetallic: { value: f._Metallic ?? 0 },
      uSmoothness: { value: (seal ? f._Smoothness : f._Glossiness) ?? 0.5 },
      uBase: { value: baseSlot ? await raw(baseSlot, WHITE) : WHITE },
      uDlm: { value: await raw("_Default_LightMap", WHITE) },
      uALm: { value: await raw("_A_Lightmap", BLACK) },
      uBaseColor: { value: new THREE.Vector4(...((c._BaseColor ?? [1, 1, 1, 1]) as [number, number, number, number])) },
      uBaseIntensity: { value: f._BaseColor_intensity ?? 1 },
      uSuppress: { value: shader.includes("Both_Flower") ? (f._BaseColorSuppress ?? 1) : 1 },
      uVertexColor: { value: vec3Of(c._VertexColor, 1) },
      uVcMode: { value: cutOut ? 2 : lmUnlit ? 1 : 0 },
      uDlmColor: { value: dlmColor },
      uRepeat: { value: new THREE.Vector4(...(repeat as [number, number, number, number])) },
      uAColor: { value: CHANNELS.map((ch) => vec3Of(c[`_A_Lightmap_${ch}`], 0)) },
      uAIntensity: { value: CHANNELS.map((ch) => f[`_A_Lightmap_${ch}_Intensity`] ?? 1) },
      uAlphaTest: { value: src.alphaTest }, // the export's alphaCutoff (export_live_stage.py picks the shader's threshold)
      uBlend: { value: src.transparent ? 1 : 0 },
    },
    transparent: src.transparent,
    side: src.side,
    depthWrite: src.depthWrite,
  });
  m.userData = { ...src.userData, lightbake: true };
  return m;
}

/** Is this exported venue material the With×MEETS rooms' Ip0013/BG/unlit_lightmap_uv2_cull? */
export function isRoomBg(src: THREE.Material): boolean {
  return (src.userData.unityShader ?? "") === ROOM_BG_SHADER;
}
export const ROOM_BG_SHADER = "Ip0013/BG/unlit_lightmap_uv2_cull";

/**
 * The With×MEETS rooms' background shader, from its Metal program. Every room material enables
 * _IGNOREDIRECTIONALLIGHT_ON, whose forward fragment is
 *   c = base(uv0 × _BaseMap_ST) × _TintBaseColor × clamp(_LightMap(uv1) × _TintLightMapColor + 1 - _LightMapBlend)
 * then an RGB → HSV → RGB round trip that only multiplies V by _EmissiveIntensity (= c × it),
 * discarding where base.a < _AlphaClipThreshold. The lightmap is the material's own texture on the
 * mesh's second UV set, not Unity's baked lightmaps (the room scenes have none). Gamma space, like
 * the lightbake material.
 */
const ROOM_FRAG = /* glsl */ `
uniform sampler2D uBase;
uniform sampler2D uLightMap;
uniform vec4 uBaseST;
uniform vec3 uTintBase;
uniform vec3 uTintLightMap;
uniform float uLightMapBlend;
uniform float uEmissive;
uniform float uAlphaClip;
varying vec2 vUv0;
varying vec2 vUv1;
void main() {
  // _BaseMap_ST applies in Unity's v-up UVs; the export flips v (v' = 1 - v)
  vec2 uv = vec2(vUv0.x, 1.0 - vUv0.y) * uBaseST.xy + uBaseST.zw;
  vec4 base = texture2D(uBase, vec2(uv.x, 1.0 - uv.y));
  if (base.a - uAlphaClip < 0.0) discard;
  vec3 lm = clamp(texture2D(uLightMap, vUv1).rgb * uTintLightMap + (1.0 - uLightMapBlend), 0.0, 1.0);
  gl_FragColor = vec4(base.rgb * uTintBase * lm * uEmissive, base.a);
}`;

/**
 * A room background material. u: the Unity material (texture slots as glTF texture indices); st:
 * _BaseMap's scale and offset (export_costume.py keeps them per slot, export_live_stage.py doesn't:
 * every room scene material has (1, 1, 0, 0)). Unity's _Cull (default 0 = Off) picks the side.
 */
export async function createRoomBgMaterial(
  name: string,
  u: UnityMaterial,
  texture: (index: number) => Promise<THREE.Texture>,
  st: [number, number, number, number] = [1, 1, 0, 0],
): Promise<THREE.ShaderMaterial> {
  const raw = async (slot: string) => {
    const i = u.textures[slot];
    if (i === undefined) return WHITE; // the shader's default for both maps
    const t = (await texture(i)).clone(); // the loader caches textures; another material may use it differently
    t.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    t.needsUpdate = true;
    return t;
  };
  const f = u.floats, c = u.colors;
  const m = new THREE.ShaderMaterial({
    name,
    vertexShader: VERT,
    fragmentShader: ROOM_FRAG,
    uniforms: {
      uBase: { value: await raw("_BaseMap") },
      uLightMap: { value: await raw("_LightMap") },
      uBaseST: { value: new THREE.Vector4(...st) },
      uTintBase: { value: vec3Of(c._TintBaseColor, 1) },
      uTintLightMap: { value: vec3Of(c._TintLightMapColor, 1) },
      uLightMapBlend: { value: f._LightMapBlend ?? 0 },
      uEmissive: { value: f._EmissiveIntensity ?? 1 },
      uAlphaClip: { value: f._AlphaClipThreshold ?? 0 },
    },
    // Cull Off / Front / Back; the exports keep Unity's winding facing front
    side: (f._Cull ?? 0) === 0 ? THREE.DoubleSide : (f._Cull === 1 ? THREE.BackSide : THREE.FrontSide),
  });
  // not `lightbake`: the timeline tracks and DMX decals bind lightbake uniforms (rooms have neither)
  m.userData = { roomBg: true };
  return m;
}

/**
 * A per-renderer copy of a lightbake material. ShaderMaterial.clone() would also clone every
 * uniform texture; the copies share them and only get their own colours and numbers.
 */
export function copyLightbakeMaterial(m: THREE.ShaderMaterial): THREE.ShaderMaterial {
  const uniforms: Record<string, THREE.IUniform> = {};
  for (const [k, u] of Object.entries(m.uniforms)) {
    const v = u.value;
    uniforms[k] = {
      value: Array.isArray(v) ? v.map((x) => (typeof x === "number" ? x : x.clone())) : v === null || v.isTexture || typeof v !== "object" ? v : v.clone(),
    };
  }
  const c = new THREE.ShaderMaterial({
    name: m.name, vertexShader: m.vertexShader, fragmentShader: m.fragmentShader, uniforms,
    defines: { ...m.defines }, transparent: m.transparent, side: m.side, depthWrite: m.depthWrite,
  });
  c.userData = m.userData;
  return c;
}

/** One material property a track can set, with how to read the material's own value and write one. */
interface Slot {
  reset(): void;
  color(v: number[]): void;
  float(v: number): void;
  texture(t: THREE.Texture | null): void;
}

/** Bind a Unity property name on a converted venue material (lightbake shader or basic material). */
function bindProperty(m: THREE.Material, prop: string): Slot | null {
  if ((m as THREE.ShaderMaterial).isShaderMaterial && m.userData.lightbake) {
    const un = (m as THREE.ShaderMaterial).uniforms;
    const ch = /^_A_Lightmap_([RGBA])(_Intensity)?$/.exec(prop);
    if (prop === "_BaseColor") {
      const d = (un.uBaseColor.value as THREE.Vector4).clone();
      return { reset: () => un.uBaseColor.value.copy(d), color: (v) => un.uBaseColor.value.set(v[0], v[1], v[2], v[3]), float: () => {}, texture: () => {} };
    }
    if (prop === "_BaseColor_intensity") {
      const d = un.uBaseIntensity.value as number;
      return { reset: () => (un.uBaseIntensity.value = d), color: () => {}, float: (v) => (un.uBaseIntensity.value = v), texture: () => {} };
    }
    if (prop === "_VertexColor" || prop === "_DefaultLightMap_Color") {
      const u = prop === "_VertexColor" ? un.uVertexColor : un.uDlmColor;
      const d = (u.value as THREE.Vector3).clone();
      // RS_LightMap_Unlit* convert _DefaultLightMap_Color to sRGB in the shader (createLightbakeMaterial)
      const conv = prop === "_DefaultLightMap_Color" && un.uVcMode.value !== 0 ? linearToSrgb : (x: number) => x;
      return { reset: () => u.value.copy(d), color: (v) => u.value.set(conv(v[0]), conv(v[1]), conv(v[2])), float: () => {}, texture: () => {} };
    }
    if (ch) {
      const i = CHANNELS.indexOf(ch[1] as (typeof CHANNELS)[number]);
      if (ch[2]) {
        const arr = un.uAIntensity.value as number[];
        const d = arr[i];
        return { reset: () => (arr[i] = d), color: () => {}, float: (v) => (arr[i] = v), texture: () => {} };
      }
      const arr = un.uAColor.value as THREE.Vector3[];
      const d = arr[i].clone();
      return { reset: () => arr[i].copy(d), color: (v) => arr[i].set(v[0], v[1], v[2]), float: () => {}, texture: () => {} };
    }
    if (prop === "_A_Lightmap") {
      const d = un.uALm.value as THREE.Texture;
      return { reset: () => (un.uALm.value = d), color: () => {}, float: () => {}, texture: (t) => (un.uALm.value = t ?? d) };
    }
    return null;
  }
  const b = m as THREE.MeshBasicMaterial;
  if (b.isMeshBasicMaterial && prop === "_BaseColor") {
    const d = b.color.clone();
    const dOpacity = b.opacity;
    return {
      reset: () => {
        b.color.copy(d);
        b.opacity = dOpacity;
      },
      color: (v) => {
        b.color.setRGB(v[0], v[1], v[2], THREE.SRGBColorSpace);
        if (b.transparent) b.opacity = v[3];
      },
      float: () => {},
      texture: () => {},
    };
  }
  return null;
}

interface BoundTrack {
  track: RendererTrack;
  /** maxEnd[i] = latest end among clips 0..i (non-decreasing), to find the first clip covering t. */
  maxEnd: number[];
  colors: Slot[][]; // per property, every target material's slot
  floats: Slot[][];
  textures: Slot[][];
}

/** Ease-in-out from 1 to 0 over [0, 1] (Unity AnimationCurve.EaseInOut with flat tangents). */
const mixOut = (t: number) => 1 - t * t * (3 - 2 * t);

/** An avatar track's mixed values at the current time (null = not set by the active clip). */
export interface AvatarValues {
  colors: (number[] | null)[];
  floats: (number | null)[];
  vectors: (number[] | null)[];
}

/**
 * Applies the active segment's renderer tracks to the venue's materials, and hands its avatar
 * tracks' values (the members' CharacterLighting) to `applyAvatar`, in track order.
 */
export class StageLighting {
  private bound = new Map<string, BoundTrack[]>();
  private avatarTracks = new Map<string, { track: RendererTrack; maxEnd: number[] }[]>();
  private textures = new Map<string, THREE.Texture>();
  private current: string | null = null;
  private segments: Segment[];

  /**
   * @param materialsAt materials of the renderer at a scene path (one per submesh), or [] if the
   *   venue export doesn't have it (timeline-owned effects, inactive objects).
   * @param applyAvatar receives each active avatar track's values; the caller resets what it wrote
   *   before every update (a blank track leaves the members' own values).
   */
  constructor(
    private data: RenderersJson,
    segments: { start: number; timeline: string }[],
    private materialsAt: (path: string) => THREE.Material[],
    textureBase: string,
    private applyAvatar?: (track: RendererTrack, values: AvatarValues) => void,
    onLoad?: () => void, // each texture finishing, so a paused viewer redraws with it
  ) {
    this.segments = resolveSegments(segments, (tl) => tl in data.timelines, data.fallback);
    const loader = new THREE.TextureLoader();
    for (const [name, file] of Object.entries(data.textures)) {
      const t = loader.load(`${textureBase}/${file}`, () => onLoad?.());
      t.flipY = false; // the venue GLB's UVs follow glTF (v flipped at export)
      t.colorSpace = THREE.NoColorSpace;
      this.textures.set(name, t);
    }
  }

  /** Every material some timeline's renderer track drives (venueBatch.ts leaves them unbatched). */
  drivenMaterials(): Set<THREE.Material> {
    const out = new Set<THREE.Material>();
    for (const { tracks } of Object.values(this.data.timelines)) {
      for (const track of tracks) {
        if (track.kind !== "renderer" || !track.targets) continue;
        for (const p of track.targets) {
          const m = this.materialsAt(p)[track.materialIndex];
          if (m) out.add(m);
        }
      }
    }
    return out;
  }

  private bind(timeline: string): BoundTrack[] {
    let b = this.bound.get(timeline);
    if (b) return b;
    b = [];
    for (const track of this.data.timelines[timeline]?.tracks ?? []) {
      if (track.kind !== "renderer" || !track.targets) continue;
      const mats = track.targets.map((p) => this.materialsAt(p)[track.materialIndex]).filter((m): m is THREE.Material => !!m);
      if (!mats.length) continue;
      const slots = (names: string[]) => names.map((p) => mats.map((m) => bindProperty(m, p)).filter((s): s is Slot => !!s));
      b.push({ track, maxEnd: maxEnds(track), colors: slots(track.colors), floats: slots(track.floats), textures: slots(track.textures) });
    }
    this.bound.set(timeline, b);
    return b;
  }

  /** The lighting at video time t: the active segment's timeline and the time into it (segments.ts). */
  private source(t: number): { timeline: string; local: number; venueOnly: boolean } | null {
    let seg: Segment | null = null;
    for (const s of this.segments) if (s.start <= t) seg = s;
    return seg ? { timeline: seg.timeline, local: t - seg.start, venueOnly: !!seg.fallback } : null;
  }

  /** Set the materials for video time t. */
  update(t: number) {
    const src = this.source(t);
    const tl = src?.timeline ?? null;
    if (tl !== this.current) {
      if (this.current) for (const b of this.bind(this.current)) this.reset(b);
      this.current = tl;
    }
    if (!tl || !src) return;
    const local = src.local;
    const tracks = this.bind(tl);
    for (const b of tracks) this.reset(b);
    for (const b of tracks) this.apply(b, local);
    // a fallback's member lighting (who is spotlit in that talk) says nothing about this segment
    if (this.applyAvatar && !src.venueOnly) for (const a of this.avatars(tl)) this.applyAvatarTrack(a.track, a.maxEnd, local);
  }

  private avatars(timeline: string) {
    let out = this.avatarTracks.get(timeline);
    if (!out) {
      out = (this.data.timelines[timeline]?.tracks ?? []).filter((t) => t.kind === "avatar").map((track) => ({ track, maxEnd: maxEnds(track) }));
      this.avatarTracks.set(timeline, out);
    }
    return out;
  }

  private reset(b: BoundTrack) {
    for (const group of [b.colors, b.floats, b.textures]) for (const slots of group) for (const s of slots) s.reset();
  }

  private apply(b: BoundTrack, t: number) {
    const act = activeClips(b.track.clips, b.maxEnd, t);
    if (!act) return; // blank: the material keeps its own value
    const { a, c, w } = act;
    b.colors.forEach((slots, i) => {
      const v = mixVector(a[2][i], c?.[2][i], w);
      if (v) for (const s of slots) s.color(v);
    });
    b.floats.forEach((slots, i) => {
      const v = mixFloat(a[3][i], c?.[3][i], w);
      if (v !== null) for (const s of slots) s.float(v);
    });
    b.textures.forEach((slots, i) => {
      const name = a[4][i];
      const tex = name ? (this.textures.get(name) ?? null) : null;
      for (const s of slots) s.texture(tex);
    });
  }

  private applyAvatarTrack(track: RendererTrack, maxEnd: number[], t: number) {
    const act = activeClips(track.clips, maxEnd, t);
    if (!act) return;
    const { a, c, w } = act;
    this.applyAvatar!(track, {
      colors: track.colors.map((_, i) => mixVector(a[2][i], c?.[2][i], w)),
      floats: track.floats.map((_, i) => mixFloat(a[3][i], c?.[3][i], w)),
      // RendererMixerBehaviour blends the textureSt vectors like the colours
      vectors: (track.vectors ?? []).map((_, i) => mixVector(a[5]?.[i], c?.[5]?.[i], w)),
    });
  }
}

type Clip = RendererTrack["clips"][number];

/** maxEnd[i] = latest end among clips 0..i. */
function maxEnds(track: RendererTrack): number[] {
  const out: number[] = [];
  for (const c of track.clips) out.push(Math.max(c[1], out[out.length - 1] ?? -Infinity));
  return out;
}

/**
 * The game's choice of clips at t: the first two (in start order) that contain t, and the weight
 * of the first. Clips are sorted by start: they lie before `end` (first start > t) and from
 * `first` (first maxEnd >= t) on. null = no clip (the track is blank).
 */
function activeClips(clips: Clip[], maxEnd: number[], t: number): { a: Clip; c: Clip | null; w: number } | null {
  const search = (pred: (i: number) => boolean) => {
    let lo = 0, hi = clips.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pred(mid)) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const end = search((i) => clips[i][0] > t);
  let a: Clip | null = null, c: Clip | null = null;
  for (let i = search((i) => maxEnd[i] >= t); i < end; i++) {
    if (clips[i][1] < t) continue;
    if (!a) a = clips[i];
    else {
      c = clips[i];
      break;
    }
  }
  if (!a) return null;
  let w = 1;
  if (c) {
    const span = a[1] - c[0];
    w = span > 0 ? mixOut(Math.min(1, Math.max(0, (t - c[0]) / span))) : 0;
    if (w > 0.99) c = null;
    else if (w < 0.01) {
      a = c;
      c = null;
      w = 1;
    }
  }
  return { a, c, w };
}

function mixVector(va: number[] | undefined, vb: number[] | undefined, w: number): number[] | null {
  if (!va) return null;
  return vb ? va.map((x, k) => x * w + vb[k] * (1 - w)) : va;
}

function mixFloat(va: number | undefined, vb: number | undefined, w: number): number | null {
  if (va === undefined) return null;
  return vb !== undefined ? va * w + vb * (1 - w) : va;
}
