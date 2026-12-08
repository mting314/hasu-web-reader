import * as THREE from "three";

/** An unlit material for a prop exported from the raw data (`material.extras.unity`): its main
 * texture (with the slot's tiling/offset) times its colour, transparent or alpha-clipped like the
 * material, as Universal Render Pipeline/Unlit draws it (most hand props). */
export async function gamePropMaterial(mat: THREE.Material, parser: any): Promise<THREE.Material> {
  const unity = mat.userData?.unity;
  let map = (mat as THREE.MeshBasicMaterial).map ?? null;
  const base = unity?.textures?._BaseMap ?? unity?.textures?._MainTex;
  if (!map && base) {
    map = await parser.getDependency("texture", base.index).catch(() => null);
    if (map) map.colorSpace = THREE.SRGBColorSpace;
  }
  const [sx, sy] = base?.scale ?? [1, 1];
  const [ox, oy] = base?.offset ?? [0, 0];
  if (map && (sx !== 1 || sy !== 1 || ox !== 0 || oy !== 0)) {
    // Unity samples uv * scale + offset with v up; the export flips v (v' = 1 - v), so in three's
    // terms that is repeat (sx, sy) and offset (ox, 1 - sy - oy)
    map = map.clone();
    map.repeat.set(sx, sy);
    map.offset.set(ox, 1 - sy - oy);
    map.needsUpdate = true;
  }
  const floats = unity?.floats ?? {};
  const shader: string = unity?.shader ?? "";
  const color = unity?.colors?._BaseColor ?? unity?.colors?._Color;
  const out = new THREE.MeshBasicMaterial({ map, side: THREE.DoubleSide });
  if (color) out.color.setRGB(color[0], color[1], color[2], THREE.SRGBColorSpace);
  if (floats._Surface === 1 || /Transparent(?! Cutout)|Particles/.test(shader)) {
    out.transparent = true;
    out.depthWrite = false;
    out.opacity = color?.[3] ?? 1;
    if (shader.includes("Additive")) out.blending = THREE.AdditiveBlending;
  }
  if (floats._AlphaClip === 1 || shader.includes("Cutout")) out.alphaTest = floats._Cutoff ?? 0.5;
  return out;
}
