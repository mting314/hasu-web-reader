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
 * × (ambient + main light + additional lights) + the reflection probe × specular. The scene's only
 * light is ChLight (the floor's light pools are the DMX fixtures' BeamDecal meshes drawn over it,
 * dmxRender.ts), and URP lights a renderer with it only where its culling mask has the renderer's
 * layer (unity_LightData.z): the concert halls' mask is layer 21 (the members), so there these
 * surfaces show only their probe reflection, while most outdoor stages' (36, the beach) light every
 * layer. From the Metal program (RS_LightBake_Ref forward pass, variant _MAIN_LIGHT_SHADOWS; ChLight
 * casts no shadows): env(reflect, mip = pr(1.7 - 0.7pr)·6) × intensity × 1/(r² + 1) ×
 * lerp(F0, grazing, (1 - N·V)⁴) + (albedo × 0.96(1 - m) + F0 × spec) × N·L × light, F0 = lerp(0.04,
 * albedo, m), grazing = saturate(smoothness + 1 - 0.96(1 - m)), pr = 1 - smoothness, r = max(pr²,
 * 1/128), spec = clamp(r² / (d² × max(L·H², 0.1) × (4r + 2)) - 6.1e-5, 0, 1000), d = N·H²(r² - 1) +
 * 1.00001. Left out: the ambient term (vertex SH × diffuse; the scenes save ambient intensity 0 but
 * keep a non-zero ambient probe, and which one the player uses isn't in the data) and _NormalMap.
 * The project renders in gamma space, so textures are sampled raw and the result is written as is.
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

/**
 * A timeline AnimationTrack on a reflection probe's m_IntensityMultiplier (export_live_lighting.py "probes").
 * Clips: [start, end, value (or samples every 1/30 s from start), mixIn, mixOut, holdFrom, holdTo], seconds.
 */
export interface ProbeTrack {
  path: string;
  clips: [number, number, number | number[], number, number, number, number][];
}

export interface RenderersJson {
  format: string;
  textures: Record<string, string>;
  timelines: Record<string, { tracks: RendererTrack[]; probes?: ProbeTrack[]; standIn?: string }>;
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

/**
 * A reflection probe's cube along a world-space direction. uEnvFlip: -1 for the export's faces (Unity's
 * axes: x flips), 1 for a cube the viewer renders itself (a realtime probe, three's axes).
 */
const PROBE_GLSL = /* glsl */ `
uniform float uEnvFlip;
vec3 sampleProbe(samplerCube env, vec3 dir, float lod) {
  return textureLod(env, vec3(uEnvFlip * dir.x, dir.y, dir.z), lod).rgb;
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
uniform vec3 uLightDir;
uniform vec3 uLightColor;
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
  vec3 lit = vec3(0.0);
  if (dot(uLightColor, uLightColor) > 0.0) { // the main light, where its culling mask has this renderer
    vec3 h = normalize(uLightDir + v);
    float nh = clamp(dot(n, h), 0.0, 1.0);
    float lh = clamp(dot(uLightDir, h), 0.0, 1.0);
    float d = nh * nh * (r * r - 1.0) + 1.00001;
    float spec = clamp(r * r / (d * d * max(lh * lh, 0.1) * (4.0 * r + 2.0)) - 6.103515625e-5, 0.0, 1000.0);
    lit = (core * oneMinusReflectivity + f0 * spec) * clamp(dot(n, uLightDir), 0.0, 1.0) * uLightColor;
  }
  core = env * (1.0 / (r * r + 1.0)) * mix(f0, vec3(grazing), fresnel) + lit;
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

/** The lightbake shaders: the RS_LightBake_* family, RS_LightMap_Unlit(CutOut) and RS_FlowerSeal. */
const LIGHTBAKE_SHADER = /(^|\/)(RS_LightBake_|RS_LightMap_Unlit|RS_FlowerSeal)/;

/**
 * Is this exported venue material one of the lightbake shaders? By name: a few leave _Default_LightMap
 * (or _A_Lightmap) unassigned, and every one of these shaders defaults both to white.
 */
export function isLightbake(src: THREE.Material): boolean {
  const u = src.userData.unity as UnityMaterial | undefined;
  return !!u?.floats && LIGHTBAKE_SHADER.test(src.userData.unityShader ?? "");
}

/** The scene's main light (export_live_stage.py scenes[0].extras.mainLight): ChLight. */
export interface MainLight {
  color: number[];
  intensity: number;
  /** Towards the light, glTF space (the page's world). */
  direction: number[];
  cullingMask: number;
}

/** Does the main light reach a renderer on this layer (URP's unity_LightData.z)? */
export const lightReaches = (light: MainLight | undefined, layer: number): boolean =>
  !!light && ((light.cullingMask >>> layer) & 1) === 1;

/** A reflection probe (export_live_stage.py scenes[0].extras.reflectionProbes), or the skybox reflection. */
export interface ReflectionProbe {
  name: string;
  intensity: number;
  /** The exported cubemap, or a realtime probe's current render (RealtimeProbe swaps it); null: black. */
  cube: THREE.Texture | null;
  /** -1: the export's faces (Unity's axes); 1: rendered by the viewer (three's axes). */
  flip: number;
  /** The probe's box (glTF space): centre and size. None for the skybox reflection. */
  position?: number[];
  boxSize?: number[];
  importance?: number;
  /** The materials sampling it, so a realtime probe can hand them each new render. */
  users: Set<THREE.ShaderMaterial>;
}

/**
 * The probe Unity gives a renderer with these world bounds: of the probes whose boxes its bounds touch,
 * the most important, then the one with the most overlap (ties by order). URP's forward programs
 * sample one cube (unity_SpecCube0; no _REFLECTION_PROBE_BLENDING variant). Where no probe touches,
 * the scene's skybox reflection (skyboxReflection); exports from before it (2026-12-10) have none, and
 * there the nearest probe stands in.
 */
export function probeFor(probes: ReflectionProbe[], bounds: THREE.Box3, sky?: ReflectionProbe): ReflectionProbe | undefined {
  const box = (r: ReflectionProbe) =>
    new THREE.Box3().setFromCenterAndSize(new THREE.Vector3().fromArray(r.position ?? [0, 0, 0]), new THREE.Vector3().fromArray(r.boxSize ?? [0, 0, 0]));
  let best: ReflectionProbe | undefined, bestVolume = 0;
  for (const r of probes) {
    const overlap = box(r).intersect(bounds);
    if (overlap.isEmpty()) continue;
    const s = overlap.getSize(new THREE.Vector3());
    const volume = s.x * s.y * s.z;
    const imp = r.importance ?? 1, bestImp = best?.importance ?? 1;
    if (!best || imp > bestImp || (imp === bestImp && volume > bestVolume)) [best, bestVolume] = [r, volume];
  }
  if (best) return best;
  if (sky) return sky;
  const centre = bounds.getCenter(new THREE.Vector3());
  return probes.reduce<ReflectionProbe | undefined>((a, r) =>
    !a || box(r).distanceToPoint(centre) < box(a).distanceToPoint(centre) ? r : a, undefined);
}

/**
 * Does this exported venue material reflect a probe? The URP Lit variants: RS_LightBake_Ref (and
 * _NmlUV1), RS_FlowerSeal, RS_Glass, RS_Ocean. Only they are converted per probe.
 */
export function readsProbe(src: THREE.Material): boolean {
  const shader: string = src.userData.unityShader ?? "";
  return /RS_LightBake_Ref|RS_FlowerSeal/.test(shader) ? isLightbake(src) : isGlass(src) || isOcean(src);
}

/** Point a material's probe uniforms (uEnv, uEnvIntensity, uEnvFlip) at a probe, and register it. */
export function bindProbe(m: THREE.ShaderMaterial, probe: ReflectionProbe | undefined) {
  if (!m.uniforms.uEnv) return;
  m.uniforms.uEnv.value = probe?.cube ?? null;
  m.uniforms.uEnvIntensity.value = probe?.intensity ?? 0;
  m.uniforms.uEnvFlip = { value: probe?.flip ?? -1 };
  probe?.users.add(m);
}

/** Capture settings of a realtime reflection probe (export_live_stage.py). */
export interface RealtimeProbeJson {
  resolution: number;
  near: number;
  far: number;
  clearFlags: number;
  background: number[];
  cullingMask: number;
  hdr: boolean;
  refreshMode: number;
  renderDynamicObjects: boolean;
  origin: number[];
}

/**
 * A realtime reflection probe (Unity ReflectionProbe m_Mode 1; stages 01 and 18: 16 px, every frame):
 * the engine renders the scene into a cube from the probe's transform each frame, and its users sample
 * that. Here a CubeCamera does the same into one of two targets in turn, so no material samples the
 * cube being drawn (Unity's users likewise see the previous render). What it sees: the venue only. With
 * m_RenderDynamicObjects off the engine draws objects flagged Reflection Probe Static, a flag player
 * builds strip, so which venue renderers have it isn't in the data: every venue renderer is drawn
 * (environment art; the members, spawned at run time, can't be static). Clear flags 2 (SolidColor, the
 * only one used) clear to m_BackGroundColor.
 */
export class RealtimeProbe {
  readonly probe: ReflectionProbe;
  private targets: THREE.WebGLCubeRenderTarget[];
  private camera: THREE.CubeCamera;
  private front = 0;
  private background: THREE.Color;

  constructor(name: string, json: RealtimeProbeJson, intensity: number, position: number[] | undefined, boxSize: number[] | undefined,
    importance: number | undefined, halfFloat: boolean) {
    this.targets = [0, 1].map(() => {
      const t = new THREE.WebGLCubeRenderTarget(json.resolution, {
        type: halfFloat && json.hdr ? THREE.HalfFloatType : THREE.UnsignedByteType,
        generateMipmaps: true,
        minFilter: THREE.LinearMipmapLinearFilter,
        colorSpace: THREE.SRGBColorSpace,
      });
      // as bloom.ts's target: built-in materials write the canvas's sRGB-encoded (gamma) values into it
      (t as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      return t;
    });
    this.camera = new THREE.CubeCamera(json.near, json.far, this.targets[0]);
    this.camera.position.fromArray(json.origin);
    this.camera.updateMatrixWorld(true);
    this.background = new THREE.Color().setRGB(json.background[0], json.background[1], json.background[2], THREE.SRGBColorSpace);
    this.probe = { name, intensity, cube: this.targets[0].texture, flip: 1, position, boxSize, importance, users: new Set() };
  }

  /** Render the venue into the back target and hand it to the users. `venue` alone is drawn. */
  capture(renderer: THREE.WebGLRenderer, scene: THREE.Scene, venue: THREE.Object3D) {
    const back = this.targets[this.front ^ 1];
    const hidden: THREE.Object3D[] = [];
    for (const c of scene.children) if (c !== venue && c.visible) (c.visible = false, hidden.push(c));
    const background = scene.background;
    scene.background = this.background;
    this.camera.renderTarget = back;
    this.camera.update(renderer, scene);
    scene.background = background;
    for (const c of hidden) c.visible = true;
    this.front ^= 1;
    this.probe.cube = back.texture;
    for (const m of this.probe.users) m.uniforms.uEnv.value = back.texture;
  }

  dispose() {
    for (const t of this.targets) t.dispose();
  }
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
      uEnv: { value: null },
      uEnvIntensity: { value: 0 },
      uReflection: { value: m.uniforms.uReflection.value },
      uAlpha: { value: m.uniforms.uAlpha.value },
    },
  });
  c.userData = m.userData;
  bindProbe(c, probe);
  return c;
}

export const OCEAN_SHADER = "Shader Graphs/RS_Ocean";
/** Is this exported venue material RS_Ocean (the beach's sea, 3d_stage_36)? */
export function isOcean(src: THREE.Material): boolean {
  return (src.userData.unityShader ?? "") === OCEAN_SHADER && !!(src.userData.unity as UnityMaterial | undefined)?.floats;
}

const OCEAN_VERT = /* glsl */ `
attribute vec2 uv1;
#ifdef HAS_TANGENT
attribute vec4 tangent;
#endif
varying vec2 vUv0;
varying vec2 vUv1;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec4 vWorldTangent;
void main() {
  vUv0 = uv;
  vUv1 = uv1;
#ifdef HAS_TANGENT
  vec4 t = tangent;
#else
  // a mesh without tangents (Kaigan_Sea) gets Unity's default TANGENT, (1, 0, 0, 1) in object space
  // (measured with a probe shader on Metal in Unity 2022.3.62f2, the game's version; see CLAUDE.md); in the export's axes x and w flip, like export_live_costume.py's
  vec4 t = vec4(-1.0, 0.0, 0.0, -1.0);
#endif
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  mat3 m = mat3(modelMatrix);
  vWorldNormal = normalize(m * normal);
  // unity_WorldTransformParams.w: -1 under an odd negative scale
  float worldSign = determinant(m) < 0.0 ? -1.0 : 1.0;
  vWorldTangent = vec4(normalize(m * t.xyz), (t.w > 0.0 ? 1.0 : -1.0) * worldSign);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

/**
 * RS_Ocean, from its forward program (variant _MAIN_LIGHT_SHADOWS _RECEIVE_SHADOWS_OFF _SPECULAR_SETUP,
 * the material's keywords): URP Lit, specular setup.
 *   env = _EnvironmentTexture(uv1); ripple = Voronoi(uv0 × _RippleColorRepeat, angle offset (uv0.x ×
 *   _RippleTiling.x + time) × _RippleScale.x) ^ _RipplePower
 *   albedo = (ripple × sRGB(_RippleColor) + env.r) × _NearColor × lerp(_FarColor, 1, env.g)
 *   normal = n.x T + n.y B, n = (_Nornal + _Sub_Normal).xy ^ _NormalScale (the maps scroll with time;
 *   the graph drops tangent-space z, so the normal lies in the tangent plane)
 *   specular = sRGB(_SpecularColor), smoothness _smootheness, emission env.b × sRGB(_BrightColor)
 * plus URP's specular GI from the reflection probe and the main light (ChLight; the sea is on a layer its
 * mask has on the beach). Left out like the lightbake floor's: the ambient SH × diffuse term.
 */
const OCEAN_FRAG = /* glsl */ `
uniform sampler2D uEnvTex;
uniform sampler2D uNormal;
uniform sampler2D uSubNormal;
uniform float uTime;
uniform vec3 uNearColor;
uniform vec3 uFarColor;
uniform vec3 uRippleColor;
uniform vec3 uBrightColor;
uniform vec3 uSpecColor;
uniform vec2 uScale;
uniform vec2 uNormalScale;
uniform float uNormalSpeed;
uniform float uSubNormalSpeed;
uniform float uSmoothness;
uniform float uRipplePower;
uniform float uRippleRepeat;
uniform float uRippleScale;
uniform float uRippleTiling;
uniform samplerCube uEnv;
uniform float uEnvIntensity;
uniform vec3 uLightDir;
uniform vec3 uLightColor;
varying vec2 vUv0;
varying vec2 vUv1;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec4 vWorldTangent;
${PROBE_GLSL}
// a texture at a Unity (v-up) UV: the export flips v and the images with it
vec4 sampleUnity(sampler2D t, vec2 uv) { return texture2D(t, vec2(uv.x, 1.0 - uv.y)); }
// Unity's LinearToSRGB, as the graph inlines it
vec3 toSrgb(vec3 c) {
  vec3 hi = 1.055 * pow(abs(c), vec3(1.0 / 2.4)) - 0.055;
  return mix(hi, c * 12.92321, vec3(lessThanEqual(c, vec3(0.0031308))));
}
void main() {
  vec2 uv0 = vec2(vUv0.x, 1.0 - vUv0.y); // Unity's
  vec2 uv1 = vec2(vUv1.x, 1.0 - vUv1.y);
  vec3 env = sampleUnity(uEnvTex, uv1).rgb;
  // Shader Graph's Voronoi (Unity_Voronoi_RandomVector): the distance to the nearest moving cell point
  float angle = (uv0.x * uRippleTiling + uTime) * uRippleScale;
  vec2 cell = uv0 * uRippleRepeat;
  vec2 g = floor(cell), f = fract(cell);
  float dist = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 lattice = vec2(float(x), float(y));
      vec2 q = g + lattice;
      vec2 r = fract(sin(vec2(dot(q, vec2(15.27, 99.41)), dot(q, vec2(47.63, 89.98)))));
      vec2 o = vec2(sin(r.y * angle), cos(r.x * angle)) * 0.5 + 0.5;
      dist = min(dist, length(lattice + o - f));
    }
  }
  float ripple = exp2(log2(dist) * uRipplePower);
  vec3 albedo = (ripple * toSrgb(uRippleColor) + env.r) * uNearColor * (env.g * (1.0 - uFarColor) + uFarColor);
  vec2 n1 = sampleUnity(uNormal, uv0 * uScale + uTime * uNormalSpeed).xy;
  vec2 n2 = sampleUnity(uSubNormal, uv0 * uScale + (1.0 - uTime * uSubNormalSpeed)).xy;
  vec2 nt = exp2(log2(n1 + n2) * uNormalScale);
  vec3 t = normalize(vWorldTangent.xyz);
  vec3 b = cross(normalize(vWorldNormal), t) * vWorldTangent.w;
  vec3 n = nt.x * t + nt.y * b;
  n = n * inversesqrt(max(dot(n, n), 1.17549435e-38));
  vec3 spec = toSrgb(uSpecColor);
  float smoothness = clamp(uSmoothness, 0.0, 1.0);
  float reflectivity = max(max(spec.r, spec.g), spec.b);
  vec3 diffuse = albedo * (1.0 - reflectivity);
  float pr = 1.0 - smoothness;
  float r = max(pr * pr, 0.0078125);
  float grazing = clamp(smoothness + reflectivity, 0.0, 1.0);
  vec3 v = normalize(cameraPosition - vWorldPos);
  float fresnel = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 4.0);
  vec3 envRefl = sampleProbe(uEnv, reflect(-v, n), pr * (1.7 - 0.7 * pr) * 6.0) * uEnvIntensity;
  vec3 color = envRefl * (1.0 / (r * r + 1.0)) * mix(spec, vec3(grazing), fresnel);
  if (dot(uLightColor, uLightColor) > 0.0) {
    vec3 h = normalize(uLightDir + v);
    float nh = clamp(dot(n, h), 0.0, 1.0);
    float lh = clamp(dot(uLightDir, h), 0.0, 1.0);
    float d = nh * nh * (r * r - 1.0) + 1.00001;
    float specTerm = clamp(r * r / (d * d * max(lh * lh, 0.1) * (4.0 * r + 2.0)) - 6.103515625e-5, 0.0, 1000.0);
    color += (spec * specTerm + diffuse) * clamp(dot(n, uLightDir), 0.0, 1.0) * uLightColor;
  }
  gl_FragColor = vec4(color + env.b * toSrgb(uBrightColor), 1.0);
}`;

/**
 * An RS_Ocean material. time: the venue clock (a shared uniform the stage advances); light: ChLight where
 * its mask has the renderer's layer. The probe and tangent attribute are per renderer (copyOceanMaterial).
 */
export async function createOceanMaterial(
  src: THREE.Material,
  texture: (index: number) => Promise<THREE.Texture>,
  time: THREE.IUniform<number>,
  light?: MainLight,
): Promise<THREE.ShaderMaterial> {
  const u = src.userData.unity as UnityMaterial;
  const textures = u.textures ?? {};
  const raw = async (slot: string) => {
    const i = textures[slot];
    if (i === undefined) return WHITE; // the shader's default for all three
    const t = (await texture(i)).clone();
    t.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.needsUpdate = true;
    return t;
  };
  const f = u.floats, c = u.colors ?? {};
  const v2 = (v: number[] | undefined, d: number) => new THREE.Vector2(v?.[0] ?? d, v?.[1] ?? d);
  const m = new THREE.ShaderMaterial({
    name: src.name,
    vertexShader: OCEAN_VERT,
    fragmentShader: OCEAN_FRAG,
    uniforms: {
      uEnvTex: { value: await raw("_EnvironmentTexture") },
      uNormal: { value: await raw("_Nornal") },
      uSubNormal: { value: await raw("_Sub_Normal") },
      uTime: time,
      uNearColor: { value: vec3Of(c._NearColor, 0) },
      uFarColor: { value: vec3Of(c._FarColor, 1) },
      uRippleColor: { value: vec3Of(c._RippleColor, 1) },
      uBrightColor: { value: vec3Of(c._BrightColor, 0) },
      uSpecColor: { value: vec3Of(c._SpecularColor, 0.2) },
      uScale: { value: v2(c._scale, 9) },
      uNormalScale: { value: v2(c._NormalScale, 1) },
      uNormalSpeed: { value: f._Normal_Speed ?? 1 },
      uSubNormalSpeed: { value: f._Sub_Normal_Speed ?? 1 },
      uSmoothness: { value: f._smootheness ?? 0.73 },
      uRipplePower: { value: f._RipplePower ?? 8 },
      uRippleRepeat: { value: f._RippleColorRepeat ?? 2048 },
      uRippleScale: { value: c._RippleScale?.[0] ?? 2 },
      uRippleTiling: { value: c._RippleTiling?.[0] ?? -2030 },
      uEnv: { value: null },
      uEnvIntensity: { value: 0 },
      uLightDir: { value: new THREE.Vector3(...((light?.direction ?? [0, 1, 0]) as [number, number, number])).normalize() },
      uLightColor: {
        value: light ? new THREE.Vector3(light.color[0], light.color[1], light.color[2]).multiplyScalar(light.intensity) : new THREE.Vector3(),
      },
    },
    side: src.side,
  });
  m.userData = { ...src.userData, ocean: true };
  return m;
}

/** One renderer's sea: its reflection probe and whether its mesh has tangents (else Unity's default). */
export function copyOceanMaterial(m: THREE.ShaderMaterial, probe: ReflectionProbe | undefined, hasTangent: boolean): THREE.ShaderMaterial {
  const uniforms: Record<string, THREE.IUniform> = { ...m.uniforms }; // shares textures, colours and the clock
  uniforms.uEnv = { value: null };
  uniforms.uEnvIntensity = { value: 0 };
  const c = new THREE.ShaderMaterial({
    name: m.name, vertexShader: m.vertexShader, fragmentShader: m.fragmentShader, uniforms,
    defines: hasTangent ? { HAS_TANGENT: "" } : {}, side: m.side,
  });
  c.userData = m.userData;
  bindProbe(c, probe);
  return c;
}

export const GLOW_SHADER = "Effect/RS_Glow";
export const VERTEX_WIND_ALPHA_SHADER = "Shader Graphs/RS_VertexWind_Alpha";
/** Is this exported venue material RS_Glow (the moons) or RS_VertexWind_Alpha (the beach's sea reflection)? */
export function isGlow(src: THREE.Material): boolean {
  return (src.userData.unityShader ?? "") === GLOW_SHADER && hasSlots(src, ["_MainTexture", "_EmitionMap"]);
}
export function isVertexWindAlpha(src: THREE.Material): boolean {
  return (src.userData.unityShader ?? "") === VERTEX_WIND_ALPHA_SHADER && hasSlots(src, ["_MainTexture"]);
}
/**
 * Does the export carry these texture slots wherever the material assigns them? Exports before
 * 2026-12-10 left _MainTexture and _EmitionMap out (textureNames still lists them), and the white
 * default would draw those moons as white squares: they stay hidden until re-exported.
 */
function hasSlots(src: THREE.Material, slots: string[]): boolean {
  const u = src.userData.unity as (UnityMaterial & { textureNames?: Record<string, string> }) | undefined;
  if (!u?.floats) return false;
  return slots.every((s) => !u.textureNames?.[s] || u.textures?.[s] !== undefined);
}

/**
 * The vertex program of both unlit Shader Graphs below. RS_VertexWind_Alpha sways each vertex along
 * Unity's world x by Shader Graph's gradient noise (Unity_GradientNoise without its + 0.5) of
 * (world xy + time × _Wind_Movement) × _Wind_Density, × _Wind_Strength × uv2.y; RS_Glow (uWind 0) doesn't.
 * The export's world is Unity's with x negated, and its UVs have v flipped.
 */
const UNLIT_GRAPH_VERT = /* glsl */ `
attribute vec2 uv2;
uniform float uWind;
uniform float uTime;
uniform vec2 uWindMovement;
uniform float uWindDensity;
uniform float uWindStrength;
varying vec2 vUv0;
// HLSL fmod(x, 289) as the program computes it
float fmod289(float x) { float s = x >= 0.0 ? 289.0 : -289.0; return fract(x / s) * s; }
vec2 gradientDir(vec2 p) {
  p = vec2(fmod289(p.x), fmod289(p.y));
  float x = fmod289((34.0 * p.x + 1.0) * p.x) + p.y;
  x = fmod289((34.0 * x + 1.0) * x);
  x = fract(x / 41.0) * 2.0 - 1.0;
  return normalize(vec2(x - floor(x + 0.5), abs(x) - 0.5));
}
float gradientNoise(vec2 p) {
  vec2 ip = floor(p), fp = fract(p);
  float d00 = dot(gradientDir(ip), fp);
  float d01 = dot(gradientDir(ip + vec2(0.0, 1.0)), fp - vec2(0.0, 1.0));
  float d10 = dot(gradientDir(ip + vec2(1.0, 0.0)), fp - vec2(1.0, 0.0));
  float d11 = dot(gradientDir(ip + vec2(1.0, 1.0)), fp - vec2(1.0, 1.0));
  fp = fp * fp * fp * (fp * (fp * 6.0 - 15.0) + 10.0);
  return mix(mix(d00, d01, fp.y), mix(d10, d11, fp.y), fp.x);
}
void main() {
  vUv0 = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  if (uWind > 0.5) {
    vec2 unityXy = vec2(-wp.x, wp.y);
    float sway = gradientNoise((unityXy + uTime * uWindMovement) * uWindDensity) * uWindStrength * (1.0 - uv2.y);
    wp.x -= sway; // + along Unity's x
  }
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

/**
 * Both programs' colour: _MainTexture × _BaseColor (+ RS_Glow's sRGB(_EmitColor) × _EmitionMap ×
 * _EmissionPower), alpha = the texture's. Their alpha-to-mask branch is off: URP sets
 * _AlphaToMaskAvailable only in the opaque pass (DrawObjectsPass, URP 14), and both materials sit in the
 * transparent queue (3000 and 2952), blended SrcAlpha OneMinusSrcAlpha with ZWrite off.
 */
const UNLIT_GRAPH_FRAG = /* glsl */ `
uniform sampler2D uMain;
uniform sampler2D uEmit;
uniform vec3 uBaseColor;
uniform vec3 uEmitColor;
uniform float uEmitPower;
varying vec2 vUv0;
vec3 toSrgb(vec3 c) {
  vec3 hi = 1.055 * pow(abs(c), vec3(1.0 / 2.4)) - 0.055;
  return mix(hi, c * 12.92321, vec3(lessThanEqual(c, vec3(0.0031308))));
}
void main() {
  vec4 base = texture2D(uMain, vUv0);
  vec3 emit = toSrgb(uEmitColor) * texture2D(uEmit, vUv0).rgb * uEmitPower;
  gl_FragColor = vec4(base.rgb * uBaseColor + emit, base.a);
}`;

/** An RS_Glow or RS_VertexWind_Alpha material (time: the venue clock, for the sway). */
export async function createUnlitGraphMaterial(
  src: THREE.Material,
  texture: (index: number) => Promise<THREE.Texture>,
  time: THREE.IUniform<number>,
): Promise<THREE.ShaderMaterial> {
  const u = src.userData.unity as UnityMaterial;
  const textures = u.textures ?? {};
  const raw = async (slot: string, fallback: THREE.Texture) => {
    const i = textures[slot];
    if (i === undefined) return fallback;
    const t = (await texture(i)).clone();
    t.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    t.needsUpdate = true;
    return t;
  };
  const f = u.floats, c = u.colors ?? {};
  const wind = isVertexWindAlpha(src);
  const m = new THREE.ShaderMaterial({
    name: src.name,
    vertexShader: UNLIT_GRAPH_VERT,
    fragmentShader: UNLIT_GRAPH_FRAG,
    uniforms: {
      uMain: { value: await raw("_MainTexture", WHITE) }, // both default to white
      uEmit: { value: wind ? BLACK : await raw("_EmitionMap", WHITE) },
      uBaseColor: { value: vec3Of(c._BaseColor, 1) },
      uEmitColor: { value: vec3Of(c._EmitColor, 0) },
      uEmitPower: { value: wind ? 0 : (f._EmissionPower ?? 0) },
      uWind: { value: wind ? 1 : 0 },
      uTime: time,
      uWindMovement: { value: new THREE.Vector2(c._Wind_Movement?.[0] ?? 0, c._Wind_Movement?.[1] ?? 0) },
      uWindDensity: { value: f._Wind_Density ?? 1 },
      uWindStrength: { value: f._Wind_Strength ?? 0 },
    },
    transparent: true,
    depthWrite: false,
    side: src.side,
  });
  m.userData = { ...src.userData, unlitGraph: true };
  return m;
}

export const SKY_DOME_SHADER = "Shader Graphs/RS_SkyDomeRepeat_MultiTex";
/** Is this exported venue material RS_SkyDomeRepeat_MultiTex (the beach's and stage 38's sky)? */
export function isSkyDome(src: THREE.Material): boolean {
  return (src.userData.unityShader ?? "") === SKY_DOME_SHADER && !!(src.userData.unity as UnityMaterial | undefined)?.floats;
}

/**
 * RS_SkyDomeRepeat_MultiTex, from its forward program: unlit, min(_Base_color(uv0 × _RepeatTex1.xy +
 * _RepeatTex1.zw) × _BaseColor, _SubTex(uv1 × _RepeatTex2.xy + _RepeatTex2.zw) × _SubBaseColor), opaque.
 * Both textures default to white.
 */
const SKY_FRAG = /* glsl */ `
uniform sampler2D uBase;
uniform sampler2D uSub;
uniform vec3 uBaseColor;
uniform vec3 uSubColor;
uniform vec4 uRepeat1;
uniform vec4 uRepeat2;
varying vec2 vUv0;
varying vec2 vUv1;
// a Unity v-up UV transform on the export's flipped v (v' = 1 - v)
vec2 unityUv(vec2 uv, vec4 st) {
  vec2 t = vec2(uv.x, 1.0 - uv.y) * st.xy + st.zw;
  return vec2(t.x, 1.0 - t.y);
}
void main() {
  vec3 a = texture2D(uBase, unityUv(vUv0, uRepeat1)).rgb * uBaseColor;
  vec3 b = texture2D(uSub, unityUv(vUv1, uRepeat2)).rgb * uSubColor;
  gl_FragColor = vec4(min(a, b), 1.0);
}`;

export async function createSkyDomeMaterial(
  src: THREE.Material,
  texture: (index: number) => Promise<THREE.Texture>,
): Promise<THREE.ShaderMaterial> {
  const u = src.userData.unity as UnityMaterial;
  const textures = u.textures ?? {};
  const raw = async (slot: string) => {
    const i = textures[slot];
    if (i === undefined) return WHITE;
    const t = (await texture(i)).clone();
    t.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    t.needsUpdate = true;
    return t;
  };
  const c = u.colors ?? {};
  const st = (v: number[] | undefined) => new THREE.Vector4(...((v ?? [1, 1, 0, 0]) as [number, number, number, number]));
  const m = new THREE.ShaderMaterial({
    name: src.name,
    vertexShader: VERT,
    fragmentShader: SKY_FRAG,
    uniforms: {
      uBase: { value: await raw("_Base_color") },
      uSub: { value: await raw("_SubTex") },
      uBaseColor: { value: vec3Of(c._BaseColor, 1) },
      uSubColor: { value: vec3Of(c._SubBaseColor, 1) },
      uRepeat1: { value: st(c._RepeatTex1) },
      uRepeat2: { value: st(c._RepeatTex2) },
    },
    side: src.side, // from _Cull (export_live_stage.py)
  });
  m.userData = { ...src.userData, skyDome: true };
  return m;
}

/**
 * probe: the reflection URP gives this renderer (probeFor); light: the main light where it reaches it
 * (lightReaches), else undefined. Only the URP Lit variants (RS_LightBake_Ref, RS_FlowerSeal) read them.
 */
export async function createLightbakeMaterial(
  src: THREE.MeshStandardMaterial,
  texture: (index: number) => Promise<THREE.Texture>,
  probe: ReflectionProbe | undefined,
  light?: MainLight,
): Promise<THREE.ShaderMaterial> {
  const u = src.userData.unity as UnityMaterial;
  const textures = u.textures ?? {}; // pygltflib drops an empty dict
  const shader: string = src.userData.unityShader ?? "";
  const raw = async (slot: string, fallback: THREE.Texture) => {
    const i = textures[slot];
    if (i === undefined) return fallback;
    const t = (await texture(i)).clone(); // the loader caches textures; another material may use it differently
    t.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    t.needsUpdate = true;
    return t;
  };
  const baseSlot = ["_Base_color", "_BaseMap", "_MainTex", "_Base"].find((s) => textures[s] !== undefined);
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
  // RS_LightMap_Unlit(CutOut) and RS_LightBake_Add_Both_Simple have no light layers (no _A_Lightmap
  // property; their materials can keep stale layer colours from another shader). Every other one
  // defaults an unassigned _A_Lightmap to white (the hall's stage floor and flower seal have none).
  const layers = !lmUnlit && !shader.includes("Both_Simple");
  const lightColor = light && pbr
    ? new THREE.Vector3(light.color[0], light.color[1], light.color[2]).multiplyScalar(light.intensity)
    : new THREE.Vector3();
  const m = new THREE.ShaderMaterial({
    name: src.name,
    vertexShader: VERT,
    fragmentShader: FRAG,
    defines: pbr && probe ? { PBR: "" } : {},
    uniforms: {
      uEnv: { value: probe?.cube ?? null },
      uEnvIntensity: { value: probe?.intensity ?? 0 },
      uEnvFlip: { value: probe?.flip ?? -1 },
      uMetalMap: { value: await raw(seal ? "_Mask" : "_MetallicMap", WHITE) },
      uMetalUv2: { value: seal ? 0 : 1 },
      uMetallic: { value: f._Metallic ?? 0 },
      uSmoothness: { value: (seal ? f._Smoothness : f._Glossiness) ?? 0.5 },
      uBase: { value: baseSlot ? await raw(baseSlot, WHITE) : WHITE },
      uDlm: { value: await raw("_Default_LightMap", WHITE) },
      uALm: { value: layers ? await raw("_A_Lightmap", WHITE) : BLACK },
      uLightDir: { value: new THREE.Vector3(...((light?.direction ?? [0, 1, 0]) as [number, number, number])).normalize() },
      uLightColor: { value: lightColor },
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

/** The venue's reflection probes, by name, for the timelines' probe tracks. */
export interface ProbeTarget {
  /** The probe's own intensity (the scene's m_IntensityMultiplier), or undefined if the venue lacks it. */
  own(name: string): number | undefined;
  /** Set its intensity; null = back to its own. */
  set(name: string, intensity: number | null): void;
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
  /** Probes a probe track has set (reset to their own intensity when the segment changes). */
  private probesSet = new Set<string>();
  /** Set after construction (LiveStage): where probe tracks write. */
  probeTarget: ProbeTarget | null = null;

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
      for (const name of this.probesSet) this.probeTarget?.set(name, null);
      this.probesSet.clear();
      this.current = tl;
    }
    if (!tl || !src) return;
    const local = src.local;
    const tracks = this.bind(tl);
    for (const b of tracks) this.reset(b);
    for (const b of tracks) this.apply(b, local);
    this.applyProbes(tl, local);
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

  /** The probe tracks at segment time t (venue tracks: fallback segments get them too). Bound by name, like the
   *  game's tracks on scene objects: a probe the venue lacks (a stand-in's) is left alone. */
  private applyProbes(timeline: string, t: number) {
    const target = this.probeTarget;
    if (!target) return;
    // per probe: a track in force wins over one that isn't (two sub-timelines can each have a track on it)
    const values = new Map<string, number | null>();
    for (const track of this.data.timelines[timeline]?.probes ?? []) {
      const name = track.path.slice(track.path.lastIndexOf("/") + 1);
      const own = target.own(name);
      if (own === undefined) continue;
      const v = probeIntensity(track, t, own);
      if (v !== null || !values.has(name)) values.set(name, v);
    }
    for (const [name, v] of values) {
      target.set(name, v);
      if (v === null) this.probesSet.delete(name);
      else this.probesSet.add(name);
    }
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

/**
 * A probe track's intensity at segment time t, as Timeline 1.7.7 (Unity 2022.3's) plays an AnimationTrack:
 * each clip weighs mixIn × mixOut inside itself (RuntimeClip.EvaluateAt, TimelineClip.EvaluateMixIn/Out with
 * the default EaseInOut curves), EvaluateMixIn(start) / EvaluateMixOut(end) while it holds before / after
 * itself (0 with a mix span, else 1); AnimationOutputWeightProcessor normalizes the weights
 * (WeightUtility.NormalizeMixer) and plays the output at their clamped total, so what's left goes to the
 * probe's own value. null = no clip in force.
 */
export function probeIntensity(track: ProbeTrack, t: number, own: number): number | null {
  let wSum = 0, vSum = 0;
  for (const [s, e, value, inSpan, outSpan, holdFrom, holdTo] of track.clips) {
    if (t < holdFrom || t >= holdTo) continue; // IntervalTree: start <= t < end
    let w: number, local: number;
    if (t < s) [w, local] = [inSpan > 0 ? 0 : 1, 0];
    else if (t >= e) [w, local] = [outSpan > 0 ? 0 : 1, e - s];
    else {
      w = 1;
      if (inSpan > 0) w *= easeIn(Math.min(1, (t - s) / inSpan));
      if (outSpan > 0) w *= mixOut(Math.min(1, Math.max(0, (t - (e - outSpan)) / outSpan)));
      local = t - s;
    }
    if (w <= 0) continue;
    const v = typeof value === "number" ? value : sampleAt(value, local * PROBE_RATE);
    wSum += w;
    vSum += w * v;
  }
  if (wSum <= 1e-5) return null;
  // NormalizeMixer leaves a total above 1 as it is; in these lives that's only abutting clips a few
  // microseconds apart (float noise in the clip times), where the weighted mean is the sensible value
  const out = Math.min(1, wSum);
  return (vSum / wSum) * out + own * (1 - out);
}

const PROBE_RATE = 30; // export_live_lighting.py PROBE_RATE
const easeIn = (k: number) => k * k * (3 - 2 * k);

/** Linear sample of a curve sampled every frame at fractional frame f (clamped to its ends). */
function sampleAt(samples: number[], f: number): number {
  if (f <= 0) return samples[0];
  const i = Math.floor(f);
  if (i >= samples.length - 1) return samples[samples.length - 1];
  return samples[i] + (samples[i + 1] - samples[i]) * (f - i);
}
