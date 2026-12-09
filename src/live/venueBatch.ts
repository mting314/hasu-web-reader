/**
 * Batches the venue's renderers (docs/choreo-viewer-performance.md, C). A hall has ~900 renderers,
 * nearly half of them light-fixture housings sharing one material, and drawing each on its own made
 * the venue most of the frame's draw calls (and of the pools' depth pass). Renderers that draw alike
 * become one THREE.BatchedMesh: a multi-draw with each renderer's own matrix and frustum culling.
 *
 * Drawing alike means the same material before LiveStage.prepareVenue's per-renderer copies, the same
 * render order and layers (DmxRenderer's receiver setup), vertex layout and winding. Left out: materials
 * a timeline's renderer track drives (each keeps its own uniforms), the DMX meshes, transparent
 * materials (sorted against the rest of the scene), glass (a reflection probe per renderer), and
 * renderers that are hidden.
 *
 * Nothing about a renderer is lost: the originals stay in the scene graph with their layers cleared,
 * and before each draw the batch copies their world matrices, so the moving heads' housings still
 * follow pan and tilt.
 */
import * as THREE from "three";

const TMP_M = new THREE.Matrix4();
const TMP_INV = new THREE.Matrix4();

class VenueBatch extends THREE.BatchedMesh {
  /** The world matrices last copied from the sources, to skip the ones that didn't move. */
  private seen: Float64Array;

  constructor(private sources: THREE.Mesh[], material: THREE.Material) {
    let vertices = 0, indices = 0;
    for (const m of sources) {
      vertices += m.geometry.attributes.position.count;
      indices += m.geometry.index?.count ?? 0;
    }
    super(sources.length, vertices, indices, material);
    this.seen = new Float64Array(sources.length * 16).fill(NaN);
    const geometries = new Map<THREE.BufferGeometry, number>();
    for (const m of sources) {
      let g = geometries.get(m.geometry);
      if (g === undefined) geometries.set(m.geometry, (g = this.addGeometry(m.geometry)));
      this.addInstance(g);
    }
    // culled per renderer in onBeforeRender; the batch's own bounds would go stale as fixtures move
    this.frustumCulled = false;
  }

  /** Copy the sources' world matrices (in the batch's space) that changed since the last draw. */
  sync() {
    TMP_INV.copy(this.matrixWorld).invert();
    const seen = this.seen;
    this.sources.forEach((src, i) => {
      const e = src.matrixWorld.elements;
      let same = true;
      for (let k = 0; k < 16 && same; k++) same = seen[i * 16 + k] === e[k];
      if (same) return;
      seen.set(e, i * 16);
      this.setMatrixAt(i, TMP_M.multiplyMatrices(TMP_INV, src.matrixWorld));
    });
  }

  onBeforeRender(
    renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, geometry: THREE.BufferGeometry,
    material: THREE.Material, group: THREE.Group,
  ) {
    this.sync(); // world matrices are current here: render() updates them before drawing
    super.onBeforeRender(renderer, scene, camera, geometry, material, group);
  }
}

export interface VenueBatchOptions {
  /** The shared material a renderer's copy was made from (prepareVenue), if any. */
  sourceOf: (m: THREE.Material) => THREE.Material | undefined;
  /** Materials the lighting tracks drive. */
  driven: Set<THREE.Material>;
  /** Layers whose meshes stay unbatched (the DMX fixtures' beams, pools and string lights). */
  skipLayer: number;
  /** Told each batch and the meshes it replaces (DmxRenderer.replaceReceivers). */
  onBatch?: (batch: THREE.Mesh, meshes: THREE.Mesh[]) => void;
}

/** A vertex layout key: BatchedMesh needs the same attributes (and index or none) across a batch. */
function layoutKey(g: THREE.BufferGeometry): string {
  const attrs = Object.entries(g.attributes)
    .map(([name, a]) => {
      const array = (a as THREE.BufferAttribute).array ?? (a as THREE.InterleavedBufferAttribute).data.array;
      return `${name}:${a.itemSize}:${a.normalized}:${array.constructor.name}`;
    })
    .sort();
  return `${g.index ? "i" : "n"}|${attrs.join(",")}`;
}

/** Visible up to (not including) the root, which the stage toggle hides and shows. */
function shown(o: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p && p !== root; p = p.parent) if (!p.visible) return false;
  return true;
}

/**
 * Batch the venue GLB's `meshes` under `venue`. Run once its materials, DMX setup and lighting are in
 * place. Returns how many renderers went into how many batches.
 */
export function batchVenue(venue: THREE.Object3D, meshes: THREE.Mesh[], opts: VenueBatchOptions) {
  venue.updateMatrixWorld(true);
  const ids = new Map<unknown, number>();
  const id = (x: unknown) => ids.get(x) ?? (ids.set(x, ids.size), ids.size - 1);
  const groups = new Map<string, THREE.Mesh[]>();
  for (const m of meshes) {
    const mat = m.material;
    if (
      Array.isArray(mat) || !mat.visible || mat.transparent || mat.userData.glass || opts.driven.has(mat) ||
      (m as THREE.SkinnedMesh).isSkinnedMesh || (m as THREE.InstancedMesh).isInstancedMesh ||
      Object.keys(m.geometry.morphAttributes).length || m.geometry.groups.length > 1 ||
      m.layers.isEnabled(opts.skipLayer) || !shown(m, venue)
    ) continue;
    const source = opts.sourceOf(mat);
    if (!source) continue;
    // three flips the winding per object for mirrored transforms; a batch has one
    const mirrored = m.matrixWorld.determinant() < 0;
    const key = [id(source), m.renderOrder, m.layers.mask, mirrored, layoutKey(m.geometry)].join("|");
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(m);
  }
  let batched = 0, batches = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    const batch = new VenueBatch(group, first.material as THREE.Material);
    batch.name = `batch:${(first.material as THREE.Material).name}`;
    batch.renderOrder = first.renderOrder;
    batch.layers.mask = first.layers.mask;
    if (first.matrixWorld.determinant() < 0) batch.scale.x = -1; // keep the mirrored winding
    venue.add(batch);
    batch.updateMatrixWorld();
    batch.sync();
    for (const m of group) {
      m.layers.disableAll(); // drawn by the batch from now on (still posed in the scene graph)
      m.geometry.dispose(); // its GPU buffers; a copy of the data is in the batch
    }
    opts.onBatch?.(batch, group);
    batched += group.length;
    batches++;
  }
  return { batched, batches };
}
