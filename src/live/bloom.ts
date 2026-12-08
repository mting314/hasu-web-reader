/**
 * The venue's bloom, ported from the game's `Inspix.PostProcessing.InspixPostFXRenderPass` and its
 * shader `Inspix/InGame/PostProcessing/Bloom` (5.1.0 client; RVAs and data in CLAUDE.md, "Live venue
 * and its lighting"). It is not URP's Bloom: no knee, no mip pyramid sum, no scatter.
 *
 * The live camera renders into an HDR target (AlphaBlendCamera's B10G11R11_UFloatPack32 render
 * textures), so additive lights and bright lightbake surfaces exceed 1 there. ApplyBloom then:
 *   1. copies the camera target (the composite reads the copy as _SourceTex);
 *   2. pass 0 from the camera target into a (int)(tempTexRes × screen) / 2 target: 4 bilinear taps
 *      at (±1, ±1) source texels, averaged, then × max(b - threshold, 0) / max(b, 1e-5) with
 *      b = max(r, g, b) (a hard threshold);
 *   3. pass 1 for each further iteration, halving the size each time (stopping before either side
 *      would go under 4): the same 4 taps, averaged;
 *   4. pass 2 from the last (smallest) target back into the camera target:
 *      _SourceTex + intensity × (4 bilinear taps at (±0.5, ±0.5) of its texels, averaged).
 * The intermediate targets are GetTemporaryRT(id, w, h, 0, Bilinear), whose format is the default
 * LDR one: 8-bit UNorm, so each stage is clamped to [0, 1]. URP's post (clamp + neutral LUT in LDR
 * grading mode) and the Hidden/AlphaBlend display composite then clamp the result to [0, 1].
 *
 * With GlobalVolumeProfile2504's values (iteration 4, threshold 1, intensity 1.5, tempTexRes 0.75)
 * only colours above 1 bloom, so a frame with nothing brighter than white is drawn unchanged.
 */
import * as THREE from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";

/** InspixBloomVolume as the venue's GlobalVolumeProfile2504 sets it (lowResolution off: the default). */
export const VENUE_BLOOM = { iteration: 4, threshold: 1, intensity: 1.5, tempTexRes: 0.75 };

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** The four (±k, ±k) texel taps every pass of the game's shader starts with, averaged. */
const TAPS = /* glsl */ `
uniform sampler2D tMain;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 taps(float k) {
  vec4 o = uTexel.xyxy * vec4(-k, -k, k, -k) + vUv.xyxy;
  vec3 s = texture2D(tMain, o.xy).rgb + texture2D(tMain, o.zw).rgb;
  o = uTexel.xyxy * vec4(-k, k, k, k) + vUv.xyxy;
  s += texture2D(tMain, o.xy).rgb + texture2D(tMain, o.zw).rgb;
  return s * 0.25;
}`;

/** Pass 0: downsample with the brightness threshold. */
const PREFILTER = /* glsl */ `
${TAPS}
uniform float uThreshold;
void main() {
  vec3 c = taps(1.0);
  float b = max(c.r, max(c.g, c.b));
  float w = max(b - uThreshold, 0.0) / max(b, 1e-5);
  gl_FragColor = vec4(c, 1.0) * w;
}`;

/** Pass 1: downsample. */
const DOWNSAMPLE = /* glsl */ `
${TAPS}
void main() {
  gl_FragColor = vec4(taps(1.0), 1.0);
}`;

/** Pass 2: the smallest target, upsampled, added to the camera image. */
const COMBINE = /* glsl */ `
${TAPS}
uniform sampler2D tSource;
uniform float uIntensity;
void main() {
  vec4 src = texture2D(tSource, vUv);
  gl_FragColor = vec4(taps(0.5) * uIntensity + src.rgb, src.a);
}`;

function pass(fragmentShader: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader,
    uniforms: { tMain: { value: null }, uTexel: { value: new THREE.Vector2() }, ...uniforms },
    depthTest: false,
    depthWrite: false,
  });
}

/**
 * The bloom for one view: renders the scene into an HDR target, then runs the game's passes and
 * writes the result to the canvas viewport the renderer has set. One per view, since the passes
 * size their targets from the view (the game's Screen.width/height).
 */
export class InspixBloom {
  /**
   * The scene, rendered as it would go to the canvas (see constructor). Half float for the game's
   * HDR camera target, multisampled and with a stencil buffer like the canvas.
   */
  private source: THREE.WebGLRenderTarget;
  private mips: THREE.WebGLRenderTarget[] = [];
  private prefilter = pass(PREFILTER, { uThreshold: { value: VENUE_BLOOM.threshold } });
  private downsample = pass(DOWNSAMPLE, {});
  private combine = pass(COMBINE, { tSource: { value: null }, uIntensity: { value: VENUE_BLOOM.intensity } });
  private quad = new FullScreenQuad(this.combine);
  private width = 0;
  private height = 0;

  constructor(samples: number) {
    this.source = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      colorSpace: THREE.SRGBColorSpace,
      samples,
      depthBuffer: true,
      stencilBuffer: true,
      // only the colour is read after the scene pass
      resolveDepthBuffer: false,
      resolveStencilBuffer: false,
    });
    // three encodes built-in materials to renderer.outputColorSpace only on the canvas (and XR
    // targets, which take the target texture's colour space); into any other target they write
    // linear values. The flag makes them write the same sRGB-encoded (= the game's gamma-space)
    // values as on the canvas, while the shader materials that already write gamma-space values
    // (stageLighting.ts) are unaffected. Half float has no sRGB format, so nothing decodes on read.
    // (three marks the flag "TODO remove"; if an upgrade drops it, built-in materials turn linear here)
    (this.source as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
  }

  /** WebGL2 can render to half float only with EXT_color_buffer_float (or the half float one). */
  static supported(renderer: THREE.WebGLRenderer): boolean {
    return renderer.capabilities.isWebGL2 && (renderer.extensions.has("EXT_color_buffer_float") || renderer.extensions.has("EXT_color_buffer_half_float"));
  }

  /**
   * MSAA samples for the half-float target: 2, like the game's InspixLiveURPAsset (MSAA 2x; see
   * CLAUDE.md, Bloom), which also halves the fill cost of the additive beams and floor pools. The
   * largest count the driver supports for RGBA16F up to that (GL_MAX_SAMPLES covers every format,
   * but some drivers allow fewer or none for RGBA16F, and asking for more fails).
   */
  static samples(renderer: THREE.WebGLRenderer): number {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const counts = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES) as Int32Array | null;
    return Math.max(0, ...[...(counts ?? [])].filter((n) => n <= 2));
  }

  /** Targets for a view of w × h device pixels: the camera image and the game's downsample chain. */
  private setSize(w: number, h: number) {
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.source.setSize(w, h);
    for (const m of this.mips) m.dispose();
    this.mips = [];
    // ApplyBloom: (int)(tempTexRes × Screen.width/height), then per iteration: stop if either side
    // is under 4, else halve (integer division) and add a target
    let mw = Math.trunc(VENUE_BLOOM.tempTexRes * w);
    let mh = Math.trunc(VENUE_BLOOM.tempTexRes * h);
    for (let i = 0; i < VENUE_BLOOM.iteration; i++) {
      if (mw < 4 || mh < 4) break;
      mw = Math.trunc(mw / 2);
      mh = Math.trunc(mh / 2);
      // the default LDR format (8-bit UNorm), bilinear; Unity's wrap mode for these isn't set by
      // the pass, clamping keeps the screen edges from picking up the opposite side
      this.mips.push(new THREE.WebGLRenderTarget(mw, mh, {
        type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      }));
    }
  }

  /**
   * Render `scene` through `camera` with the bloom into the canvas viewport currently set on the
   * renderer (viewW × viewH CSS pixels).
   */
  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, viewW: number, viewH: number) {
    const pr = renderer.getPixelRatio();
    // the canvas viewport three sets for the view: CSS size × pixel ratio, floored (setViewport)
    this.setSize(Math.max(1, Math.floor(viewW * pr)), Math.max(1, Math.floor(viewH * pr)));
    const canvasTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(this.source);
    renderer.render(scene, camera);

    const autoClear = renderer.autoClear;
    renderer.autoClear = false; // every pass covers its whole target
    let src: THREE.Texture = this.source.texture;
    let sw = this.width, sh = this.height;
    this.mips.forEach((m, i) => {
      const mat = i === 0 ? this.prefilter : this.downsample;
      mat.uniforms.tMain.value = src;
      (mat.uniforms.uTexel.value as THREE.Vector2).set(1 / sw, 1 / sh);
      this.quad.material = mat;
      renderer.setRenderTarget(m);
      this.quad.render(renderer);
      src = m.texture;
      sw = m.width;
      sh = m.height;
    });
    const c = this.combine;
    c.uniforms.tSource.value = this.source.texture;
    // no iteration (a view under 8 px): the game blits the camera target through pass 2 onto itself
    c.uniforms.tMain.value = this.mips.length ? src : this.source.texture;
    (c.uniforms.uTexel.value as THREE.Vector2).set(1 / sw, 1 / sh);
    this.quad.material = c;
    renderer.setRenderTarget(canvasTarget);
    this.quad.render(renderer);
    renderer.autoClear = autoClear;
  }

  dispose() {
    this.source.dispose();
    for (const m of this.mips) m.dispose();
    for (const m of [this.prefilter, this.downsample, this.combine]) m.dispose();
    this.quad.dispose();
  }
}
