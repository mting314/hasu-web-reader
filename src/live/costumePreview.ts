import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { playStoryMotion, storyMotionClipList, updateStoryMotion, type MotionHost } from "../engine/storyMotion";
import { retargetMotionClips } from "../engine/UberToonMaterial";
import { assetUrl } from "../remoteAssets";
import { FaceRig, blinkAt, type Mouth } from "./face";
import type { LiveStage } from "./LiveStage";
import { characterOf, faceOf } from "./wardrobe";

/**
 * The costume picker's preview: one costume (or outfit + head) standing on its own, cycling through its
 * character's standing poses. Modelled on rhythm games' dress-up screens (Project Sekai's costume grid with a
 * posing model beside it); the game itself has no such screen. The model is built by LiveStage like a
 * stage rig (game toon materials, grafted head), drawn by its own small renderer here.
 *
 * The poses are the story motions' per-character standing poses (motions.json `<name>汎用N`: Kaho's
 * 30010-30012, Sayaka's 30020-30023, …), played like the story reader plays motions (storyMotion.ts:
 * from @a, a 0.5 s blend from the pose on screen, the additive breathing layer), each held for HOLD_SEC
 * after its action. Izumi and Ceras have none of their own and use the shared 立ち汎用 poses.
 */
const POSES: Record<number, number[]> = {
  1031: [30010, 30011, 30012], // Kaho
  1032: [30020, 30021, 30022], // Sayaka
  1033: [30050, 30051, 30054], // Rurino
  1021: [30030, 30031, 30032], // Kozue
  1022: [30040, 30041, 30042], // Tsuzuri
  1023: [30060, 30061, 30062, 30063], // Megumi
  1041: [30080, 30081, 30082, 30083], // Ginko
  1042: [30090, 30091, 30092], // Kosuzu
  1043: [30100, 30101, 30102, 30103], // Hime
};
const SHARED_POSES = [30111, 30120, 30110, 30121];
/** Seconds each pose is held after its action clip. */
const HOLD_SEC = 3;
/** Built models kept for going back and forth between a few costumes (just the shown one on phones). */
const KEEP_MODELS = 3;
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

interface Shown {
  key: string;
  model: THREE.Object3D;
  face: FaceRig | null;
  copyFaceBones: (() => void) | null;
  smile: number;
  host: MotionHost;
  poses: number[];
  pose: number;
  /** Preview time to move on to the next pose. */
  nextAt: number;
  /** The poses' clips retargeted to this model. */
  clips: Map<number, THREE.AnimationClip[]>;
  height: number;
  free: () => void;
}

export class CostumePreview {
  private renderer: THREE.WebGLRenderer;
  private canvas: HTMLCanvasElement;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(16, 1, 0.1, 50);
  private models = new Map<string, Promise<Shown | null>>();
  private current: Shown | null = null;
  private token = 0;
  private raf = 0;
  private last = performance.now();
  private time = 0;
  private disposed = false;
  /** Turntable angle (drag the canvas). */
  private yaw = 0;
  private drag: { x: number; yaw: number } | null = null;

  /** Loading a costume, showing it, or it couldn't load (the last one stays up). */
  onStatus: ((status: "loading" | "ready" | "failed") => void) | null = null;
  /** The glow behind her, in the shown character's colour (setTint). */
  private backdrop: THREE.CanvasTexture | null = null;

  /** Draws into a canvas of its own in `container` (removed again by dispose). */
  constructor(container: HTMLElement, private stage: LiveStage) {
    // stencil: the game's toon materials use it (brows and eyes show through the fringe). Opaque, like
    // the stage's: the game passes write their own alpha, which a see-through canvas would composite
    this.renderer = new THREE.WebGLRenderer({ antialias: true, stencil: true });
    const canvas = (this.canvas = this.renderer.domElement);
    canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none;cursor:grab";
    container.appendChild(canvas);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // for the plain toon fallback; the game materials take ChLight and the ambient from memberToon.ts
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#2a2f3d", 1.4));
    const sun = new THREE.DirectionalLight("#ffffff", 1.6);
    sun.position.set(3, 8, 6);
    this.scene.add(sun);
    this.scene.add(contactShadow());
    canvas.addEventListener("pointerdown", this.down);
    window.addEventListener("pointermove", this.move);
    window.addEventListener("pointerup", this.up);
    window.addEventListener("pointercancel", this.up);
    this.setTint(null);
    this.raf = requestAnimationFrame(this.frame);
  }

  /** Show a worn key (an outfit, or "outfit+head"); the last call wins while models load. */
  async show(key: string) {
    const token = ++this.token;
    if (this.current?.key === key) {
      this.onStatus?.("ready"); // a newer show() overrides one still loading
      return;
    }
    this.onStatus?.("loading");
    // the poses download alongside the model (its face decides whose they are; this is the usual case)
    for (const id of POSES[characterOf(faceOf(key))] ?? SHARED_POSES) void loadMotion(id);
    const shown = await this.model(key);
    if (token !== this.token || this.disposed) return;
    if (!shown || shown === this.current) {
      this.onStatus?.(shown ? "ready" : "failed");
      return;
    }
    if (this.current) this.scene.remove(this.current.model);
    this.current = shown;
    this.scene.add(shown.model);
    shown.model.visible = false; // not in her rest pose: shown once the first pose is on
    shown.pose = -1;
    shown.host.storyMotion = undefined;
    shown.host.mixer.stopAllAction();
    void this.nextPose(shown, false);
    this.evict();
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.canvas.removeEventListener("pointerdown", this.down);
    window.removeEventListener("pointermove", this.move);
    window.removeEventListener("pointerup", this.up);
    window.removeEventListener("pointercancel", this.up);
    this.backdrop?.dispose();
    for (const p of this.models.values()) void p.then((s) => s?.free());
    this.models.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss(); // browsers allow only a few live WebGL contexts
    this.canvas.remove();
  }

  private model(key: string): Promise<Shown | null> {
    let p = this.models.get(key);
    if (!p) {
      p = this.stage.previewModel(key).then((m) => {
        if (!m) return null;
        const { built } = m;
        const box = new THREE.Box3().setFromObject(built.model);
        const face = built.face ? new FaceRig(built.face, built.model) : null;
        const smile = built.face?.expressions.find((e) => e.enable && /^expression_smile(-0\d)?$/.test(e.key))?.index ?? 0;
        const cid = characterOf(built.faceCostume);
        return {
          key, model: built.model, face, copyFaceBones: built.copyFaceBones, smile,
          host: { mixer: new THREE.AnimationMixer(built.model) }, poses: POSES[cid] ?? SHARED_POSES, pose: -1, nextAt: Infinity,
          clips: new Map(), height: Math.max(1, box.max.y), free: m.free,
        };
      });
      // never rejects: a costume that can't load is null (and asked for again next time)
      const settled: Promise<Shown | null> = p.catch((e) => {
        console.warn(`[preview] ${key}:`, e);
        if (this.models.get(key) === settled) this.models.delete(key);
        return null;
      });
      p = settled;
      this.models.set(key, p);
    }
    return p;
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
      void p?.then((s) => s?.free());
    }
  }

  /** Blend into the shown model's next pose (cut straight in for its first). */
  private async nextPose(s: Shown, blend = true) {
    s.pose = (s.pose + 1) % s.poses.length;
    s.nextAt = Infinity;
    const id = s.poses[s.pose];
    let clips = s.clips.get(id);
    if (!clips) {
      const motion = await loadMotion(id);
      if (this.disposed) return;
      if (!motion) {
        this.reveal(s); // in her rest pose, rather than not at all
        if (s === this.current) s.nextAt = this.time + HOLD_SEC; // try the next pose in a while
        return;
      }
      clips = retargetMotionClips(motion.scene, storyMotionClipList(motion.clips, `mot_00_${id}`), s.model);
      s.clips.set(id, clips);
    }
    if (s !== this.current) return;
    playStoryMotion(s.host, clips, `mot_00_${id}`, { state: "action", blend });
    if (!blend) s.host.mixer.update(0); // pose her before she's first drawn
    this.reveal(s);
    const action = s.host.storyMotion?.steps[0]?.getClip().duration ?? 0;
    s.nextAt = this.time + action + HOLD_SEC;
  }

  private reveal(s: Shown) {
    if (s !== this.current || s.model.visible) return;
    s.model.visible = true;
    this.onStatus?.("ready");
  }

  /** The glow behind her: the shown character's colour fading into the picker's background. */
  setTint(color: string | null | undefined) {
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    const g = c.getContext("2d")!;
    g.fillStyle = BACKGROUND;
    g.fillRect(0, 0, 128, 128);
    const glow = g.createRadialGradient(64, 52, 0, 64, 52, 80);
    glow.addColorStop(0, `${color ?? "#64748b"}40`);
    glow.addColorStop(1, `${color ?? "#64748b"}00`);
    g.fillStyle = glow;
    g.fillRect(0, 0, 128, 128);
    this.backdrop?.dispose();
    this.backdrop = new THREE.CanvasTexture(c);
    this.backdrop.colorSpace = THREE.SRGBColorSpace;
    this.scene.background = this.backdrop;
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    this.time += dt;
    const s = this.current;
    if (s) {
      if (this.time >= s.nextAt) void this.nextPose(s);
      updateStoryMotion(s.host, dt);
      s.model.rotation.y = this.yaw;
      s.copyFaceBones?.();
      s.face?.apply({ next: s.smile, last: s.smile, w: 1 }, CLOSED_MOUTH, blinkAt(7, this.time));
    }
    this.frameCamera(s?.height ?? 1.55);
    this.renderer.render(this.scene, this.camera);
  };

  /** Full body, feet to the top of the head, with a little room around. */
  private frameCamera(height: number) {
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const size = this.renderer.getSize(new THREE.Vector2());
    if (size.x !== w || size.y !== h) this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const fit = height * 1.12;
    const halfV = THREE.MathUtils.degToRad(this.camera.fov / 2);
    // keep the whole figure in a narrow canvas too
    const dist = Math.max(fit / 2 / Math.tan(halfV), fit / 2 / (Math.tan(halfV) * this.camera.aspect) * 0.5);
    this.camera.position.set(0, height * 0.52, dist);
    this.camera.lookAt(0, height * 0.5, 0);
    this.camera.updateProjectionMatrix();
  }

  private down = (e: PointerEvent) => {
    this.drag = { x: e.clientX, yaw: this.yaw };
    this.canvas.setPointerCapture?.(e.pointerId);
  };
  private move = (e: PointerEvent) => {
    if (this.drag) this.yaw = this.drag.yaw + (e.clientX - this.drag.x) * 0.012;
  };
  private up = () => (this.drag = null);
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
