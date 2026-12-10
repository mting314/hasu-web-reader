/**
 * Draws the moving lights the DMX engine (dmx.ts) plays, on the venue GLB's own nodes (matched by
 * their Transform path ids, node extras.pid):
 *
 * - Pan/tilt: FixturePropertySetter.InternalSetPan/Tilt (0x4FC18B8 / 0x4FC19DC) set
 *   localRotation = AngleAxis(angle, localRotation × axis). Every pan/tilt node's rest rotation is about
 *   its own axis, so that is AngleAxis(angle, axis).
 * - Beam cone (Inspix/InGame/Light/BeamCylinder): InternalSetBeamScale (0x4FC1EF8) scales the beam
 *   transform to (D × shaperX, range, D × shaperY), D = 2 tan(zoom / 2) range + sourceDiameter, and
 *   sets _SourceDiameter = sourceDiameter / D, _Zoom; colour and dimmer go to _BaseColor (rgb, a = dim)
 *   through Color32 (clamped and quantized). The shader is the game's compiled program, ported below.
 * - Floor pool (Inspix/InGame/Light/BeamDecal): a projector volume. InternalSetGoboScale (0x4FC2120)
 *   sizes it from goboRangeMin..Max along the beam; the shader reconstructs each pixel's scene
 *   position from the depth buffer (_LowResolutionDepthTex) and draws the gobo texture where it lies
 *   inside the volume, blended DstColor/One or One/One (_SrcBlend, which effects switch). The venue
 *   has no other light: its only Light is ChLight (members, layer 21), so these decals are the pools.
 *   The game draws them with the "IgnoreAvatarDecal" LowResolutionRenderFeature (APK resources.assets,
 *   passTag BeamDecal, BeforeRenderingTransparents, half resolution, blended back bilinearly where the
 *   stencil is 0), so they never land on the members; renderers on layer 25 (IgnoreBeamDecal: chairs,
 *   seat floor, stage edge, speakers) don't get them either. Here the same result comes from the draw
 *   order: venue receivers, then the pools (depth from the receivers only), then members and the
 *   layer-25 renderers over them. The pools are drawn at full resolution (no blocky upsampling),
 *   depth-tested GreaterEqual against the receivers (an exact cull of the volume's empty footprint),
 *   and the receivers' depth is redrawn only when a view's camera or size changes (they never move).
 *   Most receivers end up in venue batches (venueBatch.ts), so the depth pass is a few multi-draws.
 * - Densyoku string lights (Shader Graphs/RS_DensyokuLight_2508, ...SphereLight_2603): the setter's
 *   _BaseColor on their mesh.
 * Renderers are enabled while dim > minimumDim (strobe applied first, CalculateStrobeFade 0x4FC4B6C).
 */
import * as THREE from "three";
import type { DmxEngine, DmxFixtureJson, DmxMaterialJson, Fixture } from "./dmx";

/** Unity BlendMode -> three blend factor */
const BLEND: Record<number, THREE.BlendingSrcFactor> = {
  0: THREE.ZeroFactor, 1: THREE.OneFactor, 2: THREE.DstColorFactor, 3: THREE.SrcColorFactor,
  4: THREE.OneMinusDstColorFactor, 5: THREE.SrcAlphaFactor, 6: THREE.OneMinusSrcColorFactor,
  7: THREE.DstAlphaFactor, 8: THREE.OneMinusDstAlphaFactor, 9: THREE.SrcAlphaSaturateFactor,
  10: THREE.OneMinusSrcAlphaFactor,
};
/** Unity CullMode (0 off, 1 front, 2 back) -> the side three draws */
const SIDE = [THREE.DoubleSide, THREE.BackSide, THREE.FrontSide];
/** The layer DMX meshes draw on, left out of the decals' depth pass. */
export const DMX_LAYER = 3;
/** Layers of the pools' receivers in their depth pass, by how it draws them: front-, double- or
 *  back-sided with a shared depth-only material, or alpha-tested with their own (cutout kept). */
const RECEIVER_LAYERS = { front: 4, double: 5, back: 6, alpha: 7 } as const;

/** Color32 round trip (FixturePropertySetter.SetColor, 0x4FC500C) */
const c32 = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255) / 255;

// Shared header: work in Unity space (the GLB is mirrored in x), as the game's programs do.
const UNITY_SPACE = /* glsl */ `
const mat4 S = mat4(-1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0);
`;

const BEAM_VERT = /* glsl */ `
${UNITY_SPACE}
uniform vec4 _BaseMap_ST;
uniform float _BaseScroll;
uniform float _SourceDiameter;
uniform float _FresnelPower;
varying vec4 vT0;
varying vec4 vT1;
void main() {
  // BeamCylinder vertex program (Metal source in the shader bundle), unity_ObjectToWorld = S M S
  mat4 O2W = S * modelMatrix * S;
  mat4 W2O = inverse(O2W);
  vec4 P = vec4(-position.x, position.y, position.z, 1.0);
  vec3 Nn = vec3(-normal.x, normal.y, normal.z);
  vec3 cam = vec3(-cameraPosition.x, cameraPosition.y, cameraPosition.z);
  float x0 = min(P.y, 0.0);
  x0 = min(-x0, 1.0);
  vec3 x7 = P.yyy * O2W[1].xyz;
  float sn = sin(_BaseScroll);
  float cs = cos(_BaseScroll);
  vec3 r3 = vec3(-sn, cs, sn);
  vec4 x1 = vec4(dot(r3.yx, P.xz), P.y, dot(r3.zy, P.xz), 1.0);
  vec3 x2 = vec3(dot(r3.yx, Nn.xz), Nn.y, dot(r3.zy, Nn.xz));
  x7 = O2W[0].xyz * x1.x + x7;
  x7 = O2W[2].xyz * x1.z + x7;
  x7 = x7 + O2W[3].xyz;
  vec4 x4 = vec4(O2W[0].zxy * _SourceDiameter, 0.0);
  vec4 x5 = vec4(O2W[2].xyz * _SourceDiameter, 0.0);
  vec4 x3 = vec4(x4.y, O2W[1].x, x5.x, O2W[3].x);
  vec3 src;
  src.x = dot(x3, x1);
  vec4 x6 = vec4(x4.z, O2W[1].y, x5.y, O2W[3].y);
  src.y = dot(x6, x1);
  vec3 x6b = x4.yzx * x1.xxx - O2W[1].xyz;
  vec3 x5b = x5.xyz * x1.zzz + x6b;     // u_xlat5.xyw
  vec4 x4b = vec4(x4.x, O2W[1].z, x5.z, O2W[3].z);
  src.z = dot(x4b, x1);
  x7 = x7 - src;
  vec3 wpos = x0 * x7 + src;
  gl_Position = projectionMatrix * viewMatrix * (S * vec4(wpos, 1.0));
  vT0.xy = uv * _BaseMap_ST.xy + _BaseMap_ST.zw;
  vT0.z = 1.0;
  float x21 = clamp(-P.y, 0.0, 1.0);
  vT0.w = 1.0 - x21;
  x21 = min(x21 + x21, 1.0);
  vec3 o = x5b.y * W2O[1].xyz;
  o = W2O[0].xyz * x5b.x + o;
  o = W2O[2].xyz * x5b.z + o;
  vec3 x1v = -vec3(x1.x, 0.0, x1.z) + o;
  x1v = normalize(x1v);
  float d = dot(x2, x1v);
  x1v = normalize(x1v * d + x2);
  vec3 nw = vec3(dot(x1v, W2O[0].xyz), dot(x1v, W2O[1].xyz), dot(x1v, W2O[2].xyz));
  nw = nw * inversesqrt(max(dot(nw, nw), 1.17549435e-38));
  nw = normalize(nw);
  vec3 v = normalize(cam - wpos);
  float f = 1.0 - abs(dot(v, nw));
  f = exp2(log2(f) * _FresnelPower);
  vT1.xyz = wpos;
  vT1.w = x21 * (1.0 - f) + f;
}`;

const BEAM_FRAG = /* glsl */ `
uniform sampler2D _BaseMap;
uniform sampler2D _AddMap;
uniform vec4 _AddMap_ST;
uniform vec4 _AddMapScroll;
uniform vec4 _BaseColor;
uniform float _BaseMapFactor;
uniform float _Zoom;
uniform float _ExponentialAttenuation;
uniform float _RangeAttenPower;
uniform float _ZoomAttenPower;
uniform float _RootBoostRange;
uniform float _RootBoostAttenPower;
uniform float _RootBoostPower;
uniform float uTime;
uniform float global_BeamIntensity;
varying vec4 vT0;
varying vec4 vT1;
void main() {
  // BeamCylinder fragment program
  float x0 = clamp(1.0 - _RootBoostRange, 0.0, 1.0);
  float x4 = 1.0 - x0;
  x0 = -x0 + vT0.w;
  x4 = 1.0 / x4;
  x0 = clamp(x4 * x0, 0.0, 1.0);
  x4 = x0 * -2.0 + 3.0;
  x0 = x0 * x0 * x4;
  x0 = exp2(log2(x0) * _RootBoostAttenPower) * _RootBoostPower;
  x4 = (1.0 - vT1.w) * vT0.z;
  x0 = x4 * x0;
  vec2 x8 = _AddMapScroll.xy * uTime + vT1.xy;
  x8 = x8 * _AddMap_ST.xy + _AddMap_ST.zw;
  vec4 t1 = texture2D(_AddMap, vec2(x8.x, 1.0 - x8.y)) + texture2D(_BaseMap, vT0.xy);
  float f = max(global_BeamIntensity * _BaseMapFactor + _BaseMapFactor, 0.0);
  vec3 c2 = f * t1.xyz;
  vec4 bc = max(_BaseColor, vec4(0.01));
  vec3 col = c2 * bc.xyz + vec3(x0);
  float a2 = t1.w * bc.w;
  x4 = x4 * a2;
  vec2 x2 = -vT0.ww + vec2(1.0, 0.99989998);
  float x6 = ceil(x2.y);
  x6 = x6 * -2.0 + 3.0;
  float x10 = clamp(vT0.w * 10.0, 0.0, 1.0);
  float x2y = x6 * x10;
  x10 = _Zoom * 0.03 + 1.0;
  float x14 = log2(x10);
  float x2x = x2.x * x10 + 0.1;
  x10 = exp2(x14 * _ZoomAttenPower);
  float x2z = 1.0 / x10;
  x2x = x2x * x2y;
  x2y = x2z * x2y;
  x2x = x2y / x2x;
  x10 = exp2(log2(vT0.w) * _RangeAttenPower);
  x6 = x2y * x10 - x2x;
  x2x = _ExponentialAttenuation * x6 + x2x;
  x4 = x4 * x2x;
  gl_FragColor = vec4(clamp(vec3(x4) * col, 0.0, 1.0), clamp(x4, 0.0, 1.0));
}`;

const DECAL_VERT = /* glsl */ `
varying vec3 vViewPos;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewPos = mv.xyz;
  gl_Position = projectionMatrix * mv;
}`;

const DECAL_FRAG = /* glsl */ `
${UNITY_SPACE}
#include <packing>
uniform sampler2D uDepth;
uniform vec4 uViewport;   // x, y, width, height in drawing-buffer pixels
uniform vec2 uNearFar;
uniform mat4 uInvView;
uniform mat4 uWorldToObject;
uniform sampler2D _MainTex;
uniform vec4 _MainTex_ST;
uniform float _BaseMapFactor;
uniform float _BaseScroll;
uniform float _SourceDiameter;
uniform float _GoboMin;
uniform float _GoboMax;
uniform float _LightRange;
uniform float _NearAtten;
uniform vec4 _Color;
uniform vec2 _AlphaRemap;
uniform float _MulAlphaToRGB;
uniform float _AlphaCoefficient;
uniform float _SrcBlend;
uniform float _DstBlend;
uniform float global_GoboIntensity;
varying vec3 vViewPos;
void main() {
  // BeamDecal fragment program (the _IS_ANDROID variant: Fixture.UpdateDefaultOnlyValues, 0x4FAF3CC,
  // enables that keyword in this client). The scene position comes from the depth buffer as the game
  // reconstructs it from _LowResolutionDepthTex, then goes to Unity object space.
  vec2 suv = (gl_FragCoord.xy - uViewport.xy) / uViewport.zw;
  float depth = texture2D(uDepth, suv).x;
  float viewZ = perspectiveDepthToViewZ(depth, uNearFar.x, uNearFar.y);
  vec3 sceneView = vViewPos * (viewZ / vViewPos.z);
  vec3 o3 = (uWorldToObject * (uInvView * vec4(sceneView, 1.0))).xyz;
  vec3 ou = vec3(-o3.x, o3.y, o3.z);
  float sn = sin(_BaseScroll), cs = cos(_BaseScroll);
  vec3 p = vec3(cs * ou.x - sn * ou.z, ou.y, sn * ou.x + cs * ou.z);
  float w = (1.0 - _SourceDiameter) * -p.y + _SourceDiameter;
  vec2 uv = p.xz / w + 0.5;
  uv = uv * _MainTex_ST.xy + _MainTex_ST.zw;
  vec4 tex = texture2D(_MainTex, vec2(uv.x, 1.0 - uv.y));
  vec3 inside = -abs(p + vec3(0.0, 0.5, 0.0)) + vec3(w * 0.5, 0.5, w * 0.5);
  if (inside.x < 0.0 || inside.y < 0.0 || inside.z < 0.0) discard;
  float dist = -p.y * (_GoboMax - _GoboMin) + _GoboMin;
  float lr2 = _LightRange * _LightRange;
  float near = _LightRange * _NearAtten;
  float atten = clamp((-dist * dist + lr2) / (-near * near + lr2), 0.0, 1.0);
  float a = clamp(tex.w * _AlphaRemap.x + _AlphaRemap.y, 0.0, 1.0) * _Color.w * _AlphaCoefficient;
  float k = (a - 1.0) * _MulAlphaToRGB + 1.0;
  vec3 c = k * tex.xyz;
  // black texels: the game's normalize(0) is NaN, which its clamp turns into 0
  if (dot(c, c) <= 0.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, a); return; }
  vec3 s = 1.0 - c * inversesqrt(dot(c, c));
  vec3 inv = 1.0 - _Color.xyz;
  vec3 q = -s * inv + 1.0;
  vec3 lo = (-s * inv + 0.5) * 2.0 + _Color.xyz;
  vec3 hi = q * 2.0 + _Color.xyz - 1.0;
  vec3 ov = vec3(q.x > 0.5 ? hi.x : lo.x, q.y > 0.5 ? hi.y : lo.y, q.z > 0.5 ? hi.z : lo.z);
  float f = max(global_GoboIntensity * _BaseMapFactor + _BaseMapFactor, 0.0);
  vec3 rgb = clamp(atten * f * ov, 0.0, 1.0);
  float both = (_SrcBlend >= 1.0 ? 1.0 : 0.0) * (_DstBlend >= 1.0 ? 1.0 : 0.0);
  rgb *= both * -0.100000024 + 1.0;
  gl_FragColor = vec4(rgb * k, a);
}`;

const DENSYOKU_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = vec3(-w.x, w.y, w.z); // Unity world space
  vUv = uv;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const DENSYOKU_FRAG = /* glsl */ `
uniform sampler2D _Texture2D;
uniform sampler2D uNoise;
uniform float _Intensity;
uniform vec4 _BaseColor;
uniform float uTime;
varying vec2 vUv;
varying vec3 vWorld;
void main() {
  // RS_DensyokuLight_2508 fragment program (SPHERE: RS_DensyokuSphereLight_2603)
  vec3 lin = _BaseColor.xyz;
  vec3 srgb = exp2(log2(abs(lin)) * 0.416666657) * 1.05499995 - 0.0549999997;
  srgb = vec3(lin.x <= 0.0031308 ? lin.x * 12.9232101 : srgb.x, lin.y <= 0.0031308 ? lin.y * 12.9232101 : srgb.y,
              lin.z <= 0.0031308 ? lin.z * 12.9232101 : srgb.z);
  vec3 c = srgb * texture2D(_Texture2D, vUv).xyz * _Intensity;
#ifdef SPHERE
  c = c * _BaseColor.w * 0.7;
#else
  vec3 x1 = -c * _BaseColor.w + 1.0;
  c = c * _BaseColor.w;
  x1 = x1 + x1;
  vec2 nuv = vWorld.xy * 0.2 + uTime * vec2(0.01, -0.03);
  vec3 n = texture2D(uNoise, vec2(nuv.x, 1.0 - nuv.y)).xyz;
  vec3 x4 = 1.0 - n;
  vec3 x3 = c * n;
  bvec3 lo = lessThanEqual(c, vec3(0.5));
  x3 = x3 + x3;
  x1 = -x1 * x4 + 1.0;
  vec3 hiMask = vec3(lo.x ? 0.0 : 1.0, lo.y ? 0.0 : 1.0, lo.z ? 0.0 : 1.0);
  vec3 loMask = vec3(lo.x ? 1.0 : 0.0, lo.y ? 1.0 : 0.0, lo.z ? 1.0 : 0.0);
  c = x3 * loMask + x1 * hiMask;
#endif
  gl_FragColor = vec4(c, _BaseColor.w);
}`;

interface BoundFixture {
  fx: Fixture;
  pan?: { node: THREE.Object3D; axis: THREE.Vector3 };
  tilt?: { node: THREE.Object3D; axis: THREE.Vector3 };
  beamNode?: THREE.Object3D;
  goboNode?: THREE.Object3D;
  goboRest?: THREE.Vector3;
  beam?: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial };
  gobo?: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial };
  color?: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial };
}

const TMP_Q = new THREE.Quaternion();
const TMP_V = new THREE.Vector3();

/** AngleAxis in Unity space, written as the glTF-space local rotation (x, -y, -z, w). */
function setAngleAxis(node: THREE.Object3D, deg: number, axisU: THREE.Vector3) {
  TMP_Q.setFromAxisAngle(axisU, THREE.MathUtils.degToRad(deg));
  node.quaternion.set(TMP_Q.x, -TMP_Q.y, -TMP_Q.z, TMP_Q.w);
}

export class DmxRenderer {
  private bound: BoundFixture[] = [];
  private textures = new Map<string, THREE.Texture>();
  private loader = new THREE.TextureLoader();
  /** Uniforms every DMX material shares. */
  private shared = {
    uTime: { value: 0 },
    global_BeamIntensity: { value: 0 },
    global_GoboIntensity: { value: 0 },
    uDepth: { value: null as THREE.Texture | null },
    uViewport: { value: new THREE.Vector4(0, 0, 1, 1) },
    uNearFar: { value: new THREE.Vector2(0.05, 200) },
    uInvView: { value: new THREE.Matrix4() },
  };
  /** The pools' depth per view (main, back), like LiveStage's bloomViews. */
  private depthTargets: THREE.WebGLRenderTarget[] = [];
  /** Depth-only stand-ins: one per side for the plain receivers, one per alpha-tested material. */
  private depthMaterials = new Map<THREE.Material, THREE.Material>();
  private sideDepth = [THREE.FrontSide, THREE.DoubleSide, THREE.BackSide].map(
    (side) => new THREE.MeshBasicMaterial({ colorWrite: false, side }),
  );
  /** Alpha-tested receivers (their materials are swapped for depth ones during the pass). */
  private alphaReceivers: THREE.Mesh[] = [];
  /** Camera and size each view's depth was drawn with: the receivers never move, so it is redrawn
   *  only when the view changes. */
  private depthKeys: Float64Array[] = [];
  /** Unity's default for an unassigned _BaseMap/_MainTex: "white". */
  private white = (() => {
    const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
  })();
  private hasDecals = false;
  /** Opaque venue meshes the pools may land on (everything opaque in the venue but layer 25). */
  private receivers = new Set<THREE.Object3D>();
  /** Fixtures drawn (beam cones, floor pools, coloured meshes) at the last update. */
  stats = { beams: 0, pools: 0, colors: 0 };
  /** Depth passes drawn so far (they're redrawn only when a view's camera or size changes). */
  depthPasses = 0;
  /** The venue's nodes by Transform path id, and the world poses nodePose has read. */
  private byPid = new Map<number, THREE.Object3D>();
  private nodePoses = new Map<number, { pos: [number, number, number]; rot: [number, number, number, number] } | null>();

  /** `onLoad` is called as each gobo/texture finishes loading, so a paused viewer redraws with it. */
  constructor(
    private engine: DmxEngine,
    venue: THREE.Object3D,
    private textureBase: string,
    private onLoad?: () => void,
  ) {
    const byPid = this.byPid;
    venue.traverse((o) => {
      if (typeof o.userData.pid === "number") byPid.set(o.userData.pid, o);
    });
    for (const fx of engine.fixtures.values()) {
      const j = fx.j;
      const b: BoundFixture = { fx };
      const node = (pid?: number) => (pid === undefined ? undefined : byPid.get(pid));
      const mesh = (pid?: number) => {
        const o = node(pid);
        return o && (o as THREE.Mesh).isMesh ? (o as THREE.Mesh) : undefined;
      };
      for (const key of ["pan", "tilt"] as const) {
        const e = j[key];
        const n = node(e?.[0]);
        if (e && n) b[key] = { node: n, axis: new THREE.Vector3(e[1][0], e[1][1], e[1][2]).normalize() };
      }
      b.beamNode = node(j.beam);
      b.goboNode = node(j.gobo);
      if (b.goboNode) b.goboRest = b.goboNode.position.clone();
      if (j.kind === "beam") {
        const bm = mesh(j.beamRenderer);
        if (bm && j.beamMaterial) b.beam = { mesh: bm, mat: this.beamMaterial(j, j.beamMaterial) };
        const gm = mesh(j.goboRenderer);
        if (gm && j.goboMaterial) {
          b.gobo = { mesh: gm, mat: this.decalMaterial(j.goboMaterial) };
          this.hasDecals = true;
        }
      } else if (j.kind === "color") {
        const cm = mesh(j.beamRenderer);
        if (cm && j.beamMaterial) b.color = { mesh: cm, mat: this.densyokuMaterial(j.beamMaterial) };
      }
      for (const part of [b.beam, b.gobo, b.color]) {
        if (!part) continue;
        part.mesh.material = part.mat;
        part.mesh.visible = false;
        part.mesh.layers.set(DMX_LAYER);
        part.mesh.frustumCulled = false; // the shaders move vertices outside the mesh's bounds
      }
      if (b.pan || b.tilt || b.beam || b.gobo || b.color) this.bound.push(b);
    }
    // Draw order for the pools: venue receivers (renderOrder -2), pools (-1, opaque queue), then
    // members and layer-25 renderers (0), which cover the pools like the game's stencil does.
    const ignorePids = new Set(engine.data.ignoreDecal?.pids ?? []);
    const ignorePaths = new Set(engine.data.ignoreDecal?.paths ?? []);
    const ignored = new Set<THREE.Object3D>();
    venue.traverse((o) => {
      if (ignorePids.has(o.userData.pid) || ignorePaths.has(o.userData.renderer)) {
        ignored.add(o);
        for (const c of o.children) if (c.userData.pid === undefined) ignored.add(c); // primitives of a multi-material mesh
      }
    });
    venue.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || ignored.has(o) || o.layers.isEnabled(DMX_LAYER)) return;
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      if (mats.some((x) => x.transparent || !x.visible)) return;
      m.renderOrder = -2;
      this.receivers.add(o);
      if (mats.some((x) => this.alphaTested(x))) {
        o.layers.enable(RECEIVER_LAYERS.alpha);
        this.alphaReceivers.push(m);
      } else {
        const side = mats[0].side;
        o.layers.enable(side === THREE.DoubleSide ? RECEIVER_LAYERS.double : side === THREE.BackSide ? RECEIVER_LAYERS.back : RECEIVER_LAYERS.front);
      }
    });
    for (const b of this.bound) {
      if (!b.gobo) continue;
      const mat = b.gobo.mat;
      mat.transparent = false; // opaque queue: drawn after the receivers, before the members
      b.gobo.mesh.renderOrder = -1;
      // Only pixels whose scene surface lies in front of the volume's back faces can be inside it,
      // and the depth buffer holds just the receivers at this point: an exact early cull of the
      // volume's screen footprint (sky, far walls), which ZTest Off would shade in full.
      mat.depthTest = true;
      mat.depthFunc = THREE.GreaterEqualDepth;
    }
  }

  /**
   * A venue batch (venueBatch.ts) now draws these receivers. It carries their layers, so the plain
   * ones need nothing; alpha-tested ones swap the batch's material in the depth pass instead.
   */
  replaceReceivers(batch: THREE.Mesh, meshes: THREE.Mesh[]) {
    const gone = new Set(meshes);
    const before = this.alphaReceivers.length;
    this.alphaReceivers = this.alphaReceivers.filter((m) => !gone.has(m));
    if (this.alphaReceivers.length < before) this.alphaReceivers.push(batch);
    this.depthKeys.length = 0; // redraw the depth with the batch
  }

  /** Meshes it draws, for the camera layer setup. */
  get layer() {
    return DMX_LAYER;
  }

  private texture(name: string | null | undefined): THREE.Texture | null {
    if (!name) return null;
    let t = this.textures.get(name);
    if (!t) {
      const file = this.engine.data.textures[name];
      if (!file) return null;
      t = this.loader.load(`${this.textureBase}/${file}`, () => this.onLoad?.());
      t.flipY = false; // sampled with glTF-convention (flipped) v, like the venue GLB's textures
      t.colorSpace = THREE.NoColorSpace; // gamma-space project: sampled as stored
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      this.textures.set(name, t);
    }
    return t;
  }

  private st(m: DmxMaterialJson, slot: string): THREE.Vector4 {
    const t = m.textures[slot];
    return t ? new THREE.Vector4(t[1], t[2], t[3], t[4]) : new THREE.Vector4(1, 1, 0, 0);
  }

  private beamMaterial(j: DmxFixtureJson, m: DmxMaterialJson): THREE.ShaderMaterial {
    const f = m.floats, c = m.colors;
    return new THREE.ShaderMaterial({
      name: "dmx-beam",
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: {
        _BaseMap: { value: this.texture(m.textures._BaseMap?.[0]) },
        _BaseMap_ST: { value: this.st(m, "_BaseMap") },
        _AddMap: { value: this.texture(m.textures._AddMap?.[0]) ?? new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1) },
        _AddMap_ST: { value: this.st(m, "_AddMap") },
        _AddMapScroll: { value: new THREE.Vector4(...((c._AddMapScroll ?? [0, 0, 0, 0]) as [number, number, number, number])) },
        _BaseColor: { value: new THREE.Vector4(1, 1, 1, 0) },
        _BaseMapFactor: { value: j.beamBaseMapFactor },
        _BaseScroll: { value: 0 },
        _SourceDiameter: { value: f._SourceDiameter ?? 0.2 },
        _Zoom: { value: f._Zoom ?? 10 },
        _FresnelPower: { value: f._FresnelPower ?? 1 },
        _ExponentialAttenuation: { value: j.expAtten },
        _RangeAttenPower: { value: f._RangeAttenPower ?? 1 },
        _ZoomAttenPower: { value: f._ZoomAttenPower ?? 2 },
        _RootBoostRange: { value: f._RootBoostRange ?? 0.1 },
        _RootBoostAttenPower: { value: f._RootBoostAttenPower ?? 2 },
        _RootBoostPower: { value: f._RootBoostPower ?? 2 },
        uTime: this.shared.uTime,
        global_BeamIntensity: this.shared.global_BeamIntensity,
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: SIDE[f._CullMode ?? 0] ?? THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: BLEND[f._BlendSrc ?? 4],
      blendDst: BLEND[f._BlendDst ?? 1] as THREE.BlendingDstFactor,
      blendSrcAlpha: BLEND[f._BlendSrc ?? 4],
      blendDstAlpha: BLEND[f._BlendDst ?? 1] as THREE.BlendingDstFactor,
    });
  }

  private decalMaterial(m: DmxMaterialJson): THREE.ShaderMaterial {
    const f = m.floats, c = m.colors;
    const mat = new THREE.ShaderMaterial({
      name: "dmx-decal",
      vertexShader: DECAL_VERT,
      fragmentShader: DECAL_FRAG,
      uniforms: {
        uWorldToObject: { value: new THREE.Matrix4() },
        _MainTex: { value: this.texture(m.textures._MainTex?.[0]) },
        _MainTex_ST: { value: this.st(m, "_MainTex") },
        _BaseMapFactor: { value: f._BaseMapFactor ?? 1 },
        _BaseScroll: { value: 0 },
        _SourceDiameter: { value: f._SourceDiameter ?? 0.2 },
        _GoboMin: { value: f._GoboMin ?? 0 },
        _GoboMax: { value: f._GoboMax ?? 17 },
        _LightRange: { value: f._LightRange ?? 17 },
        _NearAtten: { value: f._NearAtten ?? 0.4 },
        _Color: { value: new THREE.Vector4(1, 1, 1, 0) },
        _AlphaRemap: { value: new THREE.Vector2(...((c._AlphaRemap ?? [1, 0]).slice(0, 2) as [number, number])) },
        _MulAlphaToRGB: { value: f._MulAlphaToRGB ?? 1 },
        _AlphaCoefficient: { value: f._AlphaCoefficient ?? 1 },
        _SrcBlend: { value: f._SrcBlend ?? 1 },
        _DstBlend: { value: f._DstBlend ?? 1 },
        global_GoboIntensity: this.shared.global_GoboIntensity,
        uDepth: this.shared.uDepth,
        uViewport: this.shared.uViewport,
        uNearFar: this.shared.uNearFar,
        uInvView: this.shared.uInvView,
      },
      transparent: true,
      depthWrite: false,
      depthTest: false, // ZTest [_ZTest] = 0 (off)
      side: SIDE[f._Cull ?? 1] ?? THREE.BackSide,
      blending: THREE.CustomBlending,
      blendSrc: BLEND[f._SrcBlend ?? 1],
      blendDst: BLEND[f._DstBlend ?? 1] as THREE.BlendingDstFactor,
      blendSrcAlpha: BLEND[f._SrcBlend ?? 1],
      blendDstAlpha: BLEND[f._DstBlend ?? 1] as THREE.BlendingDstFactor,
    });
    return mat;
  }

  private densyokuMaterial(m: DmxMaterialJson): THREE.ShaderMaterial {
    const f = m.floats;
    const sphere = (m.shader ?? "").includes("Sphere");
    const noise = Object.entries(m.textures).find(([slot]) => slot.startsWith("_Texture2DAsset"))?.[1][0];
    return new THREE.ShaderMaterial({
      name: "dmx-densyoku",
      vertexShader: DENSYOKU_VERT,
      fragmentShader: DENSYOKU_FRAG,
      defines: sphere ? { SPHERE: "" } : {},
      uniforms: {
        _Texture2D: { value: this.texture(m.textures._Texture2D?.[0]) },
        uNoise: { value: this.texture(noise) },
        _Intensity: { value: f._Intensity ?? 1 },
        _BaseColor: { value: new THREE.Vector4(1, 1, 1, 0) },
        uTime: this.shared.uTime,
      },
      transparent: true,
      depthWrite: false,
      side: sphere ? THREE.DoubleSide : THREE.FrontSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.SrcAlphaFactor,
      blendDst: THREE.OneFactor,
    });
  }

  /** Draw the floor pools (off: cones and string lights only, and no depth pass). A viewer option. */
  pools = true;

  /** Without pools, free their depth targets (tens of MB at 4K) until they're needed again. */
  private freeUnusedDepth() {
    if (this.pools || !this.depthTargets.length) return;
    for (const d of this.depthTargets) d?.dispose();
    this.depthTargets.length = 0;
    this.depthKeys.length = 0;
  }

  /** Hide every light (the viewer's "moving lights off"). */
  hide() {
    this.freeUnusedDepth();
    for (const b of this.bound) for (const part of [b.beam, b.gobo, b.color]) if (part) part.mesh.visible = false;
    this.stats = { beams: 0, pools: 0, colors: 0 };
  }

  /** A venue Transform's world position and rotation in Unity space (for the aimed lights), by path id. */
  nodePose(pid: number): { pos: [number, number, number]; rot: [number, number, number, number] } | null {
    let pose = this.nodePoses.get(pid);
    if (pose === undefined) {
      const n = this.byPid.get(pid);
      pose = null;
      if (n) {
        // the venue never moves: read once (the scene is mirrored in x from Unity's)
        const p = n.getWorldPosition(new THREE.Vector3());
        const q = n.getWorldQuaternion(new THREE.Quaternion());
        pose = { pos: [-p.x, p.y, p.z], rot: [q.x, -q.y, -q.z, q.w] };
      }
      this.nodePoses.set(pid, pose);
    }
    return pose;
  }

  /** Apply the engine's fixture state for video time t; `aim` overrides some lights' pan/tilt (DmxEngine.aim). */
  update(t: number, aim?: Map<number, [number, number]>) {
    this.freeUnusedDepth();
    this.shared.uTime.value = t;
    this.shared.global_BeamIntensity.value = this.engine.beamIntensity;
    this.shared.global_GoboIntensity.value = this.engine.goboIntensity;
    if (!this.engine.ready) {
      // still catching up with a seek (or loading): draw nothing rather than the fast-forward
      this.hide();
      return;
    }
    const stats = { beams: 0, pools: 0, colors: 0 };
    for (const b of this.bound) {
      const s = b.fx.s, j = b.fx.j;
      const aimed = aim?.get(j.id);
      const pan = aimed ? aimed[0] : s.pan, tilt = aimed ? aimed[1] : s.tilt;
      if (b.pan) setAngleAxis(b.pan.node, pan, b.pan.axis);
      if (b.tilt) {
        if (b.tilt.node === b.pan?.node) {
          // same transform: InternalSetTilt rotates about localRotation × axis, replacing the pan
          TMP_V.copy(b.tilt.axis).applyQuaternion(new THREE.Quaternion(b.tilt.node.quaternion.x, -b.tilt.node.quaternion.y, -b.tilt.node.quaternion.z, b.tilt.node.quaternion.w));
          setAngleAxis(b.tilt.node, tilt, TMP_V.normalize());
        } else setAngleAxis(b.tilt.node, tilt, b.tilt.axis);
      }
      // LateUpdate: strobe on the dimmer, then colour and renderer state
      let dim = s.dim;
      if (dim > j.minimumDim && s.strobeSwitch !== 0) {
        const fade = 1 + Math.min(Math.max(s.strobeSwitch, 0), 1) * (Math.cos(t * s.strobeSpeed * Math.PI * 12) * 0.5 + 0.5 - 1);
        dim *= fade > 0.9 ? fade : 0;
      }
      const on = j.minimumDim < dim;
      const color = [c32(s.r), c32(s.g), c32(s.b), c32(dim)] as const;
      // InternalSetBeamScale (0x4FC1EF8)
      const [sd, shx, shy, zoom, range] = s.beamScale;
      const tz = Math.tan(THREE.MathUtils.degToRad(zoom * 0.5));
      const dEnd = 2 * tz * range + sd;
      if (b.beamNode) b.beamNode.scale.set(dEnd * shx, range, dEnd * shy);
      if (b.beam) {
        const u = b.beam.mat.uniforms;
        b.beam.mesh.visible = on || !!j.alwaysShowBeam;
        if (b.beam.mesh.visible) stats.beams++;
        u._BaseColor.value.set(color[0], color[1], color[2], color[3]);
        u._SourceDiameter.value = sd / dEnd;
        u._Zoom.value = zoom;
        u._BaseMapFactor.value = s.beamBaseMapFactor;
        u._BaseScroll.value = s.rollAngle;
        u._FresnelPower.value = s.fresnel;
        u._ZoomAttenPower.value = s.zoomAtten;
        u._RangeAttenPower.value = s.rangeAtten;
        u._RootBoostPower.value = s.rootBoost[0];
        u._RootBoostRange.value = s.rootBoost[1];
        u._RootBoostAttenPower.value = s.rootBoost[2];
        u._BaseMap.value = this.texture(s.beamTex) ?? this.white;
      }
      // InternalSetGoboScale (0x4FC2120)
      if (b.goboNode || b.gobo) {
        // goboAttenuation goes to _Attenuation, which the shader declares but never reads
        const [gsd, gshx, gshy, gzoom, gz, gmin, gmax] = s.goboScale;
        const gt = Math.tan(THREE.MathUtils.degToRad(gzoom * 0.5));
        const span = gmax - gmin;
        const dMin = 2 * gt * gmin + gsd;
        const dMax = 2 * gt * span + dMin;
        const k = (1 + gz) * dMax;
        if (b.goboNode) {
          b.goboNode.scale.set(Math.max(1e-4, k * gshx), Math.max(1e-4, span), Math.max(1e-4, k * gshy));
          b.goboNode.position.set(b.goboRest!.x, -gmin, b.goboRest!.z);
        }
        if (b.gobo) {
          const u = b.gobo.mat.uniforms;
          // a Zero/One blend leaves the frame as it is: skip the draw (and its full-volume fill)
          b.gobo.mesh.visible = this.pools && on && s.goboAlpha > 0 && s.goboSrcBlend !== 0;
          if (b.gobo.mesh.visible) stats.pools++;
          u._Color.value.set(color[0], color[1], color[2], color[3]);
          u._SourceDiameter.value = dMin / dMax;
          u._GoboMin.value = gmin;
          u._GoboMax.value = gmax;
          u._BaseMapFactor.value = s.goboBaseMapFactor;
          u._BaseScroll.value = -s.rollAngle;
          u._AlphaCoefficient.value = s.goboAlpha;
          u._SrcBlend.value = s.goboSrcBlend;
          const src = BLEND[s.goboSrcBlend] as THREE.BlendingSrcFactor | undefined;
          if (src !== undefined && b.gobo.mat.blendSrc !== src) {
            b.gobo.mat.blendSrc = src;
            b.gobo.mat.blendSrcAlpha = src;
          }
          u._MainTex.value = this.texture(s.goboTex) ?? this.white;
        }
      }
      if (b.color) {
        b.color.mesh.visible = on;
        if (on) stats.colors++;
        b.color.mat.uniforms._BaseColor.value.set(color[0], color[1], color[2], color[3]);
      }
    }
    this.stats = stats;
  }

  /**
   * Before drawing a view: the decals' depth (the opaque scene without the DMX layer, at half
   * resolution like the game's _LowResolutionDepthTex) and the per-view uniforms.
   */
  beforeRender(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, viewport: THREE.Vector4, view = 0) {
    if (!this.hasDecals || !this.bound.some((b) => b.gobo?.mesh.visible)) return;
    const pr = renderer.getPixelRatio();
    const w = Math.max(1, Math.floor(viewport.z * pr)), h = Math.max(1, Math.floor(viewport.w * pr));
    let target = this.depthTargets[view];
    if (!target || target.width !== w || target.height !== h) {
      target?.dispose();
      target = new THREE.WebGLRenderTarget(w, h, { depthTexture: new THREE.DepthTexture(w, h), depthBuffer: true });
      target.depthTexture!.type = THREE.UnsignedIntType;
      this.depthTargets[view] = target;
    }
    const cam = camera as THREE.PerspectiveCamera;
    const key = this.depthKeys[view] ?? (this.depthKeys[view] = new Float64Array(34));
    const m = cam.matrixWorld.elements, pm = cam.projectionMatrix.elements;
    let same = key[32] === w && key[33] === h;
    for (let k = 0; k < 16 && same; k++) same = key[k] === m[k] && key[16 + k] === pm[k];
    if (!same) {
      key.set(m, 0);
      key.set(pm, 16);
      key[32] = w;
      key[33] = h;
      this.drawDepth(renderer, scene, cam, target);
    }
    this.shared.uDepth.value = target.depthTexture;
    this.shared.uViewport.value.set(Math.floor(viewport.x * pr), Math.floor(viewport.y * pr), w, h); // as setViewport floors it
    this.shared.uNearFar.value.set(cam.near, cam.far);
    this.shared.uInvView.value.copy(cam.matrixWorld);
    for (const b of this.bound) {
      if (b.gobo?.mesh.visible) b.gobo.mat.uniforms.uWorldToObject.value.copy(b.gobo.mesh.matrixWorld).invert();
    }
  }

  /**
   * The pools' depth: the receivers only (no members, layer-25 renderers or transparents), selected by
   * camera layer, the plain ones with a shared depth-only material per side, the alpha-tested ones with
   * a depth material that keeps their cutout.
   */
  private drawDepth(renderer: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.Camera, target: THREE.WebGLRenderTarget) {
    this.depthPasses++;
    const prevTarget = renderer.getRenderTarget();
    const prevMask = cam.layers.mask;
    const prevBackground = scene.background;
    const prevOverride = scene.overrideMaterial;
    const prevAutoClear = renderer.autoClear;
    scene.background = null;
    renderer.setRenderTarget(target);
    renderer.clear(true, true, false);
    renderer.autoClear = false;
    const layers = [RECEIVER_LAYERS.front, RECEIVER_LAYERS.double, RECEIVER_LAYERS.back];
    layers.forEach((layer, i) => {
      cam.layers.set(layer);
      scene.overrideMaterial = this.sideDepth[i];
      renderer.render(scene, cam);
    });
    if (this.alphaReceivers.length) {
      scene.overrideMaterial = null;
      const saved = this.alphaReceivers.map((r) => r.material);
      for (const r of this.alphaReceivers) {
        r.material = Array.isArray(r.material) ? r.material.map((x) => this.depthMaterial(x)) : this.depthMaterial(r.material);
      }
      cam.layers.set(RECEIVER_LAYERS.alpha);
      renderer.render(scene, cam);
      this.alphaReceivers.forEach((r, i) => (r.material = saved[i]));
    }
    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
    scene.overrideMaterial = prevOverride;
    scene.background = prevBackground;
    cam.layers.mask = prevMask;
  }

  private alphaTested(src: THREE.Material): boolean {
    const sm = src as THREE.ShaderMaterial;
    if (sm.isShaderMaterial && sm.userData.lightbake) return (sm.uniforms.uAlphaTest?.value ?? 0) > 0;
    return (src.alphaTest ?? 0) > 0;
  }

  /** A depth-only material for an alpha-tested receiver's material: it keeps the cutout. */
  private depthMaterial(src: THREE.Material): THREE.Material {
    let d = this.depthMaterials.get(src);
    if (d) return d;
    let map: THREE.Texture | null = null, alphaTest = 0;
    const sm = src as THREE.ShaderMaterial;
    if (sm.isShaderMaterial && sm.userData.lightbake) {
      // stageLighting.ts lightbake material: base texture on uv0 (× uRepeat), alpha test uAlphaTest
      alphaTest = sm.uniforms.uAlphaTest?.value ?? 0;
      if (alphaTest > 0) {
        map = (sm.uniforms.uBase?.value as THREE.Texture | null) ?? null;
        const r = sm.uniforms.uRepeat?.value as THREE.Vector4 | undefined;
        if (map && r && (r.x !== 1 || r.y !== 1 || r.z !== 0 || r.w !== 0)) {
          map = map.clone();
          map.repeat.set(r.x, r.y);
          map.offset.set(r.z, r.w);
          map.needsUpdate = true;
        }
      }
    } else {
      const b = src as THREE.MeshBasicMaterial;
      alphaTest = b.alphaTest ?? 0;
      if (alphaTest > 0) map = b.map ?? null;
    }
    d = new THREE.MeshBasicMaterial({ colorWrite: false, side: src.side, map: alphaTest > 0 ? map : null, alphaTest: map ? alphaTest : 0 });
    this.depthMaterials.set(src, d);
    return d;
  }

  dispose() {
    for (const t of this.depthTargets) t?.dispose();
    for (const m of this.depthMaterials.values()) m.dispose();
    for (const m of this.sideDepth) m.dispose();
    for (const t of this.textures.values()) t.dispose();
  }
}
