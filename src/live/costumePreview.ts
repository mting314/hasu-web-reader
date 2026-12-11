import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { pickStoryMotionClips, playStoryMotion, storyMotionClipList, updateStoryMotion, type MotionHost } from "../engine/storyMotion";
import { retargetMotionClips } from "../engine/UberToonMaterial";
import { assetUrl } from "../remoteAssets";
import { FaceRig, blinkAt, type Mouth } from "./face";
import type { LiveStage, PreviewModel } from "./LiveStage";
import { characterOf, faceOf } from "./wardrobe";

/**
 * The costume picker's preview, after Project Sekai's costume screen (ScreenLayerLiveCostumeSelect with its
 * UIParts3DCharacterViewer; read from the 7.1.1 client's code, the Hasu client has no such screen):
 *  - The character holds one signature pose on a loop (Sekai: one `costume_setting` motion per character unit,
 *    masterdata gameCharacterUnit3dMotions). Changing costumes doesn't restart it (PlayMotion with forceUpdate
 *    false keeps a playing motion): the new costume comes in at the same moment of the pose, and the old one
 *    stays up until the new one is ready.
 *  - A flat silhouette of her is drawn behind her, offset (the viewer's shadowTexture / shadowColor).
 *  - Drag to turn her, wheel or pinch to zoom in towards her face, between limits (CameraSettingData).
 *  - It draws with the stage's own renderer (LiveStage.lendRenderer), as the game's render studio shares the
 *    GPU, so a costume already on stage is a clone sharing its textures (LiveStage.previewModel).
 *
 * The poses are the members' signature standing poses from the story motions: the ones a story scene lines all
 * nine 102nd-104th term members up in (mot_00_90170-90178, one `<name>汎用N` each), taken from the standalone
 * motion of the same pose where there is one (its @a is a short move into the pose; the lineup's @a is the
 * whole 12 s scene). Kaho's 「片手をグッとする」 exists only in the lineup, so she starts in its held pose.
 * Izumi and Ceras aren't in it and get shared 立ち汎用 poses; the 106th term (Maika, Aoi) has no pose of her own
 * and gets SHARED_POSE.
 */
const SIGNATURE: Record<number, { id: number; intro: boolean }> = {
  1021: { id: 30030, intro: true }, // Kozue 梢汎用1_立ち
  1022: { id: 30041, intro: true }, // Tsuzuri 綴理汎用2_腰の前に手を置く（左）
  1023: { id: 30063, intro: true }, // Megumi 慈汎用4_手を後ろで組む
  1031: { id: 90171, intro: false }, // Kaho 花帆汎用1_片手をグッとする
  1032: { id: 30020, intro: true }, // Sayaka さやか汎用1_両手を腰に当てる
  1033: { id: 30050, intro: true }, // Rurino 瑠璃乃汎用1_片手を腰に当てる
  1041: { id: 30080, intro: true }, // Ginko 吟子汎用1_胸のあたりに手を置く
  1042: { id: 30090, intro: true }, // Kosuzu 小鈴汎用1_両手を握って胸の前で合わせる
  1043: { id: 30103, intro: true }, // Hime 姫芽汎用4_後ろで手を組むやや前傾
  1051: { id: 30111, intro: true }, // Izumi 立ち汎用_腰に手を当てる
  1052: { id: 30120, intro: true }, // Ceras 立ち汎用_胸に手を当てる
};
const SHARED_POSE = { id: 30111, intro: true };
/** The additive breathing layer at the motion controllers' own weight (story scripts pass less): her idle. */
const BREATHING = 0.5;
/** Built models kept for going back and forth between a few costumes (just the shown one on phones). */
const KEEP_MODELS = 3;
/** Zoom: 1 = full body; at the most, about her upper body (the look-at point rises towards the face). */
const ZOOM_MAX = 2.6;
/** The silhouette's offset, as fractions of the view (up and to the right). */
const SHADOW_OFFSET = { x: 0.045, y: 0.02 };
const CLOSED_MOUTH: Mouth = [0, 0, 0, 0, 0, 1];
/** The picker's background (Tailwind slate-950). */
const BACKGROUND = "#020617";

const motionLoader = new GLTFLoader();
const motions = new Map<number, Promise<{ scene: THREE.Object3D; clips: THREE.AnimationClip[] } | null>>();
function loadMotion(id: number) {
  let p = motions.get(id);
  if (!p) {
    p = motionLoader
      .loadAsync(assetUrl(`/assets/3d/motions/mot_00_${id}.glb`))
      .then((g) => ({ scene: g.scene, clips: g.animations }))
      .catch((e) => {
        console.warn(`[preview] mot_00_${id}:`, e);
        motions.delete(id); // asked for again next time
        return null;
      });
    motions.set(id, p);
  }
  return p;
}
const poseOf = (cid: number) => SIGNATURE[cid] ?? SHARED_POSE;

interface Shown {
  key: string;
  cid: number;
  /** Turns her (drag); the model inside is moved to put her hips over the turning axis. */
  pivot: THREE.Group;
  model: THREE.Object3D;
  face: FaceRig | null;
  copyFaceBones: (() => void) | null;
  /** The game's SubBoneController (the story motion's arms and legs -> the costume's helper bones). */
  subBones: (() => void) | null;
  smile: number;
  host: MotionHost;
  /** Her signature pose's clips, retargeted to this model (null: they couldn't load; asked for again at retryAt). */
  clips: THREE.AnimationClip[] | null | undefined;
  retryAt: number;
  /** Her meshes' silhouette materials (cut out like the meshes), swapped in for the silhouette pass. */
  silhouette: { mesh: THREE.Mesh; material: THREE.Material | THREE.Material[] }[];
  /** Floor to the top of her head, measured in the pose. */
  height: number;
  free: () => void;
}

export class CostumePreview {
  private renderer: THREE.WebGLRenderer;
  private release: () => void;
  private canvas: HTMLCanvasElement;
  private scene = new THREE.Scene();
  /** Just the backdrop, drawn first. */
  private backdropScene = new THREE.Scene();
  private backdrop: THREE.CanvasTexture | null = null;
  /** The silhouette's colour, shared by every silhouette material (setTint). */
  private silhouetteColor = new THREE.Color("#1e293b");
  private silhouettes = new Set<THREE.MeshBasicMaterial>();
  private floorShadow = contactShadow();
  private camera = new THREE.PerspectiveCamera(16, 1, 0.1, 50);
  private models = new Map<string, Promise<Shown | null>>();
  private current: Shown | null = null;
  private token = 0;
  private raf = 0;
  private last = performance.now();
  private time = 0;
  private disposed = false;
  /** Whose pose is playing, and when it started (preview time): a costume of the same character joins in. */
  private pose: { cid: number; start: number } | null = null;
  /** Turntable angle (drag) and zoom (wheel, pinch), the zoom eased towards its target. */
  private yaw = 0;
  private zoom = 1;
  private zoomTarget = 1;
  private pointers = new Map<number, { x: number; y: number }>();
  private drag: { x: number; yaw: number } | null = null;
  private pinch: { dist: number; zoom: number } | null = null;
  private size = new THREE.Vector2();

  /** Loading a costume, showing it, or it couldn't load (the last one stays up). */
  onStatus: ((status: "loading" | "ready" | "failed") => void) | null = null;

  /** Draws in `container` with the stage's renderer, lent until dispose(). */
  constructor(container: HTMLElement, private stage: LiveStage) {
    const lent = stage.lendRenderer(container);
    this.renderer = lent.renderer;
    this.release = lent.release;
    this.canvas = this.renderer.domElement;
    this.canvas.style.cursor = "grab";
    // for the plain toon fallback; the game materials take ChLight and the ambient from memberToon.ts
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#2a2f3d", 1.4));
    const sun = new THREE.DirectionalLight("#ffffff", 1.6);
    sun.position.set(3, 8, 6);
    this.scene.add(sun);
    this.scene.add(this.floorShadow);
    this.canvas.addEventListener("pointerdown", this.down);
    this.canvas.addEventListener("wheel", this.wheel, { passive: false });
    window.addEventListener("pointermove", this.move);
    window.addEventListener("pointerup", this.up);
    window.addEventListener("pointercancel", this.up);
    this.setTint(null);
    this.raf = requestAnimationFrame(this.frame);
    debugHandle().__costumePreview = this; // for debugging in devtools
  }

  /** Show a worn key (an outfit, or "outfit+head"); the last call wins while models load. */
  async show(key: string) {
    const token = ++this.token;
    if (this.current?.key === key) {
      this.onStatus?.("ready"); // a newer show() overrides one still loading
      return;
    }
    this.onStatus?.("loading");
    void loadMotion(poseOf(characterOf(faceOf(key))).id); // alongside the model (its face decides whose)
    const shown = await this.model(key);
    if (shown) await this.poseClips(shown);
    if (token !== this.token || this.disposed) return;
    if (!shown || shown === this.current) {
      this.onStatus?.(shown ? "ready" : "failed");
      return;
    }
    // the same character carries on with her pose where it is; another one starts hers
    if (this.pose?.cid !== shown.cid) this.pose = { cid: shown.cid, start: this.time };
    this.startPose(shown, this.time - this.pose.start);
    if (this.current) this.scene.remove(this.current.pivot);
    this.current = shown;
    this.scene.add(shown.pivot);
    this.onStatus?.("ready");
    this.evict();
  }

  /** The silhouette and the glow behind her, in the shown character's colour. */
  setTint(color: string | null | undefined) {
    const tint = color ?? "#64748b";
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    const g = c.getContext("2d")!;
    g.fillStyle = BACKGROUND;
    g.fillRect(0, 0, 128, 128);
    const glow = g.createRadialGradient(64, 52, 0, 64, 52, 80);
    glow.addColorStop(0, `${tint}40`);
    glow.addColorStop(1, `${tint}00`);
    g.fillStyle = glow;
    g.fillRect(0, 0, 128, 128);
    this.backdrop?.dispose();
    this.backdrop = new THREE.CanvasTexture(c);
    this.backdrop.colorSpace = THREE.SRGBColorSpace;
    this.backdropScene.background = this.backdrop;
    // opaque, pre-mixed with the background: a see-through silhouette would darken where she overlaps herself
    this.silhouetteColor.set(BACKGROUND).lerp(new THREE.Color(tint), 0.3);
    for (const m of this.silhouettes) m.color.copy(this.silhouetteColor);
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.canvas.removeEventListener("pointerdown", this.down);
    this.canvas.removeEventListener("wheel", this.wheel);
    window.removeEventListener("pointermove", this.move);
    window.removeEventListener("pointerup", this.up);
    window.removeEventListener("pointercancel", this.up);
    this.canvas.style.cursor = "";
    for (const p of this.models.values()) void p.then((s) => s && this.free(s));
    this.models.clear();
    this.backdrop?.dispose();
    for (const m of this.silhouettes) m.dispose();
    this.floorShadow.geometry.dispose();
    const shadowMaterial = this.floorShadow.material as THREE.MeshBasicMaterial;
    shadowMaterial.map?.dispose();
    shadowMaterial.dispose();
    if (debugHandle().__costumePreview === this) delete debugHandle().__costumePreview;
    this.release();
  }

  private free(s: Shown) {
    for (const { material } of s.silhouette) {
      for (const m of Array.isArray(material) ? material : [material]) {
        m.dispose();
        this.silhouettes.delete(m as THREE.MeshBasicMaterial);
      }
    }
    s.host.mixer.stopAllAction();
    s.host.mixer.uncacheRoot(s.model);
    s.free();
  }

  private model(key: string): Promise<Shown | null> {
    let p = this.models.get(key);
    if (!p) {
      const settled: Promise<Shown | null> = this.stage
        .previewModel(key)
        .then((m: PreviewModel | null): Shown | null => {
          if (!m) return null;
          const pivot = new THREE.Group();
          pivot.add(m.model);
          const smile = m.face?.expressions.find((e) => e.enable && /^expression_smile(-0\d)?$/.test(e.key))?.index ?? 0;
          // flat, but cut out by the same texture alpha as the mesh (hair tips, lace), the outlines solid
          const cut = (src: THREE.Material) => {
            const g = src as THREE.MeshBasicMaterial;
            const mat = new THREE.MeshBasicMaterial({
              color: this.silhouetteColor, map: g.map ?? null, side: g.side,
              alphaTest: Math.max(g.alphaTest ?? 0, g.transparent ? 0.5 : 0),
            });
            this.silhouettes.add(mat);
            return mat;
          };
          const solid = () => cut(new THREE.MeshBasicMaterial());
          const silhouette = m.cutouts.map(({ mesh, src, array }) => ({
            mesh, material: src.length ? (array ? src.map(cut) : cut(src[0])) : solid(),
          }));
          return {
            key, cid: characterOf(m.faceCostume), pivot, model: m.model, face: m.face ? new FaceRig(m.face, m.model) : null,
            copyFaceBones: m.copyFaceBones, subBones: m.subBones, smile, host: { mixer: new THREE.AnimationMixer(m.model) }, clips: undefined,
            retryAt: 0, silhouette, height: 1.55, free: m.free,
          };
        })
        .catch((e: unknown) => {
          // never rejects: a costume that can't load is null (and asked for again next time)
          console.warn(`[preview] ${key}:`, e);
          if (this.models.get(key) === settled) this.models.delete(key);
          return null;
        });
      p = settled;
      this.models.set(key, p);
    }
    return p;
  }

  /** Her signature pose's clips on this model, loaded and retargeted once. */
  private async poseClips(s: Shown) {
    if (s.clips !== undefined) return;
    const { id } = poseOf(s.cid);
    const motion = await loadMotion(id);
    s.clips = motion ? retargetMotionClips(motion.scene, storyMotionClipList(motion.clips, `mot_00_${id}`), s.model) : null;
    if (!motion) s.retryAt = this.time + 3;
  }

  /** Free the least recently shown models beyond KEEP_MODELS (never the one on screen). */
  private evict() {
    const current = this.current?.key;
    // Map order is insertion order: move the shown key to the end
    if (current) {
      const p = this.models.get(current)!;
      this.models.delete(current);
      this.models.set(current, p);
    }
    const keys = [...this.models.keys()];
    const keep = this.stage.lowMemory ? 1 : KEEP_MODELS;
    for (const key of keys.slice(0, Math.max(0, keys.length - keep))) {
      if (key === current) continue;
      const p = this.models.get(key);
      this.models.delete(key);
      void p?.then((s) => s && this.free(s));
    }
  }

  /**
   * Put her `elapsed` seconds into her signature pose: in the move into it (@a) or the loop (@l), with the
   * breathing layer's phase to match, posed now. Then measure her and centre her hips over the turning axis.
   */
  private startPose(s: Shown, elapsed: number) {
    s.host.mixer.stopAllAction();
    delete (s.host as { storyMotion?: unknown }).storyMotion; // playStoryMotion starts afresh (cut in)
    if (s.clips) {
      const { id, intro } = poseOf(s.cid);
      const motionId = `mot_00_${id}`;
      const c = pickStoryMotionClips(s.clips, motionId);
      const into = intro ? c.action?.duration ?? 0 : 0;
      const loop = c.loop?.duration || 1;
      const start = elapsed < into
        ? { state: "action" as const, normalizedTime: elapsed / into }
        : { state: "loop" as const, normalizedTime: ((elapsed - into) % loop) / loop };
      playStoryMotion(s.host, s.clips, motionId, { ...start, blend: false, breathing: BREATHING });
      const breath = s.host.storyMotion?.breathing;
      if (breath) breath.time = elapsed % breath.getClip().duration;
      s.host.mixer.update(0);
    }
    s.subBones?.();
    s.copyFaceBones?.();
    let hips: THREE.Object3D | null = null;
    s.model.traverse((o) => {
      if (!hips && (o as THREE.Bone).isBone && o.name.endsWith("_Hips")) hips = o;
    });
    s.model.position.set(0, 0, 0);
    s.pivot.rotation.y = 0;
    s.pivot.updateMatrixWorld(true);
    const h = hips as THREE.Object3D | null;
    if (h) {
      const at = s.model.worldToLocal(h.getWorldPosition(new THREE.Vector3()));
      s.model.position.set(-at.x, 0, -at.z);
      // up to the top of her head, or a raised hand above it (Kaho's pose has her fist in the air)
      const head = s.model.getObjectByName(h.name.replace(/Hips$/, "Head"));
      let top = head ? head.getWorldPosition(new THREE.Vector3()).y + 0.14 : 0; // the head bone to its top
      const p = new THREE.Vector3();
      s.model.traverse((o) => {
        if ((o as THREE.Bone).isBone && /Hand$/.test(o.name)) top = Math.max(top, o.getWorldPosition(p).y + 0.12);
      });
      if (top > 0) s.height = top;
    }
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    this.time += dt;
    this.zoom += (this.zoomTarget - this.zoom) * (1 - Math.exp(-dt / 0.08));
    const s = this.current;
    if (s?.clips === null && this.time >= s.retryAt) {
      // her pose couldn't load: ask again, and pose her when it comes
      s.clips = undefined;
      s.retryAt = Infinity;
      void this.poseClips(s).then(() => {
        if (s === this.current && s.clips && this.pose) this.startPose(s, this.time - this.pose.start);
      });
    }
    if (s) {
      updateStoryMotion(s.host, dt);
      s.pivot.rotation.y = this.yaw;
      s.subBones?.();
      s.copyFaceBones?.();
      s.face?.apply({ next: s.smile, last: s.smile, w: 1 }, CLOSED_MOUTH, blinkAt(7, this.time));
    }
    this.draw(s);
  };

  /** The backdrop, her silhouette (offset), then her (under the base light lendRenderer set). */
  private draw(s: Shown | null) {
    const r = this.renderer;
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const size = r.getSize(this.size);
    if (size.x !== w || size.y !== h) r.setSize(w, h, false);
    r.setViewport(0, 0, w, h);
    r.setScissorTest(false);
    this.frameCamera(s?.height ?? 1.55, w / h);
    const autoClear = r.autoClear;
    try {
      r.autoClear = true;
      r.render(this.backdropScene, this.camera);
      r.autoClear = false;
      if (s) {
        const shown = s.silhouette.map(({ mesh }) => mesh.material);
        s.silhouette.forEach(({ mesh, material }) => (mesh.material = material));
        this.floorShadow.visible = false;
        this.camera.setViewOffset(w, h, -w * SHADOW_OFFSET.x, h * SHADOW_OFFSET.y, w, h);
        try {
          r.render(this.scene, this.camera);
        } finally {
          this.camera.clearViewOffset();
          this.floorShadow.visible = true;
          s.silhouette.forEach(({ mesh }, i) => (mesh.material = shown[i]));
        }
        r.clearDepth();
        r.clearStencil();
      }
      r.render(this.scene, this.camera);
    } finally {
      r.autoClear = autoClear;
    }
  }

  /** Feet to the top of her head with a little room, zooming in towards her face. */
  private frameCamera(height: number, aspect: number) {
    const cam = this.camera;
    cam.aspect = aspect;
    const halfV = THREE.MathUtils.degToRad(cam.fov / 2);
    const fit = (height * 1.18) / this.zoom;
    // a narrow view fits her width (about half her height) instead
    const dist = Math.max(fit / 2 / Math.tan(halfV), (fit * 0.25) / (Math.tan(halfV) * aspect));
    const k = (this.zoom - 1) / (ZOOM_MAX - 1);
    const lookY = THREE.MathUtils.lerp(height * 0.5, height * 0.82, k);
    cam.position.set(0, lookY + height * 0.02, dist);
    cam.lookAt(0, lookY, 0);
    cam.updateProjectionMatrix();
  }

  private down = (e: PointerEvent) => {
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.canvas.setPointerCapture?.(e.pointerId);
    if (this.pointers.size === 1) this.drag = { x: e.clientX, yaw: this.yaw };
    else if (this.pointers.size === 2) {
      this.drag = null;
      this.pinch = { dist: this.spread(), zoom: this.zoomTarget };
    }
  };
  private move = (e: PointerEvent) => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pinch && this.pointers.size >= 2) this.setZoom(this.pinch.zoom * (this.spread() / Math.max(1, this.pinch.dist)));
    else if (this.drag) this.yaw = this.drag.yaw + (e.clientX - this.drag.x) * 0.012;
  };
  private up = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 0) this.drag = null;
  };
  private wheel = (e: WheelEvent) => {
    e.preventDefault();
    this.setZoom(this.zoomTarget * Math.exp(-e.deltaY * 0.0015));
  };
  private spread() {
    const [a, b] = [...this.pointers.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 1;
  }
  private setZoom(z: number) {
    this.zoomTarget = Math.min(ZOOM_MAX, Math.max(1, z));
  }
}

/** A soft round shadow on the floor under the feet. */
function contactShadow(): THREE.Mesh {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d")!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(0,0,0,0.45)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.9, 0.5),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.002;
  return mesh;
}

const debugHandle = () => window as unknown as { __costumePreview?: CostumePreview };
