/**
 * Shrinks costume textures on load (phones): a costume holds about 22 textures, up to six at 2048 px,
 * which is 100–200 MB of decoded RGBA + mipmaps each, and a whole-cast song or a costume change runs
 * an iPhone tab out of memory (the fes sweep: 42 songs over 1 GB as exported, none over 320 MB at 512 px).
 *
 * The texture is drawn into a smaller render target on the GPU (its mipmaps do the filtering), read
 * back and put in place of the full-size image, in the same Texture object, so every material and
 * sampler copy that shares it gets the small one and the full-size image can be collected. Not a 2D
 * canvas: a canvas premultiplies alpha, which destroys colour in texels the game's maps keep data in
 * with a low alpha. The copy is raw bytes (no colour-space conversion): the project renders in gamma
 * space and samples textures as stored.
 */
import * as THREE from "three";

const VERT = /* glsl */ `
attribute vec3 position;
attribute vec2 uv;
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const FRAG = /* glsl */ `
precision highp float;
uniform sampler2D map;
varying vec2 vUv;
void main() {
  gl_FragColor = texture2D(map, vUv);
}`;

export class TextureCapper {
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private material = new THREE.RawShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: { map: { value: null } },
    depthTest: false,
    depthWrite: false,
  });
  private quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);

  constructor(private renderer: THREE.WebGLRenderer) {
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
  }

  /** Shrink tex in place so neither side exceeds max px (keeping its aspect). Returns tex. */
  cap(tex: THREE.Texture, max: number): THREE.Texture {
    const img = tex.image as { width?: number; height?: number } | null;
    const w = img?.width ?? 0;
    const h = img?.height ?? 0;
    // KTX2 textures are left alone: compressed ones would come out as RGBA again, and three uploads the
    // levels a texture carries (tex.mipmaps) rather than its image
    if (!max || !w || !h || Math.max(w, h) <= max || (tex as THREE.CompressedTexture).isCompressedTexture || tex.mipmaps?.length) return tex;
    const s = max / Math.max(w, h);
    const tw = Math.max(1, Math.round(w * s));
    const th = Math.max(1, Math.round(h * s));
    const colorSpace = tex.colorSpace;
    tex.colorSpace = THREE.NoColorSpace; // copy the stored bytes, not a linearized version
    const rt = new THREE.WebGLRenderTarget(tw, th, { depthBuffer: false, generateMipmaps: false });
    const pixels = new Uint8ClampedArray(tw * th * 4);
    const prev = this.renderer.getRenderTarget();
    this.material.uniforms.map.value = tex;
    this.renderer.setRenderTarget(rt);
    this.renderer.render(this.scene, this.camera);
    this.renderer.readRenderTargetPixels(rt, 0, 0, tw, th, pixels);
    this.renderer.setRenderTarget(prev);
    this.material.uniforms.map.value = null;
    rt.dispose();
    tex.dispose(); // the full-size upload
    if (typeof ImageBitmap !== "undefined" && tex.image instanceof ImageBitmap) tex.image.close();
    // rows come back bottom-up (row 0 at v = 0), which is how a flipY = false image uploads too
    tex.image = new ImageData(pixels, tw, th);
    tex.flipY = false; // already in GL row order (glTF textures are flipY = false anyway)
    tex.colorSpace = colorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  dispose() {
    this.quad.geometry.dispose();
    this.material.dispose();
  }
}
