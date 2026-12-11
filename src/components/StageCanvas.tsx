import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import {
  createEyeHighlightMaterial,
  createUberToonMaterial,
  restHipsHeight,
  retargetMotionClips,
  ToonMaterialParams,
} from "../engine/UberToonMaterial";
import { isGameCostume, prepareGameCostume, setToonLighting, setToonTime } from "../engine/gameToonMaterial";
import { astcSupported, costumeKtx2Loader } from "../engine/astcSupport";
import { FrameStats, deviceInfo, materialTextures, objectMaterials, texturesBytes, type DeviceInfo, type FrameSummary } from "../engine/perfInfo";
import { createFaceBonesCopier } from "../engine/faceBonesCopier";
import { createSubBoneController } from "../engine/subBoneController";
import { EmotionData, StoryEmotion } from "../engine/storyEmotion";
import { FaceFlush } from "../engine/faceFlush";
import { StoryLookAt } from "../engine/storyLookAt";
import { gamePropMaterial } from "../engine/gamePropMaterial";
import { AudioMixer } from "../engine/AudioMixer";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";

import {
  DEFAULT_BREATHING_WEIGHT,
  MotionHost,
  playStoryMotion,
  playTypeToState,
  storyMotionClipList,
  StoryMotionStart,
  updateStoryMotion,
} from "../engine/storyMotion";
import {
  AssetManifest,
  CharacterItemState,
  CharacterState,
  DialogueTurn,
  IntraEvent,
  ManifestCharacterAsset,
  ManifestPropAsset,
  PrefetchMode,
  PropState,
  ScenarioData,
  StageResolution,
  StageSnapshot,
} from "../types/scenario";

/** The game's StoryCamera prefab: vertical field of view 10 (only [カメラズーム] changes it). */
const STORY_CAMERA_FOV = 10;
/**
 * Scenarios built before backgrounds carried their size (and camera.fov was an unused 25) are
 * shown as they were then: a 19.2 x 10.8 m background quad and a 10.5 degree camera.
 */
const LEGACY_BG_SIZE: [number, number] = [19.2, 10.8];
const LEGACY_CAMERA_FOV = 10.5;

/**
 * A story command's Unity rotation (localEulerAngles in degrees, applied Z, then X, then Y) for a
 * model exported with x mirrored (scripts/export_costume.py) in the reader's z-flipped world:
 * S_z·R·S_x = Ry(180 - ry)·Rx(rx)·Rz(-rz), i.e. Euler (rx, 180 - ry, -rz) in YXZ order. For a pure
 * yaw this is the familiar 180 - ry; rotation.y stays the yaw (storyLookAt reads it).
 */
function setUnityEuler(obj: THREE.Object3D, r: number[]) {
  const d = THREE.MathUtils.degToRad;
  obj.rotation.set(d(r[0]), d(180 - r[1]), d(-r[2]), "YXZ");
}

export interface StageLoadProgress {
  done: number;
  total: number;
  assetName: string;
}

interface StageCanvasProps {
  turn: DialogueTurn;
  cameraMode: "adv" | "orbit";
  enable3D: boolean;
  resolution?: StageResolution;
  /** Freezes the stage timeline (clock, mid-line events, fades) along with the audio. */
  paused?: boolean;
  /** An overlay covers the stage: keep the timeline running in step with the audio, skip drawing. */
  obscured?: boolean;
  audioMixer: AudioMixer;
  onAdvance: () => void;
  /** Called with the turn once that line's stage assets (background, cast, their motions,
   * props) have loaded or failed: the reader holds the line until then. */
  onStageReady?: (turn: DialogueTurn) => void;
  /** Reports per-line asset loading progress for Cleista's top-center loading status pill. */
  onLoadProgress?: (progress: StageLoadProgress | null) => void;
  /** Set to a function that reads the stage's counters, for the diagnostics panel (StoryDiagnostics). */
  diagnosticsRef?: React.MutableRefObject<(() => StoryStageDiagnostics) | null>;
}

/** What the story stage is holding and how fast it draws, for the diagnostics panel. */
export interface StoryStageDiagnostics {
  device: DeviceInfo;
  /** The last few seconds of drawn frames (perfInfo.FrameStats); null until there are enough. */
  frames: FrameSummary | null;
  /** Frames drawn since the stage started (the panel turns it into frames per second). */
  drawn: number;
  characters: number;
  /** Characters whose costume loaded with the game's ASTC textures (the rest decoded to RGBA). */
  astcCharacters: number;
  props: number;
  /** Estimated GPU memory of every texture in the scene (MB): costumes, props, background. */
  textureMB: number;
  /** three.js resources uploaded to the GPU, and the draw calls of the last frame. */
  geometries: number;
  textures: number;
  drawCalls: number;
  canvas: { width: number; height: number; pixelRatio: number };
  /** Model (GLB) downloads in flight. */
  downloads: number;
}

/** Model downloads in flight (loadGltfCached), for the diagnostics panel. */
let gltfInflight = 0;

interface LoadedCharacter extends MotionHost {
  name: string;
  costumeId: string;
  rootGroup: THREE.Group;
  modelScene: THREE.Object3D;
  /** the game's EmotionHandler (expression, blink, AB lip flap) */
  emotion: StoryEmotion;
  /** the game's FlushingController (cheek blush, [顔紅潮操作]) */
  flush: FaceFlush;
  /** the game's humanoid look-at controller (ModelHandler.OnIKPass + SightWeightSettings, [キャラ視線変更]) */
  lookAt: StoryLookAt;
  currentBlush: number | null;
  /** Start key (`motionCmd`) of the motion last requested, and of the one actually playing */
  requestedMotion: string | null;
  appliedMotion: string | null;
  currentEmotion: string | null;
  /** Motion clips retargeted to this character, per motion id (reused so actions are too). */
  motionClips: Map<string, Promise<THREE.AnimationClip[]>>;
  /** The game's FaceBonesCopier: puts the separate face rig on the animated body each frame */
  copyFaceBones: (() => void) | null;
  /** The game's SubBoneController: the costume's twist/bend helper bones, from the posed arms and legs */
  subBones: (() => void) | null;
  /** Hand props on the model's bones, by key */
  items: Map<string, { id: string; group: THREE.Group }>;
}

interface LoadedProp {
  alias: string;
  id: string;
  group: THREE.Group;
}

/** Where a prop's model is: set props (PropState) and hand props (CharacterItemState) alike. */
type PropModel = Pick<PropState, "glbUrl" | "extraGlbUrls" | "textureDir" | "textureMap">;

/**
 * Unity's HumanBodyBones -> the bone's name after the rig's prefix (`KahDeA_` + `LHand`). The same
 * for every story body Avatar (dumped from Kaho's, Kozue's, Rurino's and Hime's SCSch0NN<Chr>DeA
 * Avatars); `ModelHandler.GetHumanBone` (RVA 0x4981C84) resolves the name through the Avatar.
 */
const HUMAN_BONE_SUFFIX: Record<string, string> = {
  Hips: "Hips", Spine: "Spine_01", Chest: "Spine_02", UpperChest: "Spine_03", Neck: "Neck", Head: "Head",
  LeftUpperLeg: "LUpLeg", LeftLowerLeg: "LLeg", LeftFoot: "LFoot", LeftToes: "LToeBase",
  RightUpperLeg: "RUpLeg", RightLowerLeg: "RLeg", RightFoot: "RFoot", RightToes: "RToeBase",
  LeftShoulder: "LShoulder", LeftUpperArm: "LArm", LeftLowerArm: "LForeArm", LeftHand: "LHand",
  RightShoulder: "RShoulder", RightUpperArm: "RArm", RightLowerArm: "RForeArm", RightHand: "RHand",
  LeftEye: "LEye", RightEye: "REye",
  ...Object.fromEntries(
    (["Left", "Right"] as const).flatMap((side) =>
      (
        [["Thumb", "Thumb"], ["Index", "Index"], ["Middle", "Middle"], ["Ring", "Ring"], ["Little", "Pinky"]] as const
      ).flatMap(([finger, rigFinger]) =>
        (["Proximal", "Intermediate", "Distal"] as const).map((phalanx, i) => [
          `${side}${finger}${phalanx}`,
          `${side[0]}Hand${rigFinger}_0${i + 1}`,
        ])
      )
    )
  ),
};

/** The body bone a hand prop hangs off: a HumanBodyBones name, or a ModelSocketData path from
 * the costume root (`Transform.Find`, so another costume's path finds nothing). */
function findItemParent(modelScene: THREE.Object3D, item: CharacterItemState): THREE.Object3D | null {
  if (item.socketPath) {
    let node: THREE.Object3D | undefined = modelScene.children.find((c) => c.name.startsWith("3d_costume_"));
    for (const name of item.socketPath.split("/")) {
      node = node?.children.find((c) => c.name === name);
    }
    return node ?? null;
  }
  const suffix = item.bone ? HUMAN_BONE_SUFFIX[item.bone] : undefined;
  if (!suffix) return null;
  // the body rig's `<Chr><Var>_Reference` (the face rig's bones have no variant prefix)
  let reference: THREE.Object3D | null = null;
  modelScene.traverse((n) => {
    if (!reference && n.name.endsWith("_Reference")) reference = n;
  });
  if (!reference) return null;
  const prefix = (reference as THREE.Object3D).name.slice(0, -"Reference".length);
  return (reference as THREE.Object3D).getObjectByName(`${prefix}${suffix}`) ?? null;
}

/** SetParent(bone, false) + localPosition / localEulerAngles / localScale, in glTF's mirrored
 * frame like the costume GLBs: position (-x, y, z), rotation (x, -y, -z, w). Quaternion.Euler
 * applies z, then x, then y: three's "YXZ" order. */
function setUnityLocalTransform(
  obj: THREE.Object3D,
  position: [number, number, number],
  euler: [number, number, number],
  scale: [number, number, number]
): void {
  const d = THREE.MathUtils.degToRad;
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(d(euler[0]), d(euler[1]), d(euler[2]), "YXZ"));
  obj.position.set(-position[0], position[1], position[2]);
  obj.quaternion.set(q.x, -q.y, -q.z, q.w);
  obj.scale.set(scale[0], scale[1], scale[2]);
}

const gltfCache = new Map<string, Promise<any>>();
const textureCache = new Map<string, THREE.Texture>();
const texturePromiseCache = new Map<string, Promise<THREE.Texture>>();
const emotionDataCache = new Map<string, Promise<EmotionData | null>>();
const toonParamsCache = new Map<string, Promise<Record<string, ToonMaterialParams>>>();
const audioWarmCache = new Map<string, Promise<void>>();
const warmedAssetKeys = new Set<string>();

/**
 * Scene lighting for the game's toon shader, from the story player's own scene (level9 in the
 * app's data.unity3d): `StoryScene.directionalLight` is a directional light with colour (1, 1, 1),
 * intensity 1 and rotation (0, 0, 0), i.e. shining along +z, the way the story camera looks.
 * `[ライト回転]` / `[ライト光源色変更]` change it per line (not used in episode 1, not built yet).
 * Ambient is the scene's skybox probe; the toon shader only uses it as a floor under the light
 * colour (max(sRGB(SH), 0.1)), so with this light it has no effect. Its constant term here is the
 * stored probe's L0 - L2(m=0) per channel (unverified packing, irrelevant at light 1).
 */
const STORY_LIGHTING = {
  lightEulerUnity: [0, 0, 0] as [number, number, number],
  color: [1, 1, 1] as [number, number, number],
  ambientSH: [0.1014, 0.104, 0.0928] as [number, number, number],
};

/** For a character without emotion data: the face keeps its rest shapes. */
const NO_EMOTION_DATA: EmotionData = {
  AvatarName: "", TransitionTime: 0, BlinkData: null, LipSyncData: [], LipABData: [], Emotions: [],
};
/**
 * The game gates its AB mouth flap on CRI's voice analysis returning any vowel energy; the reader
 * gates on its own loudness estimate (AudioMixer.getLipSync level, 0 = silent). UNKNOWN: the
 * threshold is ours, not the game's.
 */
const VOICE_AUDIBLE_LEVEL = 0.08;

const sharedGltfLoader = new GLTFLoader();

/**
 * A costume GLB: its ASTC version (`<id>_astc.glb`, the game's own compressed textures; astcSupport.ts)
 * where WebGL takes ASTC, else, or if that fails (not exported, a texture that won't load), the plain one.
 */
function loadCostumeGltfCached(loader: GLTFLoader, glbUrl: string): Promise<any> {
  if (!astcSupported() || noAstcVersion.has(glbUrl)) return loadGltfCached(loader, glbUrl);
  loader.setKTX2Loader(costumeKtx2Loader());
  const astcUrl = glbUrl.replace(/\.glb(\?|$)/, "_astc.glb$1"); // same directory, so the same ?v=
  return loadGltfCached(loader, astcUrl).catch((e) => {
    noAstcVersion.add(glbUrl); // don't ask again (loadGltfCached forgets failures so they can retry)
    if (!String(e).includes("404")) console.warn(`[stage] ${astcUrl} failed, using the plain GLB`, e);
    return loadGltfCached(loader, glbUrl);
  });
}
/** Costume GLBs whose ASTC version is missing or failed. */
const noAstcVersion = new Set<string>();
const sharedTexLoader = new THREE.TextureLoader();

/** Game material values for a costume GLB (`<name>_materials.json` beside it); empty if absent. */
function loadToonParamsCached(glbUrl: string): Promise<Record<string, ToonMaterialParams>> {
  const url = glbUrl.replace(/\.glb(\?|$)/, "_materials.json$1"); // keeps the GLB's ?v= (same directory)
  let p = toonParamsCache.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.json() : { materials: {} }))
      .then((d) => d.materials || {})
      .catch(() => ({}));
    toonParamsCache.set(url, p);
  }
  return p;
}

function loadGltfCached(loader: GLTFLoader, url: string): Promise<any> {
  let p = gltfCache.get(url);
  if (!p) {
    gltfInflight++;
    p = new Promise((resolve, reject) => {
      loader.load(url, resolve, undefined, reject);
    });
    p.finally(() => gltfInflight--).catch(() => {});
    gltfCache.set(url, p);
    // Forget failed loads so a later request can retry (callers still see the rejection).
    p.catch(() => gltfCache.delete(url));
  }
  return p;
}

function loadTextureCached(
  loader: THREE.TextureLoader,
  url: string,
  flipY = false
): THREE.Texture {
  const key = `${url}::${flipY}`;
  let tex = textureCache.get(key);
  if (!tex) {
    let resolvePromise!: (t: THREE.Texture) => void;
    const p = new Promise<THREE.Texture>((resolve) => {
      resolvePromise = resolve;
    });
    tex = loader.load(
      url,
      (loaded) => resolvePromise(loaded),
      undefined,
      () => resolvePromise(tex!)
    );
    tex.flipY = flipY;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    textureCache.set(key, tex);
    texturePromiseCache.set(key, p);
  }
  return tex;
}

function prewarmTextureAsync(url: string, flipY = false): Promise<THREE.Texture> {
  const key = `${url}::${flipY}`;
  loadTextureCached(sharedTexLoader, url, flipY);
  return texturePromiseCache.get(key) ?? Promise.resolve(textureCache.get(key)!);
}

/** A character's Tecotec.EmotionData (`3d/emotions/emotion_<name>.json`); null if missing. */
function loadEmotionDataCached(url: string): Promise<EmotionData | null> {
  let p = emotionDataCache.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? (r.json() as Promise<EmotionData>) : null))
      .catch(() => null);
    emotionDataCache.set(url, p);
  }
  return p;
}

function prewarmAudioAsync(url: string): Promise<void> {
  let p = audioWarmCache.get(url);
  if (!p) {
    p = fetch(url, { cache: "force-cache" })
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then(() => {})
      .catch(() => {
        audioWarmCache.delete(url);
      });
    audioWarmCache.set(url, p);
  }
  return p;
}

export async function prewarmCharacterAsset(c: ManifestCharacterAsset): Promise<void> {
  await Promise.all([
    loadCostumeGltfCached(sharedGltfLoader, c.glbUrl).catch(() => null),
    c.emotionDataUrl ? loadEmotionDataCached(c.emotionDataUrl) : Promise.resolve(),
    loadToonParamsCached(c.glbUrl),
    c.eyeHighlightUrl ? prewarmTextureAsync(c.eyeHighlightUrl, false) : Promise.resolve(),
  ]);
}

export async function prewarmPropAsset(p: ManifestPropAsset): Promise<void> {
  await Promise.all([
    ...p.glbUrls.map((u) => loadGltfCached(sharedGltfLoader, u).catch(() => null)),
    ...p.textureUrls.map((u) => prewarmTextureAsync(u, false)),
  ]);
}

export function prewarmEpisodeCast(
  characters?: ManifestCharacterAsset[],
  initialBackgroundUrl?: string | null
): void {
  if (initialBackgroundUrl) {
    void prewarmTextureAsync(initialBackgroundUrl, true);
  }
  for (const c of characters ?? []) {
    void prewarmCharacterAsset(c);
  }
}

export interface PreloadProgress {
  loaded: number;
  total: number;
  tier: "idle" | "backbone" | "lookahead" | "episode" | "done";
}

interface PreloadTask {
  key: string;
  tier: "backbone" | "lookahead" | "episode";
  yieldMs?: number;
  run: () => Promise<void>;
}

/**
 * Order manifest entries relative to `anchorTurnIndex` without scanning `turns[]`:
 * upcoming items (`firstTurnIndex >= anchorTurnIndex`) in ascending order first,
 * followed by earlier items (`firstTurnIndex < anchorTurnIndex`) for backward scrubbing.
 */
function orderFromTurn<T extends { firstTurnIndex: number }>(
  items: T[],
  anchorTurnIndex: number
): T[] {
  const ahead: T[] = [];
  const behind: T[] = [];
  for (const item of items) {
    if (item.firstTurnIndex >= anchorTurnIndex) {
      ahead.push(item);
    } else {
      behind.push(item);
    }
  }
  ahead.sort((a, b) => a.firstTurnIndex - b.firstTurnIndex);
  behind.sort((a, b) => b.firstTurnIndex - a.firstTurnIndex);
  return [...ahead, ...behind];
}

/**
 * Build & run a tiered priority preloader from compile-time `scenario.assetManifest`.
 * Returns a cancellation function that aborts queued tasks when the user jumps lines or switches episodes.
 */
export function startTieredEpisodePreloader(
  scenario: ScenarioData,
  anchorTurnIndex: number,
  mode: PrefetchMode,
  enable3D: boolean,
  onProgress?: (progress: PreloadProgress) => void,
  /** decodes an upcoming BGM ahead of its cue (AudioMixer.prefetchBgm) */
  prefetchBgm: (url: string) => Promise<void> = prewarmAudioAsync
): () => void {
  const manifest: AssetManifest | undefined = scenario.assetManifest;
  if (!manifest || mode === "off") {
    onProgress?.({ loaded: 0, total: 0, tier: "idle" });
    return () => {};
  }

  let cancelled = false;
  const tasks: PreloadTask[] = [];
  const seenKeys = new Set<string>();

  const enqueue = (
    key: string,
    tier: "backbone" | "lookahead" | "episode",
    run: () => Promise<void>,
    yieldMs = 0
  ) => {
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    tasks.push({ key, tier, yieldMs, run });
  };

  // --- Tier 1: Episode Cast & Scene Backbone ---
  // In "all" mode, warm every character, background, and prop in the episode.
  // In "next1" / "next5" mode, only warm characters, backgrounds, and props used in the lookahead window.
  const lookaheadTurns = mode === "next1" ? 1 : mode === "next5" ? 5 : 12;
  const maxLookaheadIdx = anchorTurnIndex + lookaheadTurns;
  const sliceEnd = Math.min(scenario.turns.length, maxLookaheadIdx + 1);

  if (mode === "all") {
    if (enable3D) {
      for (const c of orderFromTurn(manifest.characters, anchorTurnIndex)) {
        enqueue(`char:${c.costumeId}`, "backbone", () => prewarmCharacterAsset(c));
      }
    }
    for (const bg of orderFromTurn(manifest.backgrounds, anchorTurnIndex)) {
      enqueue(`bg:${bg.url}`, "backbone", async () => {
        await prewarmTextureAsync(bg.url, true);
      });
    }
    if (enable3D) {
      for (const p of orderFromTurn(manifest.props, anchorTurnIndex)) {
        enqueue(`prop:${p.id}`, "backbone", () => prewarmPropAsset(p));
      }
    }
  } else {
    const charByCostume = new Map(manifest.characters.map((c) => [c.costumeId, c]));
    const propById = new Map(manifest.props.map((p) => [p.id, p]));
    for (let i = anchorTurnIndex; i < sliceEnd; i++) {
      const t = scenario.turns[i];
      if (!t) continue;
      if (t.stateBefore.background.url) {
        const bgUrl = t.stateBefore.background.url;
        enqueue(`bg:${bgUrl}`, "backbone", async () => {
          await prewarmTextureAsync(bgUrl, true);
        });
      }
      if (enable3D) {
        for (const c of Object.values(t.stateBefore.characters)) {
          const entry = charByCostume.get(c.costumeId);
          if (entry) {
            enqueue(`char:${entry.costumeId}`, "backbone", () => prewarmCharacterAsset(entry));
          }
        }
        const handProps = Object.values(t.stateBefore.characters).flatMap((c) => Object.values(c.items ?? {}));
        for (const p of [...Object.values(t.stateBefore.props), ...handProps]) {
          const entry = propById.get(p.id);
          if (entry) {
            enqueue(`prop:${entry.id}`, "backbone", () => prewarmPropAsset(entry));
          }
        }
      }
      for (const ev of [...t.preEvents, ...t.intraEvents]) {
        if (ev.background?.url) {
          const bgUrl = String(ev.background.url);
          enqueue(`bg:${bgUrl}`, "backbone", async () => {
            await prewarmTextureAsync(bgUrl, true);
          });
        }
        if (enable3D && ev.characterState?.costumeId) {
          const entry = charByCostume.get(ev.characterState.costumeId);
          if (entry) {
            enqueue(`char:${entry.costumeId}`, "backbone", () => prewarmCharacterAsset(entry));
          }
        }
        const heldProp = enable3D && ev.type === "char_item" && ev.id ? propById.get(ev.id) : undefined;
        if (heldProp) enqueue(`prop:${heldProp.id}`, "backbone", () => prewarmPropAsset(heldProp));
      }
    }
  }

  // --- Tier 2: Immediate Sliding Lookahead Window (N .. N + lookaheadTurns) ---
  for (const v of manifest.audio.voices) {
    if (v.firstTurnIndex >= anchorTurnIndex && v.firstTurnIndex <= maxLookaheadIdx) {
      enqueue(`voice:${v.url}`, "lookahead", () => prewarmAudioAsync(v.url));
    }
  }
  if (enable3D) {
    for (const m of manifest.motions) {
      if (m.firstTurnIndex >= anchorTurnIndex && m.firstTurnIndex <= maxLookaheadIdx) {
        enqueue(`mot:${m.url}`, "lookahead", async () => {
          await loadGltfCached(sharedGltfLoader, m.url).catch(() => null);
        });
      }
    }
  }
  for (const b of manifest.audio.bgm) {
    if (b.firstTurnIndex >= anchorTurnIndex && b.firstTurnIndex <= maxLookaheadIdx) {
      enqueue(`bgm:${b.url}`, "lookahead", () => prefetchBgm(b.url));
    }
  }
  for (const s of manifest.audio.se) {
    if (s.firstTurnIndex >= anchorTurnIndex && s.firstTurnIndex <= maxLookaheadIdx) {
      enqueue(`se:${s.url}`, "lookahead", () => prewarmAudioAsync(s.url));
    }
  }

  // Also ensure any reused motion/voice/BGM/SE referenced directly by turns[anchorTurnIndex .. maxLookaheadIdx]
  // (whose firstTurnIndex was earlier in the episode) is in Tier 2 lookahead:
  for (let i = anchorTurnIndex; i < sliceEnd; i++) {
    const t = scenario.turns[i];
    if (!t) continue;
    if (t.voiceUrl) {
      enqueue(`voice:${t.voiceUrl}`, "lookahead", () => prewarmAudioAsync(t.voiceUrl!));
    }
    if (t.stateBefore.audio.bgmUrl) {
      const bUrl = t.stateBefore.audio.bgmUrl;
      enqueue(`bgm:${bUrl}`, "lookahead", () => prefetchBgm(bUrl));
    }
    if (enable3D) {
      for (const c of Object.values(t.stateBefore.characters)) {
        if (c.motionUrl) {
          enqueue(`mot:${c.motionUrl}`, "lookahead", async () => {
            await loadGltfCached(sharedGltfLoader, c.motionUrl).catch(() => null);
          });
        }
      }
      for (const ev of [...t.preEvents, ...t.intraEvents]) {
        if (ev.motionUrl) {
          const mUrl = String(ev.motionUrl);
          enqueue(`mot:${mUrl}`, "lookahead", async () => {
            await loadGltfCached(sharedGltfLoader, mUrl).catch(() => null);
          });
        }
      }
    }
    for (const ev of [...t.preEvents, ...t.intraEvents]) {
      if (ev.seUrl) {
        const sUrl = String(ev.seUrl);
        enqueue(`se:${sUrl}`, "lookahead", () => prewarmAudioAsync(sUrl));
      }
    }
  }

  // --- Tier 3: Idle Full-Episode Drain (only when the user explicitly selects "all") ---
  if (mode === "all") {
    const yieldMs = 10;
    for (const b of orderFromTurn(manifest.audio.bgm, anchorTurnIndex)) {
      enqueue(`bgm:${b.url}`, "episode", () => prewarmAudioAsync(b.url), yieldMs);
    }
    for (const s of orderFromTurn(manifest.audio.se, anchorTurnIndex)) {
      enqueue(`se:${s.url}`, "episode", () => prewarmAudioAsync(s.url), yieldMs);
    }
    for (const v of orderFromTurn(manifest.audio.voices, anchorTurnIndex)) {
      enqueue(`voice:${v.url}`, "episode", () => prewarmAudioAsync(v.url), yieldMs);
    }
    if (enable3D) {
      for (const m of orderFromTurn(manifest.motions, anchorTurnIndex)) {
        enqueue(
          `mot:${m.url}`,
          "episode",
          async () => {
            await loadGltfCached(sharedGltfLoader, m.url).catch(() => null);
          },
          yieldMs
        );
      }
    }
  }

  const total = tasks.length;
  let loaded = 0;

  // Fast-forward tasks that have already completed in previous runs
  const pendingTasks: PreloadTask[] = [];
  for (const t of tasks) {
    if (warmedAssetKeys.has(t.key)) {
      loaded++;
    } else {
      pendingTasks.push(t);
    }
  }

  const report = (tier: PreloadProgress["tier"]) => {
    if (!cancelled) {
      onProgress?.({ loaded, total, tier: loaded >= total ? "done" : tier });
    }
  };

  if (pendingTasks.length === 0) {
    report("done");
    return () => {
      cancelled = true;
    };
  }

  report(pendingTasks[0].tier);

  let cursor = 0;
  const maxConcurrency = mode === "all" ? 6 : mode === "next5" ? 3 : 2;

  const worker = async () => {
    while (!cancelled) {
      const idx = cursor++;
      if (idx >= pendingTasks.length) break;
      const task = pendingTasks[idx];
      report(task.tier);
      try {
        await task.run();
        warmedAssetKeys.add(task.key);
      } catch {
        // ignore individual asset prewarm errors
      }
      loaded++;
      report(task.tier);
      if (!cancelled && task.yieldMs && task.yieldMs > 0) {
        await new Promise((r) => window.setTimeout(r, task.yieldMs));
      }
    }
  };

  // Delay background workers slightly (120ms) so Tier 0 active turn claims first connections
  const startTimer = window.setTimeout(() => {
    if (cancelled) return;
    const workers = Array.from(
      { length: Math.min(maxConcurrency, pendingTasks.length) },
      () => worker()
    );
    void Promise.all(workers).then(() => {
      report("done");
    });
  }, 120);

  return () => {
    cancelled = true;
    window.clearTimeout(startTimer);
  };
}

interface PausableTimer {
  remainingMs: number;
  armedAt: number | null;
  id: number | null;
  fn: () => void;
  done: boolean;
}

function assetBasename(url: string | null | undefined, fallback: string): string {
  if (!url) return fallback;
  const clean = url.split("?")[0];
  const parts = clean.split("/");
  return parts[parts.length - 1] || fallback;
}

export const StageCanvas: React.FC<StageCanvasProps> = ({
  turn,
  cameraMode,
  enable3D,
  resolution = "auto",
  paused = false,
  obscured = false,
  audioMixer,
  onAdvance,
  onStageReady,
  onLoadProgress,
  diagnosticsRef,
}) => {
  const onStageReadyRef = useRef(onStageReady);
  onStageReadyRef.current = onStageReady;
  const onLoadProgressRef = useRef(onLoadProgress);
  onLoadProgressRef.current = onLoadProgress;
  const mountRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const [ripples, setRipples] = useState<Array<{ id: number; x: number; y: number }>>([]);
  const [inView, setInView] = useState(true);
  const stagePaused = Boolean(paused);
  const stagePausedRef = useRef(stagePaused);
  stagePausedRef.current = stagePaused;
  // Scrolled out of view or covered: nothing to draw, but the timeline keeps pace with the voice.
  const skipRenderRef = useRef(false);
  skipRenderRef.current = obscured || !inView;
  // Virtual stage clock (seconds): advances only while the stage is unpaused, so camera pans,
  // character walks, blink/lip timers, and skeletal animations freeze cleanly when the tab is
  // hidden and resume without a dt catch-up jump (matching Cleista's live2d.js & effect-clock.js).
  const stageNowSecRef = useRef(0);
  const wakeLoopRef = useRef<(() => void) | null>(null);
  const renderOnceRef = useRef<(() => void) | null>(null);
  const intraTimersRef = useRef<PausableTimer[]>([]);
  const firstGateDoneRef = useRef(false);

  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const bgMeshRef = useRef<THREE.Mesh | null>(null);
  const bgMatRef = useRef<THREE.MeshBasicMaterial | null>(null);
  const currentBgUrlRef = useRef<string | null>(null);
  const dirLightRef = useRef<THREE.DirectionalLight | null>(null);

  const charactersRef = useRef<Map<string, LoadedCharacter>>(new Map());
  // Index of the turn shown before this one, to tell reading in order from a jump.
  const prevTurnIndexRef = useRef<number | null>(null);
  // キャラ移動 with a duration: characters walking to a new spot (Three.js coordinates)
  const charMovesRef = useRef(
    new Map<string, { from: THREE.Vector3; to: THREE.Vector3; start: number; dur: number }>()
  );
  // 暗転 / ブラックアウト / 円 fades: a full-stage colour overlay
  const fadeRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef<Map<string, LoadedProp>>(new Map());
  const gltfLoaderRef = useRef(new GLTFLoader());
  const texLoaderRef = useRef(new THREE.TextureLoader());

  // Smooth camera & background interpolation state
  const camFromPosRef = useRef(new THREE.Vector3(0, 0, 10));
  const camToPosRef = useRef(new THREE.Vector3(0, 0, 10));
  const camFromQuatRef = useRef(new THREE.Quaternion());
  const camToQuatRef = useRef(new THREE.Quaternion());
  const camAnimStartRef = useRef(0);
  const camAnimDurRef = useRef(0);
  // [カメラズーム] field-of-view tween (CameraZoomCommand.DoZoom -> Camera.DOFieldOfView)
  const camFovRef = useRef({ from: STORY_CAMERA_FOV, to: STORY_CAMERA_FOV, start: 0, dur: 0, linear: false });

  const bgFromPosRef = useRef(new THREE.Vector3(0, 0, -50));
  const bgToPosRef = useRef(new THREE.Vector3(0, 0, -50));
  const bgAnimStartRef = useRef(0);
  const bgAnimDurRef = useRef(0);

  const activeSpeakerJpRef = useRef<string>("");
  const cameraModeRef = useRef<"adv" | "orbit">(cameraMode);
  cameraModeRef.current = cameraMode;
  activeSpeakerJpRef.current = turn.speakerJp;

  // Initialize Three.js WebGL scene
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b0e14);
    sceneRef.current = scene;
    currentBgUrlRef.current = null;
    charactersRef.current.clear();
    propsRef.current.clear();

    // Field of view and clip planes from the game's StoryCamera prefab (resources.assets): fov 10,
    // near 0.3, far 1000 ([カメラズーム] tweens the fov, applyCameraFov). The
    // near plane matters: some shots put the camera inside a character's head (104-ep7-part1
    // line 34 sits in Kosuzu's), which the game clips away.
    const camera = new THREE.PerspectiveCamera(
      STORY_CAMERA_FOV,
      container.clientWidth / Math.max(1, container.clientHeight),
      0.3,
      1000
    );
    camera.position.set(0, 0.1, 7.2);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      // the toon materials use stencil like the game (brows and eyes show through the fringe)
      stencil: true,
      powerPreference: "high-performance",
    });
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    rendererRef.current = renderer;
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.target.set(0, 0.1, -2);
    controls.enabled = cameraModeRef.current === "orbit";
    controlsRef.current = controls;

    // Lighting for the game's toon shader (the costumes from scripts/export_costume.py)
    setToonLighting(STORY_LIGHTING);
    // Lighting for the older costume GLBs and the props
    const ambient = new THREE.AmbientLight(0xffffff, 1.15);
    scene.add(ambient);
    const dirLight = new THREE.DirectionalLight(0xfffaf0, 1.1);
    dirLight.position.set(2, 5, 4);
    scene.add(dirLight);
    dirLightRef.current = dirLight;

    // 2D-in-3D background: the game's SpriteRenderer (StoryModelSpace.SetBackgroundSprite), a unit
    // quad scaled to the sprite's size (pixels / pixels-per-unit) times the command's scale
    const bgGeo = new THREE.PlaneGeometry(1, 1);
    const bgMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      transparent: true,
      alphaTest: 0.02,
      depthWrite: true,
      depthTest: true,
    });
    const bgMesh = new THREE.Mesh(bgGeo, bgMat);
    bgMesh.position.set(0, 0, -50);
    bgMesh.renderOrder = 0;
    scene.add(bgMesh);
    bgMeshRef.current = bgMesh;
    bgMatRef.current = bgMat;

    const clock = new THREE.Clock();
    let frameId = 0;
    let resetDeltaOnNextFrame = false;

    const renderFrame = (dt: number) => {
      stageNowSecRef.current += dt;
      const now = stageNowSecRef.current;
      setToonTime(now);

      // [カメラズーム] field-of-view tween
      const fovTween = camFovRef.current;
      if (camera.fov !== fovTween.to) {
        const k = fovTween.dur <= 0.001 ? 1 : Math.min(1, (now - fovTween.start) / fovTween.dur);
        const eased = fovTween.linear ? k : 1 - (1 - k) * (1 - k); // DOTween OutQuad
        camera.fov = k >= 1 ? fovTween.to : fovTween.from + (fovTween.to - fovTween.from) * eased;
        camera.updateProjectionMatrix();
      }

      // Update camera interpolation in ADV mode
      if (cameraModeRef.current === "adv") {
        const dur = camAnimDurRef.current;
        if (dur <= 0.001) {
          camera.position.copy(camToPosRef.current);
          camera.quaternion.copy(camToQuatRef.current);
        } else {
          const t = Math.min(1, (now - camAnimStartRef.current) / dur);
          const eased = t * t * (3 - 2 * t);
          camera.position.lerpVectors(camFromPosRef.current, camToPosRef.current, eased);
          camera.quaternion.slerpQuaternions(camFromQuatRef.current, camToQuatRef.current, eased);
        }
      } else if (controlsRef.current) {
        controlsRef.current.update();
      }

      // Update background plane position interpolation
      if (bgMeshRef.current) {
        const bDur = bgAnimDurRef.current;
        if (bDur <= 0.001) {
          bgMeshRef.current.position.copy(bgToPosRef.current);
        } else {
          const t = Math.min(1, (now - bgAnimStartRef.current) / bDur);
          const eased = t * t * (3 - 2 * t);
          bgMeshRef.current.position.lerpVectors(bgFromPosRef.current, bgToPosRef.current, eased);
        }
      }

      // Characters walking (キャラ移動 with a duration)
      for (const [name, move] of charMovesRef.current) {
        const c = charactersRef.current.get(name);
        if (!c) continue;
        const t = Math.min(1, (now - move.start) / move.dur);
        c.rootGroup.position.lerpVectors(move.from, move.to, t * t * (3 - 2 * t));
        if (t >= 1) charMovesRef.current.delete(name);
      }

      // Update character skeletal animations, humanoid look-at, facial morphs, and voice lip-sync
      const lip = audioMixer.getLipSync();
      const speaker = activeSpeakerJpRef.current;
      for (const char of charactersRef.current.values()) {
        char.lookAt.restore();
        updateStoryMotion(char, dt);
        char.lookAt.apply(dt);
        char.subBones?.();
        char.copyFaceBones?.();
        // The game's lip-sync callback fires PlayABLip while the voice analysis hears anything
        if (char.name === speaker && lip.level > VOICE_AUDIBLE_LEVEL) char.emotion.voiceActive();
        char.emotion.update(dt);
        char.flush.update(dt);
      }

      if (!skipRenderRef.current) renderer.render(scene, camera);
    };

    // frame timings for the diagnostics panel: a frame's work is renderFrame on the main thread
    const frameStats = new FrameStats();
    let drawn = 0;
    const animate = () => {
      if (stagePausedRef.current) {
        frameId = 0;
        resetDeltaOnNextFrame = true;
        return;
      }
      frameId = requestAnimationFrame(animate);
      const rawDelta = clock.getDelta();
      const dt = resetDeltaOnNextFrame ? 0 : Math.min(rawDelta, 0.1);
      resetDeltaOnNextFrame = false;
      const t0 = performance.now();
      renderFrame(dt);
      const t1 = performance.now();
      if (skipRenderRef.current) {
        frameStats.gap(); // nothing drawn (covered or scrolled away)
      } else {
        drawn++;
        if (dt === 0) frameStats.gap(); // the first frame after a pause starts a new interval
        else frameStats.record(t1, t1 - t0);
      }
    };

    let device: DeviceInfo | null = null;
    if (diagnosticsRef) {
      diagnosticsRef.current = () => {
        device ??= deviceInfo(renderer);
        // one pass over every material: each character's (whether it has ASTC textures), then the rest
        const textures = new Set<THREE.Texture>();
        const seen = new Set<THREE.Object3D>();
        let astcCharacters = 0;
        for (const c of charactersRef.current.values()) {
          let astc = false;
          c.modelScene.traverse((o) => {
            seen.add(o);
            for (const m of objectMaterials(o)) {
              for (const t of materialTextures(m)) {
                textures.add(t);
                if ((t as THREE.CompressedTexture).isCompressedTexture) astc = true;
              }
            }
          });
          if (astc) astcCharacters++;
        }
        scene.traverse((o) => {
          if (!seen.has(o)) for (const m of objectMaterials(o)) for (const t of materialTextures(m)) textures.add(t);
        });
        const canvas = renderer.domElement;
        return {
          device,
          frames: frameStats.summary(),
          drawn,
          characters: charactersRef.current.size,
          astcCharacters,
          props: propsRef.current.size,
          textureMB: texturesBytes(textures) / 1e6,
          geometries: renderer.info.memory.geometries,
          textures: renderer.info.memory.textures,
          drawCalls: renderer.info.render.calls,
          canvas: { width: canvas.width, height: canvas.height, pixelRatio: renderer.getPixelRatio() },
          downloads: gltfInflight,
        };
      };
    }

    wakeLoopRef.current = () => {
      if (!stagePausedRef.current && frameId === 0) {
        resetDeltaOnNextFrame = true;
        clock.getDelta();
        frameId = requestAnimationFrame(animate);
      }
    };
    renderOnceRef.current = () => {
      renderFrame(0);
    };

    animate();

    const handleResize = () => {
      if (!container || !cameraRef.current) return;
      const w = container.clientWidth;
      const h = Math.max(1, container.clientHeight);
      cameraRef.current.aspect = w / h;
      cameraRef.current.updateProjectionMatrix();
      renderer.setSize(w, h);
    };

    const resizeObs = new ResizeObserver(handleResize);
    resizeObs.observe(container);

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setInView(entry.isIntersecting && entry.intersectionRatio >= 0.05);
        }
      },
      { threshold: [0, 0.05, 0.25] }
    );
    io.observe(container);

    return () => {
      if (frameId !== 0) cancelAnimationFrame(frameId);
      wakeLoopRef.current = null;
      renderOnceRef.current = null;
      if (diagnosticsRef) diagnosticsRef.current = null;
      io.disconnect();
      resizeObs.disconnect();
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [audioMixer]);

  // Pause / resume virtual stage clock, active mid-line timers, and fade animations
  // when the tab is hidden (the audio pauses with them).
  useEffect(() => {
    const now = performance.now();
    if (stagePaused) {
      for (const task of intraTimersRef.current) {
        if (!task.done && task.id !== null) {
          window.clearTimeout(task.id);
          task.id = null;
          if (task.armedAt !== null) {
            task.remainingMs = Math.max(0, task.remainingMs - (now - task.armedAt));
          }
          task.armedAt = null;
        }
      }
      fadeRef.current?.getAnimations?.().forEach((anim) => anim.pause());
    } else {
      for (const task of intraTimersRef.current) {
        if (!task.done && task.id === null) {
          task.armedAt = now;
          task.id = window.setTimeout(() => {
            task.done = true;
            task.id = null;
            task.fn();
          }, task.remainingMs);
        }
      }
      fadeRef.current?.getAnimations?.().forEach((anim) => anim.play());
      wakeLoopRef.current?.();
    }
  }, [stagePaused]);

  // Apply 3D resolution pixel ratio changes
  useEffect(() => {
    const renderer = rendererRef.current;
    const container = mountRef.current;
    if (!renderer || !container) return;
    const dpr = window.devicePixelRatio || 1;
    const ratioMap: Record<StageResolution, number> = {
      auto: Math.min(dpr, 2),
      low: 0.75,
      medium: 1.0,
      high: 1.5,
      ultra: Math.min(dpr * 1.5, 2.5),
    };
    renderer.setPixelRatio(ratioMap[resolution] ?? Math.min(dpr, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
  }, [resolution]);

  // Toggle OrbitControls when cameraMode changes
  useEffect(() => {
    if (!controlsRef.current || !cameraRef.current) return;
    controlsRef.current.enabled = cameraMode === "orbit";
    if (cameraMode === "orbit") {
      controlsRef.current.target.set(
        camToPosRef.current.x,
        camToPosRef.current.y,
        2.0
      );
      controlsRef.current.update();
    }
  }, [cameraMode]);

  // How a motion starts, from its command (snapshot or event): `startsNow` = the command runs on
  // screen now; otherwise the motion was already running (a jump) and resumes in its loop.
  const motionStartFor = (
    src: {
      motionPlayType?: number | null;
      motionImmediate?: boolean;
      immediate?: boolean;
      motionNormalizedTime?: number | null;
      motionBreathing?: number | null;
    },
    startsNow: boolean
  ): StoryMotionStart => {
    const breathing = src.motionBreathing ?? DEFAULT_BREATHING_WEIGHT;
    if (!startsNow) return { state: "loop", blend: true, breathing };
    const immediate = Boolean(src.motionImmediate ?? src.immediate);
    return {
      state: playTypeToState(src.motionPlayType ?? 2),
      blend: !immediate,
      normalizedTime: immediate ? src.motionNormalizedTime ?? undefined : undefined,
      breathing,
    };
  };

  // Apply a motion to a loaded character. `startKey` names the script command that started it
  // (`motionCmd`), so the same motion started again is told apart from one still running.
  const applyCharacterMotion = async (
    char: LoadedCharacter,
    motionId: string,
    motionUrl: string | null,
    startKey: string,
    start: StoryMotionStart
  ) => {
    if (!motionUrl || char.requestedMotion === startKey) return;
    char.requestedMotion = startKey;
    try {
      let clipsPromise = char.motionClips.get(motionId);
      if (!clipsPromise) {
        clipsPromise = loadGltfCached(gltfLoaderRef.current, motionUrl).then((gltf) =>
          retargetMotionClips(gltf.scene, storyMotionClipList(gltf.animations || [], motionId), char.modelScene)
        );
        char.motionClips.set(motionId, clipsPromise);
      }
      const clips = await clipsPromise;
      if (char.requestedMotion !== startKey) return; // a newer motion was requested meanwhile
      // The bones still carry last frame's look-at; freeze the animated pose, not that.
      char.lookAt.restore();
      playStoryMotion(char, clips, motionId, start);
      char.appliedMotion = startKey;
    } catch (e) {
      // Fall back to what's actually playing, so a later request retries this motion.
      char.motionClips.delete(motionId);
      if (char.requestedMotion === startKey) char.requestedMotion = char.appliedMotion;
      console.warn(`[StageCanvas] Motion load failed for ${motionId}:`, e);
    }
  };

  // [キャラ表情変更]: `transitionSec` from the command (-1 = the data's TransitionTime); a
  // snapshot (jumping to a line) applies at once, like the game skipping a line
  const applyCharacterEmotion = (char: LoadedCharacter, emotionId: string, useTransition: boolean, transitionSec = -1) => {
    if (char.currentEmotion === emotionId) return;
    char.currentEmotion = emotionId;
    char.emotion.play(emotionId, useTransition, transitionSec);
  };

  // Helper to update camera transform target
  const setCameraTarget = (
    pos: [number, number, number],
    rot: [number, number, number],
    durationSec: number
  ) => {
    if (!cameraRef.current) return;
    const now = stageNowSecRef.current;
    camFromPosRef.current.copy(cameraRef.current.position);
    camFromQuatRef.current.copy(cameraRef.current.quaternion);

    // Convert Unity (x, y, z) -> Three.js (x, y, -z)
    camToPosRef.current.set(pos[0], pos[1], -pos[2]);
    const euler = new THREE.Euler(
      THREE.MathUtils.degToRad(-rot[0]),
      THREE.MathUtils.degToRad(-rot[1]),
      THREE.MathUtils.degToRad(rot[2]),
      "YXZ"
    );
    camToQuatRef.current.setFromEuler(euler);
    camAnimStartRef.current = now;
    camAnimDurRef.current = durationSec;
    if (durationSec <= 0.001) {
      cameraRef.current.position.copy(camToPosRef.current);
      cameraRef.current.quaternion.copy(camToQuatRef.current);
    }
  };

  // Set the story camera's field of view, at once or over `durationSec` ([カメラズーム]: OutQuad
  // unless the command asks for linear)
  const applyCameraFov = (fov: number, durationSec: number, ease?: string) => {
    const camera = cameraRef.current;
    if (!camera) return;
    const t = camFovRef.current;
    // a line's snapshot already holds the zoom's target: let a zoom still running finish
    if (durationSec <= 0.001 && t.to === fov && stageNowSecRef.current < t.start + t.dur) return;
    camFovRef.current = { from: camera.fov, to: fov, start: stageNowSecRef.current, dur: durationSec, linear: ease === "linear" };
    if (durationSec <= 0.001 && camera.fov !== fov) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
  };

  // Show or clear the fade overlay (暗転 = black, ブラックアウト, 円 wipes drawn as plain fades).
  const applyFade = (fade: StageSnapshot["fade"] | undefined, durationSec: number) => {
    const el = fadeRef.current;
    if (!el || !fade) return;
    el.style.transition = durationSec > 0 ? `opacity ${durationSec}s linear` : "none";
    el.style.backgroundColor = fade.color || "#000000";
    el.style.opacity = fade.active ? "1" : "0";
  };

  // Apply [ライト回転] and [ライト光源色変更] (LightRotateCommand / LightColorCommand -> StoryScene.directionalLight)
  const applyLighting = (lighting: StageSnapshot["lighting"] | undefined) => {
    const rot = lighting?.rotation ?? STORY_LIGHTING.lightEulerUnity;
    const col = lighting?.color ?? STORY_LIGHTING.color;
    setToonLighting({
      lightEulerUnity: rot,
      color: col,
      ambientSH: STORY_LIGHTING.ambientSH,
    });
    if (dirLightRef.current) {
      dirLightRef.current.color.setRGB(col[0], col[1], col[2]);
    }
  };

  const resolveCharEye = (charName: string): THREE.Object3D | null => {
    return charactersRef.current.get(charName)?.lookAt.getEyeBoneTransform() ?? null;
  };

  // Helper to update background quad state
  const applyBackgroundState = (
    bgUrl: string | null,
    pos: [number, number, number],
    scale: [number, number],
    rot: [number, number, number],
    durationSec = 0,
    size: [number, number] = LEGACY_BG_SIZE
  ) => {
    if (!bgMeshRef.current || !bgMatRef.current) return;
    if (bgUrl !== currentBgUrlRef.current || (bgUrl && !bgMatRef.current.map)) {
      currentBgUrlRef.current = bgUrl;
      if (bgUrl) {
        const tex = loadTextureCached(texLoaderRef.current, bgUrl, true);
        bgMatRef.current.map = tex;
        bgMatRef.current.color.setHex(0xffffff);
        bgMatRef.current.needsUpdate = true;
        bgMeshRef.current.visible = true;
      } else {
        bgMatRef.current.map = null;
        bgMeshRef.current.visible = false;
      }
    }
    const now = stageNowSecRef.current;
    bgFromPosRef.current.copy(bgMeshRef.current.position);
    bgToPosRef.current.set(pos[0], pos[1], -pos[2]);
    bgAnimStartRef.current = now;
    bgAnimDurRef.current = durationSec;
    if (durationSec <= 0.001) {
      bgMeshRef.current.position.copy(bgToPosRef.current);
    }
    bgMeshRef.current.scale.set(size[0] * (scale[0] || 1), size[1] * (scale[1] || 1), 1);
    bgMeshRef.current.rotation.set(
      THREE.MathUtils.degToRad(rot[0]),
      THREE.MathUtils.degToRad(-rot[1]),
      THREE.MathUtils.degToRad(rot[2])
    );
  };

  // Ensure a character costume is loaded and updated
  const syncCharacter = async (cState: CharacterState, turnIndex: number, arrivedInOrder: boolean) => {
    if (!sceneRef.current) return;
    let loaded = charactersRef.current.get(cState.name);

    if (!loaded || loaded.costumeId !== cState.costumeId) {
      if (loaded) {
        sceneRef.current.remove(loaded.rootGroup);
        charactersRef.current.delete(cState.name);
      }
      try {
        const [gltf, emotionData, toonParams] = await Promise.all([
          loadCostumeGltfCached(gltfLoaderRef.current, cState.glbUrl),
          loadEmotionDataCached(cState.emotionDataUrl),
          loadToonParamsCached(cState.glbUrl),
        ]);

        // Process materials on the GLTF scene once
        const modelScene = gltf.scene as THREE.Object3D;
        if (!modelScene.userData.__toonProcessed && isGameCostume(modelScene)) {
          modelScene.userData.__toonProcessed = true;
          restHipsHeight(modelScene);
          createSubBoneController(modelScene); // records the helper bones' rest pose, before any motion
          // Shared, so a second sync of the same costume (React StrictMode mounts twice) waits
          // for the textures too instead of using a half-prepared model.
          modelScene.userData.__toonReady = prepareGameCostume(
            modelScene,
            (index) => gltf.parser.getDependency("texture", index),
            (tex, unity, unityRows) =>
              createEyeHighlightMaterial(tex, { clip: unity.floats._AlphaClipThreshold ?? 0.5, unityRows })
          );
        }
        await modelScene.userData.__toonReady;
        if (!modelScene.userData.__toonProcessed) {
          modelScene.userData.__toonProcessed = true;
          // Record the hips' rest height before any motion moves them (retargeting scales by it).
          restHipsHeight(modelScene);
          createSubBoneController(modelScene);
          const eyeHiTex = cState.eyeHighlightUrl
            ? loadTextureCached(texLoaderRef.current, cState.eyeHighlightUrl, false)
            : null;

          // Every texture embedded in the GLB, by image name. A game material can reference a
          // texture that its own GLB material doesn't carry (e.g. Brow's 2nd shadow is Face_col1).
          const texByName = new Map<string, THREE.Texture>();
          modelScene.traverse((node) => {
            if (!(node instanceof THREE.Mesh)) return;
            for (const m of Array.isArray(node.material) ? node.material : [node.material]) {
              for (const t of [m?.map, m?.aoMap] as Array<THREE.Texture | null | undefined>) {
                if (t?.name && !texByName.has(t.name)) texByName.set(t.name, t);
              }
            }
          });
          // Shadow-colour textures ride in the glTF occlusion slot, which GLTFLoader marks as
          // non-colour data. They are colour textures like the main map, so decode them as sRGB.
          const asColorTex = (t: THREE.Texture | null | undefined) => {
            if (t && t.colorSpace !== THREE.SRGBColorSpace) {
              t.colorSpace = THREE.SRGBColorSpace;
              t.needsUpdate = true;
            }
            return t ?? null;
          };

          modelScene.traverse((node) => {
            if (!(node instanceof THREE.Mesh)) return;
            if (node.name.includes("_outline")) {
              node.visible = false;
              return;
            }
            if (node.name === "IndoorShoes") {
              node.visible = false;
              return;
            }
            const mat = Array.isArray(node.material) ? node.material[0] : node.material;
            const matName = mat?.name || "";
            const mainTex = mat?.map as THREE.Texture | null;
            const shadowTex = mat?.aoMap as THREE.Texture | null;

            if (matName.includes("EyeHi") || matName.includes("Highlight")) {
              const hiTex = mainTex || eyeHiTex;
              if (hiTex) {
                node.material = createEyeHighlightMaterial(hiTex);
                node.renderOrder = 2;
              }
              return;
            }
            if (node.name === "Eye" || node.name.startsWith("Eye_")) {
              if (mainTex) {
                node.material = new THREE.MeshBasicMaterial({ map: mainTex });
                node.renderOrder = 1;
              }
              return;
            }
            if (node.name.includes("EyeShadow")) {
              node.material = new THREE.MeshBasicMaterial({
                color: 0x000000,
                transparent: true,
                opacity: 0.15,
                depthWrite: false,
              });
              node.renderOrder = 5;
              return;
            }
            if (mainTex && shadowTex) {
              const params = toonParams[matName] ?? null;
              const byName = (n?: string | null) => (n ? texByName.get(n) : undefined);
              node.material = createUberToonMaterial({
                mainTex,
                shadowTex: asColorTex(byName(params?.shadow1Tex) ?? shadowTex),
                shadow2ndTex: asColorTex(byName(params?.shadow2Tex) ?? shadowTex),
                params,
              });
            } else if (mainTex) {
              node.material = new THREE.MeshBasicMaterial({ map: mainTex });
            }
          });
        }

        // The model is cached and reused: drop hand props a previous use of it left on its bones
        const staleItems: THREE.Object3D[] = [];
        modelScene.traverse((n) => {
          if (n.userData.charItem) staleItems.push(n);
        });
        for (const n of staleItems) n.removeFromParent();

        const rootGroup = new THREE.Group();
        rootGroup.name = `char_${cState.name}`;
        rootGroup.add(modelScene);
        sceneRef.current.add(rootGroup);

        loaded = {
          name: cState.name,
          costumeId: cState.costumeId,
          rootGroup,
          modelScene,
          mixer: new THREE.AnimationMixer(modelScene),
          emotion: new StoryEmotion(modelScene, emotionData ?? NO_EMOTION_DATA),
          flush: new FaceFlush(modelScene),
          lookAt: new StoryLookAt(rootGroup, modelScene),
          currentBlush: null,
          requestedMotion: null,
          appliedMotion: null,
          currentEmotion: null,
          motionClips: new Map(),
          copyFaceBones: createFaceBonesCopier(modelScene),
          subBones: createSubBoneController(modelScene),
          items: new Map(),
        };
        charactersRef.current.set(cState.name, loaded);
      } catch (err) {
        console.warn(`[StageCanvas] Character load failed for ${cState.name}:`, err);
        return;
      }
    }

    loaded.rootGroup.visible = enable3D && cState.visible;
    charMovesRef.current.delete(cState.name);
    // Convert Unity (x, y, z) -> Three.js (x, y, -z)
    loaded.rootGroup.position.set(
      cState.position[0],
      cState.position[1],
      -cState.position[2]
    );
    // Unity Y=180 faces camera at -Z; in Three.js camera is at +Z so 180 - ry faces camera
    setUnityEuler(loaded.rootGroup, cState.rotation);

    // A change in the line's snapshot came from a command at the line's start: reading in order it
    // plays like the game (expression blend, blush fade, look-at transition); jumping applies it at once.
    applyCharacterEmotion(loaded, cState.emotion, arrivedInOrder, cState.emotionTransitionSec ?? -1);
    loaded.lookAt.applyCommand(cState.lookAt, arrivedInOrder, resolveCharEye);
    if (loaded.currentBlush !== (cState.blush ?? 0)) {
      loaded.currentBlush = cState.blush ?? 0;
      if (arrivedInOrder) loaded.flush.play(loaded.currentBlush, cState.blushFadeSec ?? 0);
      else loaded.flush.set(loaded.currentBlush);
    }
    // The motion starts on screen if its command belongs to this line (including the commands
    // after the previous line's last wait, which the build assigns to this line), or to the
    // previous line when reading in order (a mid-line command the reader clicked past before it
    // ran; the game runs the rest of a line's commands at the click). Otherwise it was already
    // running.
    const startTurn = cState.motionStartTurn;
    const startsHere =
      startTurn !== undefined && (startTurn === turnIndex || (arrivedInOrder && startTurn === turnIndex - 1));
    await Promise.all([
      applyCharacterMotion(
        loaded,
        cState.motionId,
        cState.motionUrl,
        cState.motionCmd ?? cState.motionId,
        motionStartFor(cState, startsHere)
      ),
      syncCharacterItems(loaded, cState.items ?? {}),
    ]);
  };

  // Hand props ([キャラ小物直接表示] / [キャラ小物表示] / [キャラ小物非表示]): parented to the
  // character's bones, so they follow its motion and visibility
  const syncCharacterItems = async (loaded: LoadedCharacter, items: Record<string, CharacterItemState>) => {
    const loads: Promise<void>[] = [];
    for (const [key, held] of loaded.items) {
      if (items[key]?.id !== held.id) {
        held.group.removeFromParent();
        loaded.items.delete(key);
      }
    }
    for (const [key, item] of Object.entries(items)) {
      const held = loaded.items.get(key);
      if (held) {
        // same prop under the same key: a later command can still move it
        const parent = findItemParent(loaded.modelScene, item);
        if (parent && held.group.parent !== parent) parent.add(held.group);
        setUnityLocalTransform(held.group, item.position, item.rotation, item.scale);
        continue;
      }
      const parent = findItemParent(loaded.modelScene, item);
      if (!parent) {
        // the game logs and skips it too (Transform.Find / GetHumanBone found nothing)
        console.warn(`[StageCanvas] ${loaded.name}: no bone ${item.socketPath ?? item.bone} for ${item.id}`);
        continue;
      }
      const group = new THREE.Group();
      group.name = `item_${key}`;
      group.userData.charItem = true;
      setUnityLocalTransform(group, item.position, item.rotation, item.scale);
      parent.add(group);
      loaded.items.set(key, { id: item.id, group });
      loads.push(
        loadPropModel(item, key).then(
          (model) => void group.add(model),
          (e) => console.warn(`[StageCanvas] Hand prop load failed for ${item.id}:`, e)
        )
      );
    }
    await Promise.all(loads);
  };

  // A prop's model (its GLB plus any extra GLBs), ready to place: a set prop or a hand prop
  const loadPropModel = async (pState: PropModel, name: string): Promise<THREE.Group> => {
    const urls = [pState.glbUrl, ...(pState.extraGlbUrls || [])];
    const gltfs = await Promise.all(
      urls.map((u) => loadGltfCached(gltfLoaderRef.current, u).catch(() => null))
    );
    const group = new THREE.Group();
    group.name = `prop_${name}`;
    for (const g of gltfs) {
      if (!g?.scene) continue;
      // SkeletonUtils.clone rebinds skinned meshes to the clone's own bones (a plain clone
      // keeps the cached original's, so skinned props would ignore their transform)
      const clone = SkeletonUtils.clone(g.scene);
      // Props exported from the raw data (scripts/export_costume.py) are the prefab as the
      // game spawns it (StoryModelSpace.ItemShow, RVA 0x4154308, and for hand props
      // ModelAttachItemHandler.Attach): the root is activated (SetActive(true)) and its local
      // position / scale / angles are replaced by the command's, so the root's own offset in the
      // prefab is dropped (ppadv252_rurinoroom's root sits 0.88 m up; kept, the characters end up
      // below its floor). Below the root the prefab keeps its layout (set pieces sit far from
      // their parent) and hides what it has inactive or disabled. The "(Clone)" repositioning is
      // for hamproductions' files.
      const fromRawData = isGameCostume(clone);
      const roots = new Set<THREE.Object3D>(fromRawData ? clone.children : []);
      for (const root of roots) {
        root.position.set(0, 0, 0);
        root.quaternion.identity();
        root.scale.set(1, 1, 1);
      }
      const rawMeshes: THREE.Mesh[] = [];
      clone.traverse((node: any) => {
        if (fromRawData) {
          const inactive = node.userData.active === false && !roots.has(node);
          if (inactive || node.userData.rendererEnabled === false) node.visible = false;
          if (node instanceof THREE.Mesh) rawMeshes.push(node);
          return;
        }
        if (
          node.name &&
          (node.name.endsWith("(Clone)") ||
            node.name.endsWith("Clone") ||
            node.position.length() > 10)
        ) {
          node.position.set(0, 0, 0);
          if (
            Math.round(node.scale.x) === 200 &&
            Math.round(node.scale.y) === 100 &&
            Math.round(node.scale.z) === 100
          ) {
            node.scale.set(100, 100, 100);
          }
        }
        if (!(node instanceof THREE.Mesh)) return;
        // Apply external textureMap if available
        const mat = Array.isArray(node.material) ? node.material[0] : node.material;
        const matName = mat?.name || "";
        const tmapEntry =
          pState.textureMap?.[matName] ||
          pState.textureMap?.[node.name] ||
          Object.values(pState.textureMap || {})[0];
        if (tmapEntry) {
          const texFile =
            tmapEntry._BaseMap || tmapEntry._MainTex || Object.values(tmapEntry)[0];
          if (texFile) {
            const tex = loadTextureCached(
              texLoaderRef.current,
              `${pState.textureDir}${texFile}`,
              false
            );
            node.material = new THREE.MeshBasicMaterial({
              map: tex,
              transparent: true,
              alphaTest: 0.05,
              side: THREE.DoubleSide,
            });
          }
        } else if (mat?.map) {
          node.material = new THREE.MeshBasicMaterial({
            map: mat.map,
            side: THREE.DoubleSide,
          });
        }
      });
      await Promise.all(
        rawMeshes.map(async (mesh) => {
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          const out = await Promise.all(mats.map((m) => gamePropMaterial(m, g.parser)));
          mesh.material = Array.isArray(mesh.material) ? out : out[0];
        })
      );
      group.add(clone);
    }
    return group;
  };

  // Ensure 3D story props (bus window, desk, chair, etc.) are loaded and positioned
  const syncProps = async (propsRecord: Record<string, PropState>) => {
    if (!sceneRef.current) return;
    const activeAliases = new Set(Object.keys(propsRecord));
    for (const [alias, loadedProp] of propsRef.current.entries()) {
      if (!activeAliases.has(alias)) {
        sceneRef.current.remove(loadedProp.group);
        propsRef.current.delete(alias);
      }
    }

    for (const [alias, pState] of Object.entries(propsRecord)) {
      let loadedProp = propsRef.current.get(alias);
      if (!loadedProp || loadedProp.id !== pState.id) {
        if (loadedProp) {
          sceneRef.current.remove(loadedProp.group);
          propsRef.current.delete(alias);
        }
        try {
          const group = await loadPropModel(pState, alias);
          if (!sceneRef.current) return;
          // a concurrent sync (the line's snapshot and a prop_show event) may have placed it
          // while this one loaded: keep a single copy on stage
          const placed = propsRef.current.get(alias);
          if (placed?.id === pState.id) {
            loadedProp = placed;
          } else {
            if (placed) sceneRef.current.remove(placed.group);
            sceneRef.current.add(group);
            loadedProp = { alias, id: pState.id, group };
            propsRef.current.set(alias, loadedProp);
          }
        } catch (e) {
          console.warn(`[StageCanvas] Prop load failed for ${alias}:`, e);
          continue;
        }
      }

      loadedProp.group.visible = enable3D && pState.visible;
      loadedProp.group.position.set(
        pState.position[0],
        pState.position[1],
        -pState.position[2]
      );
      loadedProp.group.scale.set(pState.scale[0], pState.scale[1], pState.scale[2]);
      setUnityEuler(loadedProp.group, pState.rotation);
    }
  };

  // Apply turn snapshot and schedule intra-turn choreography events
  useEffect(() => {
    const snap: StageSnapshot = turn.stateBefore;
    let cancelled = false;

    // Clear any leftover timers from the previous turn
    for (const task of intraTimersRef.current) {
      if (task.id !== null) window.clearTimeout(task.id);
    }
    intraTimersRef.current = [];

    const scheduleIntraTimer = (fn: () => void, delayMs: number) => {
      const task: PausableTimer = {
        remainingMs: Math.max(0, delayMs),
        armedAt: null,
        id: null,
        fn,
        done: false,
      };
      intraTimersRef.current.push(task);
      if (!stagePausedRef.current) {
        task.armedAt = performance.now();
        task.id = window.setTimeout(() => {
          task.done = true;
          task.id = null;
          if (!cancelled) task.fn();
        }, task.remainingMs);
      }
    };

    // 1. Background & Lighting
    applyLighting(snap.lighting);
    applyBackgroundState(
      snap.background.url,
      snap.background.position,
      snap.background.scale,
      snap.background.rotation,
      0,
      snap.background.size
    );
    applyCameraFov(snap.background.size ? snap.camera.fov : LEGACY_CAMERA_FOV, 0);

    // 2. Camera & Fade
    let initialCamDur = 0;
    for (const ev of turn.preEvents) {
      if (ev.type === "camera_move" && ev.duration > 0) {
        initialCamDur = Math.min(ev.duration, 2.5);
      }
    }
    const arrivedInOrder = prevTurnIndexRef.current === turn.index - 1;
    prevTurnIndexRef.current = turn.index;
    const initialFadeDur = arrivedInOrder ? Number(snap.fade?.duration ?? 0) : 0;

    // Instant cuts/fades apply immediately; timed pans/fades wait for the stage gate to settle
    // (matching Cleista's warmStepAssets -> runBeat) so loading time never eats into the pan/fade.
    if (initialCamDur <= 0.001) {
      setCameraTarget(snap.camera.position, snap.camera.rotation, 0);
    }
    if (initialFadeDur <= 0.001) {
      applyFade(snap.fade, 0);
    }

    // 3. Characters & Props. Collect everything the line's first frame needs so the reader
    // holds the line (voice, typewriter, timeline, Next) until the stage is ready.
    const trackedTasks: Array<{ name: string; promise: Promise<unknown> }> = [];
    const addLoad = (name: string, promise: Promise<unknown>) => {
      trackedTasks.push({ name, promise });
    };

    if (snap.background.url) {
      addLoad(
        assetBasename(snap.background.url, "background"),
        prewarmTextureAsync(snap.background.url, true)
      );
    }
    for (const cState of Object.values(snap.characters)) {
      const label = assetBasename(cState.glbUrl, cState.costumeId || cState.name);
      addLoad(label, syncCharacter(cState, turn.index, arrivedInOrder));
    }
    // Hide characters not present in snapshot
    for (const [name, loaded] of charactersRef.current.entries()) {
      if (!snap.characters[name]) {
        loaded.rootGroup.visible = false;
      }
    }
    const propKeys = Object.keys(snap.props);
    if (propKeys.length > 0) {
      const firstProp = snap.props[propKeys[0]];
      addLoad(
        assetBasename(firstProp?.glbUrl, "props"),
        syncProps(snap.props)
      );
    } else {
      void syncProps(snap.props);
    }

    // Report per-asset loading progress for Cleista's top-center status pill
    const totalLoads = trackedTasks.length;
    let doneLoads = 0;
    const pendingNames = new Set(trackedTasks.map((t) => t.name));
    if (totalLoads > 0) {
      onLoadProgressRef.current?.({
        done: 0,
        total: totalLoads,
        assetName: trackedTasks[0].name,
      });
    }
    for (const task of trackedTasks) {
      void task.promise.finally(() => {
        if (cancelled) return;
        doneLoads++;
        pendingNames.delete(task.name);
        const nextName = pendingNames.values().next().value ?? task.name;
        if (doneLoads < totalLoads) {
          onLoadProgressRef.current?.({
            done: doneLoads,
            total: totalLoads,
            assetName: nextName,
          });
        }
      });
    }

    // 4. Play the line's timeline once the stage gate settles (or times out: 15s on first load,
    // 5s on subsequent turns, matching Cleista's FIRST_PAINT_WARM_TIMEOUT_MS / WARM_GATE_TIMEOUT_MS).
    const pendingSpawns = new Map<string, Promise<void>>();
    const applyEvent = (ev: IntraEvent) => {
      const spawning =
        ev.character && ev.type !== "char_spawn" ? pendingSpawns.get(ev.character) : undefined;
      if (spawning) {
        void spawning.then(() => {
          if (!cancelled) applyEventNow(ev);
        });
        return;
      }
      applyEventNow(ev);
    };
    const applyEventNow = (ev: IntraEvent) => {
      const c = ev.character ? charactersRef.current.get(ev.character) : undefined;
      switch (ev.type) {
        case "char_motion":
          if (c && ev.motionUrl) {
            void applyCharacterMotion(
              c,
              ev.motionId,
              ev.motionUrl,
              ev.motionCmd ?? ev.motionId,
              motionStartFor(
                {
                  motionPlayType: ev.motionPlayType,
                  immediate: ev.immediate,
                  motionNormalizedTime: ev.motionNormalizedTime,
                  motionBreathing: ev.motionBreathing,
                },
                true
              )
            );
          }
          break;
        case "char_blush":
          // FaceFlushingCommand: FaceFlushPlay(level, fade) when fading, else (level, 0)
          if (c) {
            c.currentBlush = ev.blush ?? 0;
            c.flush.play(ev.blush ?? 0, (ev.fadeSec ?? 0) > 0 ? ev.fadeSec : 0);
          }
          break;
        case "char_lip":
          // CharaLipCommand: PlayABLip(sec, interval or its DEFAULT_LIP_INTERVAL 0.125)
          if (c) c.emotion.playABLip(ev.durationSec ?? 0, ev.intervalSec ?? 0.125);
          break;
        case "char_emotion":
          if (c) applyCharacterEmotion(c, ev.emotion, true, ev.transitionSec ?? -1);
          break;
        case "char_visibility":
          if (c) c.rootGroup.visible = enable3D && Boolean(ev.visible);
          break;
        case "char_hide":
          if (c) c.rootGroup.visible = false;
          break;
        case "char_rotate":
          if (c && Array.isArray(ev.rotation)) {
            setUnityEuler(c.rootGroup, ev.rotation);
          }
          break;
        case "char_spawn":
          if (ev.characterState) {
            // events for this character in the same (or a later) moment wait for its model
            pendingSpawns.set(ev.character, syncCharacter(ev.characterState, turn.index, false));
          }
          break;
        case "char_move":
          if (c && Array.isArray(ev.position)) {
            const to = new THREE.Vector3(ev.position[0], ev.position[1], -ev.position[2]);
            const dur = Number(ev.duration || 0);
            if (dur > 0) {
              charMovesRef.current.set(ev.character, {
                from: c.rootGroup.position.clone(),
                to,
                start: stageNowSecRef.current,
                dur,
              });
            } else {
              charMovesRef.current.delete(ev.character);
              c.rootGroup.position.copy(to);
            }
          }
          break;
        case "camera_zoom":
          applyCameraFov(Number(ev.fov) || STORY_CAMERA_FOV, Number(ev.duration || 0), ev.ease);
          break;
        case "camera_move":
        case "camera_rotate":
          if (ev.camera)
            setCameraTarget(ev.camera.position, ev.camera.rotation, Number(ev.duration || 0));
          break;
        case "bg_show":
        case "bg_move":
        case "bg_rotate":
          if (ev.background) {
            const bg = ev.background;
            applyBackgroundState(
              bg.url,
              bg.position,
              bg.scale,
              bg.rotation,
              Number(ev.duration || 0),
              bg.size
            );
          }
          break;
        case "prop_show":
        case "prop_hide":
          if (ev.props) void syncProps(ev.props);
          break;
        case "char_item":
          if (c && ev.characterState) void syncCharacterItems(c, ev.characterState.items ?? {});
          break;
        case "fade":
          applyFade(ev.fade ?? ev, Number(ev.duration || 0));
          break;
        case "bgm_play":
        case "bgm_stop":
          if (ev.audio)
            audioMixer.syncBgm(
              ev.audio.bgmUrl,
              ev.audio.bgmVolume,
              ev.audio.bgmLoop ?? null,
              ev.audio.bgmFallbackUrl ?? null
            );
          break;
        case "se_play":
          if (!ev.seUrl) break;
          if (ev.loop) {
            audioMixer.startAmbience(
              { id: ev.seId, url: ev.seUrl, volume: ev.volume ?? 1.0 },
              ev.fadeSec ?? 0
            );
          } else {
            audioMixer.playOneShotSe(ev.seId, ev.seUrl, ev.volume ?? 1.0, ev.fadeSec ?? 0);
          }
          break;
        case "se_stop":
          audioMixer.stopAmbience(ev.seId, ev.fadeSec ?? 0);
          break;
        case "char_lookat":
          if (c) {
            c.lookAt.applyCommand(
              ev.characterState?.lookAt ?? {
                mode: ev.mode ?? "angle",
                value: ev.value ?? 0,
                duration: ev.duration ?? 0,
              },
              true,
              resolveCharEye
            );
          }
          break;
        case "light_rotate":
        case "light_color":
          applyLighting(
            ev.lighting ?? {
              ...snap.lighting,
              rotation: ev.rotation ?? snap.lighting.rotation,
              color: ev.color ?? snap.lighting.color,
            }
          );
          break;
      }
    };

    const moments: { atSec: number; events: IntraEvent[] }[] = [];
    let delaySec = 0;
    for (const ev of turn.intraEvents) {
      if (ev.type === "wait") {
        delaySec += Number(ev.seconds || 0);
        continue;
      }
      const last = moments[moments.length - 1];
      if (last && last.atSec === delaySec) last.events.push(ev);
      else moments.push({ atSec: delaySec, events: [ev] });
    }

    let gateSettled = false;
    const onGateReady = () => {
      if (cancelled || gateSettled) return;
      gateSettled = true;
      firstGateDoneRef.current = true;
      onLoadProgressRef.current?.(null);

      // Start any timed line-start camera pan or fade now that the stage is ready
      if (initialCamDur > 0.001) {
        setCameraTarget(snap.camera.position, snap.camera.rotation, initialCamDur);
      }
      if (initialFadeDur > 0.001) {
        applyFade(snap.fade, initialFadeDur);
      }

      // Draw one frame immediately so the loaded stage is painted before lifting any cover
      renderOnceRef.current?.();
      onStageReadyRef.current?.(turn);

      // Arm the line's timed intraEvents now that the beat is starting
      for (const { atSec, events } of moments) {
        scheduleIntraTimer(() => events.forEach(applyEvent), Math.max(0, atSec * 1000));
      }
    };

    const gateTimeoutMs = firstGateDoneRef.current ? 5000 : 15000;
    const gateSafetyTimer = window.setTimeout(onGateReady, gateTimeoutMs);
    void Promise.allSettled(trackedTasks.map((t) => t.promise)).then(() => {
      window.clearTimeout(gateSafetyTimer);
      onGateReady();
    });

    return () => {
      cancelled = true;
      window.clearTimeout(gateSafetyTimer);
      for (const task of intraTimersRef.current) {
        if (task.id !== null) window.clearTimeout(task.id);
      }
      intraTimersRef.current = [];
    };
  }, [turn, enable3D]);

  return (
    <div
      className="relative w-full h-full select-none cursor-pointer overflow-hidden"
      onClick={(e) => {
        if (cameraMode === "adv") {
          const rect = e.currentTarget.getBoundingClientRect();
          const id = Date.now() + Math.random();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          setRipples((prev) => [...prev.slice(-4), { id, x, y }]);
          window.setTimeout(() => {
            setRipples((prev) => prev.filter((r) => r.id !== id));
          }, 550);
          onAdvance();
        }
      }}
    >
      <div ref={mountRef} className="w-full h-full" />
      <div ref={fadeRef} aria-hidden="true" className="pointer-events-none absolute inset-0" style={{ opacity: 0 }} />
      {ripples.map((r) => (
        <span
          key={r.id}
          aria-hidden="true"
          className="cleista-tap-ripple pointer-events-none"
          style={{ left: r.x, top: r.y }}
        />
      ))}
    </div>
  );
};
