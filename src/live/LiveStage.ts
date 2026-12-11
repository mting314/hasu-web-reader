/**
 * Three.js scene for the Fes×LIVE choreo viewer: one rig per member, posed every frame from the
 * decoded live motion (motion.ts) through the humanoid solver (humanoid.ts).
 *
 * Costume models come from public/assets/live/costume/<id>/<id>.glb (scripts/export_live_costume.py)
 * and their avatars from <id>_avatar.json (scripts/export_live_avatar.py). A member whose model
 * isn't available is drawn as a skeleton; the skeleton overlay can also be shown on top of models.
 * Hand props (items.ts) follow their member's bone.
 */
import { RETRY_MS, type ChunkCacheStats } from "./chunkCache";
import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { HumanoidSolver, qmul, qrot, toGltfQ, toGltfT, type AvatarJson, type Pose, type Quat, type Vec3 } from "./humanoid";
import { createSubBoneController } from "../engine/subBoneController";
import { ChunkStore, MUSCLE_COUNT, type LiveIndex } from "./motion";
import { FaceRig, LipStore, blinkAt, expressionAt, type ExpressionTrack, type FaceJson } from "./face";
import { SubBoneStore } from "./subbones";
import { InspixBloom } from "./bloom";
import {
  StageLighting, copyGlassMaterial, copyLightbakeMaterial, createGlassMaterial, createLightbakeMaterial, createRoomBgMaterial,
  bindProbe, readsProbe, copyOceanMaterial, createOceanMaterial, createSkyDomeMaterial, createUnlitGraphMaterial, RealtimeProbe, type RealtimeProbeJson, isGlass, isGlow, isLightbake, isOcean, isRoomBg,
  isSkyDome, isVertexWindAlpha, lightReaches, probeFor, type MainLight, type ReflectionProbe, type RendererTrack,
  type RenderersJson, type AvatarValues,
} from "./stageLighting";
import {
  AvatarTrackWriter, bindAvatarTrack, hasUnityMaterials, isOpaquePass, prepareLiveCostume, setGhostAlpha, useLiveLighting,
  type AvatarBinding,
  type GameCostume, type MemberMaterialSlot,
} from "./memberToon";
import { bindObjectSpace, objectSpaceOf, toonGlobals } from "../engine/gameToonMaterial";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { createFaceBonesCopier, type FaceBonePairs } from "../engine/faceBonesCopier";
import { DmxEngine, type DmxJson, type DmxTimelineJson } from "./dmx";
import { DMX_LAYER, DmxRenderer } from "./dmxRender";
import type { LookAtEnv } from "./lightLookAt";
import { batchVenue } from "./venueBatch";
import { humanBoneName, itemAssetId, itemsAt, prepareItem, type ItemTable, type ItemsJson } from "./items";
import { BUILTIN_UNLIT_TEXTURE, TvScreens, imagesAt, placeProp, prepareProp, propAssetId, type PropEntry, type PropsJson } from "./props";
import { FootShadow, footShadowOn } from "./footShadow";
import { broadcastPose, programCamera, type CameraJson, type CameraPose } from "./broadcastCamera";
import { BroadcastTargetCamera, IdolCamera, IdolCameraInput, type FocusTarget } from "./idolCamera";
import { FixedCamera, stageCameras, type FixedView } from "./fixedCamera";
import { TimelineCameraPlayer } from "./timelineCamera";
import { TimedAssets, wallSecondsAt, type TimedJson } from "./timedAssets";

import { MEMBER_COLORS } from "./memberColors";
import { TextureCapper } from "./textureCap";
import { materialTextures, texturesBytes } from "../engine/perfInfo";
import { characterOf, expressionRemap, faceOf, outfitOf, rigKey, type Cast } from "./wardrobe";
export { MEMBER_COLORS };

export type CameraPreset = "front" | "back" | "left" | "right" | "top";

/** A viewport and its camera (LiveStage.layout): the whole canvas, or a half of it with split on. */
type View = { cam: THREE.PerspectiveCamera; x: number; w: number; h: number; mirror: boolean };

/**
 * Materials (one per submesh) of each renderer in a venue GLB, by scene path (export_live_stage.py):
 * paths from the glTF node names (GLTFLoader renames duplicates, so they come from parser.json),
 * static-batched renderers from their extras.renderer.
 */
function venuePaths(gltf: GLTF): Map<string, THREE.Material[]> {
  const json = gltf.parser.json as { nodes: { name?: string }[] };
  const assoc = gltf.parser.associations;
  const nodeName = (o: THREE.Object3D): string | null => {
    const a = assoc.get(o) as { nodes?: number } | undefined;
    return a?.nodes !== undefined ? (json.nodes[a.nodes].name ?? "") : null;
  };
  const materials = (o: THREE.Object3D): THREE.Material[] =>
    (o as THREE.Mesh).isMesh
      ? [(o as THREE.Mesh).material as THREE.Material]
      : o.children // a multi-primitive mesh: one child Mesh per primitive
          .filter((c) => (c as THREE.Mesh).isMesh && nodeName(c) === null)
          .map((c) => (c as THREE.Mesh).material as THREE.Material);
  const out = new Map<string, THREE.Material[]>();
  const visit = (o: THREE.Object3D, path: string) => {
    for (const c of o.children) {
      const n = nodeName(c);
      if (n === null) continue;
      const p = path ? `${path}/${n}` : n;
      const m = materials(c);
      if (c.userData.renderer) out.set(c.userData.renderer, m);
      else if (m.length) out.set(p, m);
      visit(c, p);
    }
  };
  for (const root of gltf.scene.children) visit(root, ""); // the root node (the stage id) isn't in the paths
  return out;
}

export interface StageDiagnostics {
  motion: ChunkCacheStats;
  lip: ChunkCacheStats;
  sub: ChunkCacheStats;
  /** Costume models loaded (lowMemory frees idle ones). */
  rigs: number;
  /**
   * Their textures' estimated GPU memory (MB). This, not the JS heap, is what runs a phone out of
   * memory: about 100–200 MB per costume as exported, and no browser reports GPU memory to pages.
   */
  textureMB: number;
  /** Largest costume texture side for new loads (0 = as exported). */
  textureCap: number;
  /** Costumes loaded with the game's ASTC textures (the rest as decoded RGBA). */
  astcRigs: number;
  rigsFreed: number;
  lowMemory: boolean;
  /** three.js resources uploaded to the GPU. */
  geometries: number;
  textures: number;
  drawCalls: number;
  canvas: string;
  venue: boolean;
  /** Venue renderers drawn by batches (venueBatch.ts), and how many batches. */
  venueBatched: { batched: number; batches: number };
  /** Venue materials not drawn because their shader isn't ported: shader -> material count. */
  venueHidden: Record<string, number>;
  /** cullMembers is on, and what it skipped in the last view drawn. */
  culled: { members: number; outlines: number } | null;
}

/** A worn key's model as LiveStage.buildModel assembles it. */
export interface BuiltModel {
  model: THREE.Object3D;
  astc: boolean;
  looks: LookMesh[];
  slots: MemberMaterialSlot[];
  copyFaceBones: (() => void) | null;
  /** The FaceBonesCopier pairs copyFaceBones was made from (a clone makes its own copier from them). */
  facePairs: FaceBonePairs | null;
  /** The costume whose face it shows: the grafted head's, or the outfit's. */
  faceCostume: string;
  face: FaceJson | null;
}

/** A worn key's model for the costume picker's preview (LiveStage.previewModel), outside the stage's scene. */
export interface PreviewModel {
  model: THREE.Object3D;
  face: FaceJson | null;
  copyFaceBones: (() => void) | null;
  faceCostume: string;
  /**
   * Her drawn meshes with the exported glTF materials they take their cut-out from (texture alpha, alpha test), for
   * a flat silhouette that keeps hair tips and lace their shape (none for the outline passes: drawn solid).
   */
  cutouts: { mesh: THREE.Mesh; src: THREE.Material[]; array: boolean }[];
  /** Release what only the preview uses (a clone of a stage rig shares the rest with it). */
  free: () => void;
  /** The game's SubBoneController for the story motions it plays (the stream's helper bones aren't there). */
  subBones: (() => void) | null;
}

interface Rig {
  costume: string;
  facePairs: FaceBonePairs | null;
  /** The costume whose face it shows: the grafted head's (wardrobe.faceOf), or the outfit's if that failed. */
  faceCostume: string;
  solver: HumanoidSolver;
  model: THREE.Object3D | null;
  loading: boolean;
  nodes: (THREE.Object3D | null)[];
  /**
   * The game's FaceBonesCopier (createFaceBonesCopier, liveFaceBonePairs): the face rig's spine takes the
   * body's UpperChest world pose, its neck, head and eyes the body's local rotations. null without a
   * face rig to copy onto: the face then just follows the body head it's exported under.
   */
  copyFaceBones: (() => void) | null;
  /** Expression/lip/blink driver, when the costume has a face rig export. */
  face: FaceRig | null;
  /** The face is at rest (FaceRig.rest) because the `faces` option stopped animating it. */
  faceResting?: boolean;
  /**
   * Another character's recorded expressions on this face: their expression indices -> this face's
   * (wardrobe.expressionRemap), for the source costume `from`; null while its face JSON loads.
   */
  remap?: { from: string; table: Int16Array | null };
  /** Helper bones driven by the packet's sub-bone transforms (packet order). */
  sub: { move: (THREE.Object3D | null)[]; rotate: (THREE.Object3D | null)[] };
  /** The helper bones' rest transforms, restored while no sub-bone sample is available. */
  subRest: { move: (THREE.Vector3 | null)[]; rotate: (THREE.Quaternion | null)[] };
  /** The game's SubBoneController, when the stream has no helper bones (createSubBoneController). */
  subBones: (() => void) | null;
  /** Both material sets of every mesh (costume / plain colour), switched by setLook. */
  looks: LookMesh[];
  lookKey: string;
  /** The game materials' Unity slots (costumes exported with extras.unity), for the avatar tracks. */
  slots: MemberMaterialSlot[];
  /** The uniforms each avatar track writes on this rig (bindAvatarTrack), worked out once. */
  trackBindings: Map<RendererTrack, AvatarBinding[]>;
  /** performance.now() when last drawn or needed (lowMemory frees rigs unused for a while). */
  lastUsed: number;
  /** Estimated GPU bytes of the model's textures (width × height × 4, + mipmaps), worked out on load. */
  textureBytes: number;
  /** Loaded from <id>_astc.glb: the game's own ASTC textures (export_astc.py). */
  astc: boolean;
  /**
   * Drawn at least once, so its textures, buffers and programs are on the GPU. cullMembers never skips
   * a rig before that: a costume that loaded out of view would upload all at once (~250 ms for eight)
   * on the frame she comes into view.
   */
  warm?: boolean;
}

interface LookMesh {
  mesh: THREE.Mesh;
  array: boolean;
  costume: THREE.Material[];
  plain: THREE.Material[];
  /** Per material slot, as exported: restored when the member stops being ghosted. */
  base: { transparent: boolean; opacity: number }[];
  /** Depth-only twin drawn just before the mesh while the member is ghosted (see depthTwin). */
  depth: THREE.Mesh | null;
  /** The exported glTF materials the depth twin takes its texture and alpha mode from. */
  twinSrc: THREE.Material[];
  /** The game's Outline pass (memberToon.ts), drawn only with the costume look. */
  outline: THREE.Mesh | null;
  /** Whether the look draws its outline (setLook); prepareView may still drop it per view (cullMembers). */
  outlineOn?: boolean;
  /** Draw order among the member's meshes (the game's render queue; 0 for MeshToon looks). */
  order: number;
  /** The game material's per-draw object-space binding, detached while the plain look is on. */
  objectSpace: THREE.Object3D["onBeforeRender"] | null;
}

/**
 * Phones and tablets (a touch screen): the viewer used to load every costume of the live in the
 * background and keep them all, 22 for Bloom Garden Party, most of an iPhone tab's memory before any
 * scrubbing. With lowMemory it loads only the costumes needed around the playhead (update() already
 * starts those), shrinks their textures to TEXTURE_CAP_PX (textureCap.ts), and frees a costume's
 * geometry, materials and textures once it hasn't been needed for RIG_IDLE_MS (a member off stage and
 * not coming back within RIG_LOOKAHEAD_S doesn't need hers), checked every RIG_SWEEP_MS.
 */
const RIG_IDLE_MS = 30_000;
/** A costume starts loading this long before it's worn (a member coming on stage, a costume change). */
const RIG_LOOKAHEAD_S = 15;

/** A touch screen (phone or tablet): lighter defaults (LiveViewer) and lowMemory. */
export const isTouch = () => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
const RIG_SWEEP_MS = 5_000;
/**
 * Largest costume texture side on phones. The fes sweep's worst song (whole cast, mid costume change)
 * needs about 1.6 GB of textures as exported (2048 px), 1.2 GB at 1024 and 320 MB at 512.
 */
const TEXTURE_CAP_PX = 512;

type MaterialSlot = THREE.Material | THREE.Material[] | null | undefined;

const materialList = (mat: MaterialSlot): THREE.Material[] => (Array.isArray(mat) ? mat : mat ? [mat] : []);

/** Estimated GPU bytes of the textures a costume's materials (both looks) use (perfInfo.texturesBytes). */
function textureBytes(model: THREE.Object3D, looks: LookMesh[]): number {
  const textures = new Set<THREE.Texture>();
  const add = (mat: MaterialSlot) => {
    for (const x of materialList(mat)) for (const tex of materialTextures(x)) textures.add(tex);
  };
  model.traverse((o) => add((o as THREE.Mesh).isMesh ? (o as THREE.Mesh).material : null));
  for (const l of looks) {
    add(l.costume);
    add(l.plain);
  }
  return texturesBytes(textures);
}

/** Render-order stride between ghosted members (above every Unity render queue). */
const GHOST_ORDER = 10000;

/**
 * With faces "near", a member's face is animated only while her head (~FACE_HEAD m) spans at least
 * this many CSS pixels in a view; the others rest on the normal expression. In the default 12 m
 * front view of an ~800 px canvas a head is ~30 px, so the lineup stays animated; small windows and
 * far cameras drop the faces nobody can read.
 */
const FACE_MIN_PX = 20;
const FACE_HEAD = 0.25;
const TMP_SIZE = new THREE.Vector2();

/**
 * cullMembers: a member's bounds are her solved joints' sphere plus this much for what the joints
 * don't reach (the top of her head and hair, a flared skirt, fingertips, a held mic or fan).
 */
const MEMBER_MARGIN = 0.4;
/** cullMembers: below this height on screen (CSS px) a member's outline pass is dropped. */
const OUTLINE_MIN_PX = 60;
/** The top of the head above the head joint (m), for a member's height on screen. */
const HEAD_TOP = 0.15;
const TMP_FRUSTUM = new THREE.Frustum();
const TMP_PROJ = new THREE.Matrix4();
const TMP_BOX = new THREE.Box3();
const TMP_V = new THREE.Vector3();
const TMP_SPHERE = new THREE.Sphere();
const TMP_MAT = new THREE.Matrix4();

/**
 * FaceBonesCopier's pairs for a choreo-viewer costume (createFaceBonesCopier): the face rig's
 * `<Chr>_Spine_03/Neck/Head/LEye/REye` on the body Avatar's UpperChest, Neck, Head and eyes. The story
 * costumes record these from the prefab (export_costume.py; e.g. Kah_LEye on KahDeA_LEye); the live
 * exports don't, and name the face rig the same way.
 */
function liveFaceBonePairs(av: AvatarJson): FaceBonePairs {
  const name = THREE.PropertyBinding.sanitizeNodeName; // the names GLTFLoader gives the nodes
  const chr = av.nodes[av.hips].name.slice(0, 3); // e.g. "Koz" of KozLzA_Hips
  const out: FaceBonePairs = {};
  const fields = [["spine03", "UpperChest", "Spine_03"], ["neck", "Neck", "Neck"], ["head", "Head", "Head"],
    ["leftEye", "LeftEye", "LEye"], ["rightEye", "RightEye", "REye"]] as const;
  for (const [field, human, face] of fields) {
    // the spine falls back to Chest like export_live_costume.attach_face
    const body = av.bones[human] ?? (human === "UpperChest" ? av.bones.Chest : undefined);
    if (body !== undefined) out[field] = [name(`${chr}_${face}`), name(av.nodes[body].name)];
  }
  return out;
}

/**
 * The face copier for a live costume, or null. Only with its spine pair: the face is exported under the
 * body head, so copying the neck and head without placing the spine would turn the face twice.
 */
function liveFaceCopier(model: THREE.Object3D, av: AvatarJson): { copy: () => void; pairs: FaceBonePairs } | null {
  const pairs = liveFaceBonePairs(av);
  const spine = pairs.spine03;
  if (!spine || !model.getObjectByName(spine[0]) || !model.getObjectByName(spine[1])) return null;
  const copy = createFaceBonesCopier(model, pairs);
  return copy ? { copy, pairs } : null;
}

/** The toon shaders' light globals the songs' lighting tracks may change (lendRenderer puts them back). */
const LIGHT_GLOBALS = ["_MainLightPosition", "_MainLightColor", "unity_SHAr", "unity_SHAg", "unity_SHAb"];

/** The looks' meshes and outlines with the glTF materials they cut out by (PreviewModel.cutouts). */
function cutoutsOf(looks: LookMesh[]): PreviewModel["cutouts"] {
  return looks.flatMap((l) => [
    { mesh: l.mesh, src: l.twinSrc, array: l.array },
    ...(l.outline ? [{ mesh: l.outline, src: [], array: false }] : []),
  ]);
}

interface Member {
  cid: number;
  name: string;
  /** The costume periods as recorded. */
  costumes: { from: number; costume: string; root: Vec3; rootRotation: Quat }[];
  /** The periods as drawn: the recorded ones, with the cast's costume in every period (setCast). */
  worn: Member["costumes"];
  /** The recorded performer whose motion, face and props drive her slot: cid itself unless the cast says. */
  source: number;
  visibility: { t: number; visible: boolean }[];
  /** On stage at the last update (from the recording's VisibleCommunicator). */
  onStage: boolean;
  rigs: Map<string, Promise<Rig | null>>;
  ready: Map<string, Rig>;
  /** Costumes whose avatar couldn't be loaded (drawn as nothing, not waited for). */
  failed: Set<string>;
  active: Rig | null;
  skeleton: THREE.LineSegments;
  hips: THREE.Vector3;
  /** Horizontal unit vector the body faces (three.js space). */
  facing: THREE.Vector3;
  visible: boolean;
  present: boolean;
  /** Opacity the model was drawn at in the last update (0 = not drawn). */
  drawnAlpha: number;
  /** Her solved pose at the last update (null while she isn't drawn), for the timeline camera's bone lookups. */
  pose: Pose | null;
  /** Where she is this frame (world space; radius 0 until worked out), and how tall, for cullMembers. */
  bounds: THREE.Sphere;
  height: number;
  /** The props she was holding at the last update, hidden when they aren't held any more. */
  heldItems: Set<THREE.Object3D>;
  /** Her foot shadow and its on/off commands (index.json footShadow; absent in older exports: no shadow). */
  shadow: FootShadow | null;
  shadowChanges?: [number, number][];
}

const UNLIT = /^(Face|Eye|Brow|EyeHi|EyeShadow|EyeLens)/i;
/** The viewer's own vertical field of view (the on-air camera brings the stream's). */
const DEFAULT_FOV = 32;
const SHADOW_POINTS = [0, 1, 2, 3, 4].map(() => new THREE.Vector3());
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _mat = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
/** Reflection through the x = 0 plane. */
const MIRROR_X = new THREE.Matrix4().makeScale(-1, 1, 1);
const HIDDEN_MESHES = /^(EyeLens|EyeShadow)$/;
/** Avatar root for indexes exported without costumes[].root: fes-20260330's spawns all carry this. */
const LEGACY_ROOT: Vec3 = [100, 0, 0];

export class LiveStage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(DEFAULT_FOV, 1, 0.05, 200);
  readonly controls: OrbitControls;
  readonly members = new Map<number, Member>();
  showSkeleton = false;
  follow: number | null = null;
  /** Fan cam: the game's idol camera on `follow` (idolCamera.ts), instead of orbiting. */
  fanCamActive = false;
  /** The fan cam (the game's IdolTargetingCamera) and its gestures on the canvas. */
  private readonly idolCam = new IdolCamera();
  /** The venue's Arena and Stand views (fixedCamera.ts; null without its camera settings), and the one in use. */
  private readonly fixedCams: Record<FixedView, FixedCamera> | null;
  fixedView: FixedView | null = null;
  private idolInput: IdolCameraInput;
  /** The broadcast switcher's Target cameras by camera id, started when one comes on air. */
  private targetCams = new Map<number, BroadcastTargetCamera>();
  /** Opacity of everyone except the followed member (1 = no ghosting). */
  othersOpacity = 1;
  /** Draw members in one flat colour each instead of their costume textures. */
  plain = false;
  /** Unit vector (three.js space) from the stage towards the audience: members face +z at MC lineups. */
  audience = new THREE.Vector3(0, 0, 1);
  /** Split view: the main camera on the left, its exact back view (backCamera) on the right. */
  split = false;
  /** Mirror the main view left-right (the back view never is: from behind, left and right already match). */
  mirror = false;
  /** The main camera mirrored through the controls' target, re-placed every frame while split. */
  readonly backCamera = new THREE.PerspectiveCamera(32, 1, 0.05, 200);
  /** Time (s) of the last update. */
  time = 0;

  private loader = new GLTFLoader();
  private ktx2 = new KTX2Loader();
  private lips: LipStore;
  private subs: SubBoneStore;
  /** Apply the packet's helper-bone transforms (toggle to compare). */
  subBones = true;
  private expressions: Record<string, ExpressionTrack> = {};
  /**
   * Viewer options that trade the game's detail for speed (LiveViewer's Quality presets).
   * movingLights: the moving lights in full, cones and string lights without the floor pools (no depth
   * pass), or off. faces: expressions, blinks and lip-sync for everyone, only for members
   * big enough on screen (FACE_MIN_PX), or nobody (the others rest on the normal expression).
   */
  movingLights: "full" | "beams" | "off" = "full";
  faces: "all" | "near" | "off" = "all";
  /**
   * Skip members outside a view (per view, so split and mirror keep theirs), and the outline pass of
   * members under OUTLINE_MIN_PX tall in it (LiveViewer's Light and Minimal).
   */
  cullMembers = false;
  /** Members skipped in the last frame drawn, over its views: outside one, and without outlines (diagnostics). */
  culled = { members: 0, outlines: 0 };
  private resolution = 1;
  private muscles = new Float32Array(MUSCLE_COUNT);
  /** Scratch for positionAt, which only needs the root. */
  private aheadPos: Vec3 = [0, 0, 0];
  private aheadRoot: Vec3 = [0, 0, 0];
  private gradient: THREE.DataTexture;
  /** Placeholder floor and grid, hidden while the venue model is shown. */
  private floor: THREE.Mesh;
  private grid: THREE.GridHelper;
  /** The venue model (index.stage), downloaded on first show. */
  private venue: THREE.Object3D | null = null;
  private venueRequested = false;
  /** The venue GLB's meshes, and the shared material each per-renderer copy was made from (venueBatch.ts). */
  private venueMeshes: THREE.Mesh[] = [];
  private venueSources = new WeakMap<THREE.Material, THREE.Material>();
  /** Venue renderers drawn by batches, and how many batches. */
  private venueBatched = { batched: 0, batches: 0 };
  /** The venue shaders' time (Unity's _TimeParameters.x): the playback time, so a paused frame stays put. */
  private venueClock: THREE.IUniform<number> = { value: 0 };
  /** The venue's realtime reflection probes (stages 01, 18), rendered by the viewer. */
  private realtimeProbes: RealtimeProbe[] = [];
  /** Re-render the realtime probes before the next frame (venue loaded, lighting changed). */
  private probesDirty = false;
  private probesRenderedAt = 0;
  private probesCapturedAt = NaN;
  /** Venue materials left out because the viewer doesn't port their shader: shader -> material count. */
  private venueHidden: Record<string, number> = {};
  /** The venue's renderer materials by scene path, and the timelines' material lighting on them. */
  private venuePaths = new Map<string, THREE.Material[]>();
  /** The venue's reflection probes, whose intensity the timelines' probe tracks set (stageLighting.ts
   *  probeIntensity). Names can repeat (3d_stage_18). */
  private venueProbes: ReflectionProbe[] = [];
  private lighting: StageLighting | null = null;
  /** What the avatar tracks wrote into member materials, put back before each update. */
  private avatarWriter = new AvatarTrackWriter();
  /** The venue's moving lights (dmx.json): cue playback and its drawing on the venue's nodes. */
  private dmx: DmxEngine | null = null;
  private dmxRender: DmxRenderer | null = null;
  private dmxViewport = new THREE.Vector4();
  private venueSettled = false;
  private showStage = false;
  private disposed = false;
  private lastFrame = performance.now();
  /**
   * Render on demand: update(t) is the costly part (motion solve, faces, lighting tracks, DMX,
   * render), so the viewer only calls it while needsUpdate(t). That's every frame while playing;
   * while paused, only after something that changes the picture: a seek, the camera moving (orbit,
   * its damping glide, follow, fan-cam swing), a setting, or a load finishing.
   */
  private dirty = true;
  private drawnT = NaN;
  private drawnKey = "";
  /** Called by update(t) after everyone is posed and before the render: overlays that follow the
   *  members (the move-cue arrows), so they see this frame's pose, not the last one. */
  onPosed: ((t: number) => void) | null = null;
  /**
   * Draws the mirrored main view: the main camera's world matrix conjugated by the x mirror, looking
   * at the scene scaled by -1 in x. That gives the mirror image of the main view, and since every
   * object matrix is then mirrored, three flips triangle winding (culling, two-sided normals) itself.
   */
  private readonly mirrorCamera = new THREE.PerspectiveCamera();
  /**
   * The venue's bloom (bloom.ts), on while the venue is shown: its InspixBloomVolume lives in the
   * venue scene, and without it the game's volume stack has intensity 0 and the pass draws nothing.
   * Set false to compare. One per view (main, back).
   */
  bloom = true;
  /** Does the venue scene have a bloom volume (stage GLB scenes[0].extras.bloom, false if not)? The With×MEETS rooms don't. */
  private venueBloom = true;
  private readonly bloomSupported: boolean;
  private bloomViews: InspixBloom[] = [];
  /** The props each member is given in the recording (items.json), and the props' records. */
  private items: ItemsJson["members"] = {};
  private itemTable: ItemTable["items"] = {};
  /** The venue's time-driven objects (loadTimed), once loaded. */
  private timed: TimedAssets | null = null;
  /** Showing the stream's own camera (setOnAir) and its track (camera.json), once loaded. */
  private onAir = false;
  private cameraTrack: CameraJson | null = null;
  /** The song timelines' cameras (index.json timelineCameras), shown on air while the switcher is on Timeline. */
  private timelineCams: TimelineCameraPlayer | null = null;
  /** Members' bone positions (Unity world) for this frame, worked out on demand for the aimed lights and timeline camera. */
  private boneCache = new Map<number, Vec3[] | null>();
  /** What the aimed lights read from the stage (DmxEngine.aim), and boneWorldAt's muscle buffer. */
  private lookAtEnv: LookAtEnv = {
    bone: (cid, bone, t) => this.boneWorldAt(cid, bone, t),
    node: (pid) => this.dmxRender?.nodePose(pid) ?? null,
  };
  private aimMuscles = new Float32Array(MUSCLE_COUNT);
  /** The venue's bounds when it is a room (see setCamera), and the last camera preset chosen. */
  private roomBox: THREE.Box3 | null = null;
  private lastPreset: CameraPreset = "front";
  /** The user orbited since the last preset (a room loading late then leaves the view alone). */
  private cameraTouched = false;
  /** A With×MEETS room's props (props.json): each spawn's prefab root, placed under the venue. */
  private roomProps: {
    entry: PropEntry; root: THREE.Object3D; rest: { position: THREE.Vector3; quaternion: THREE.Quaternion }; screens: TvScreens | null;
  }[] = [];
  /** One placed holder per member and prop id ("cid:item"), its model added once loaded. */
  private itemHolders = new Map<string, THREE.Object3D>();
  /** Avatar and face JSONs per costume (small; shared by every member who wears or performs in it). */
  private avatars = new Map<string, Promise<AvatarJson>>();
  private faceJsons = new Map<string, Promise<FaceJson | null>>();
  /** Avatar humanScale per costume, once its avatar JSON has loaded (see stageRoot). */
  private humanScales = new Map<string, number>();
  /** Face JSONs that have loaded (null: the costume has none), for remapping expressions. */
  private faceReady = new Map<string, FaceJson | null>();
  /** Scratch for a reassigned slot's own position. */
  private slotPos: Vec3 = [0, 0, 0];
  /** Load costumes only as needed and free idle ones (phones/tablets; see RIG_IDLE_MS). */
  readonly lowMemory = isTouch();
  private lastRigSweep = 0;
  /** Costumes freed so far (lowMemory), for the debug overlay. */
  freedRigs = 0;
  /** Largest costume texture side (0 = as exported). */
  readonly textureCap = this.lowMemory ? TEXTURE_CAP_PX : 0;
  /**
   * Load costumes' ASTC versions (<id>_astc.glb: the game's own compressed textures, ~22 MB of GPU memory
   * per costume instead of 100-200 MB decoded) where the GPU has ASTC: iPhones, Android, Apple Silicon.
   * Elsewhere, or for a costume without one, <id>.glb. `?astc=0` turns it off to compare.
   */
  useAstc: boolean;
  private capper: TextureCapper | null = null;

  constructor(
    private container: HTMLElement,
    private store: ChunkStore,
    private index: LiveIndex,
    private assetBase: string,
    private liveBase: string,
  ) {
    const fixed = stageCameras(index.stage);
    this.fixedCams = fixed ? { arena: new FixedCamera(fixed.arena), stand: new FixedCamera(fixed.stand) } : null;
    this.lips = new LipStore(liveBase, index.chunkSeconds);
    this.subs = new SubBoneStore(liveBase, index.chunkSeconds);
    fetch(`${liveBase}/expressions.json`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((e) => {
        this.expressions = e;
        this.invalidate();
      })
      .catch(() => undefined);
    // both optional: lives exported before items.json, or a store without the props
    fetch(`${liveBase}/items.json`)
      .then((r) => (r.ok ? (r.json() as Promise<ItemsJson>) : null))
      .then((j) => {
        if (j) this.items = j.members;
        this.invalidate();
      })
      .catch(() => undefined);
    if (index.timelineCameras?.length) this.timelineCams = new TimelineCameraPlayer(liveBase, () => this.invalidate());
    if (index.camera) {
      fetch(`${liveBase}/camera.json`)
        .then((r) => (r.ok ? (r.json() as Promise<CameraJson>) : null))
        .then((j) => {
          this.cameraTrack = j;
          this.invalidate();
        })
        .catch(() => undefined);
    }
    fetch(`${assetBase}/item/items.json`)
      .then((r) => (r.ok ? (r.json() as Promise<ItemTable>) : null))
      .then((j) => {
        if (j) this.itemTable = j.items;
        this.invalidate();
      })
      .catch(() => undefined);
    // stencil: the game's toon materials use it (brows and eyes show through the fringe)
    this.renderer = new THREE.WebGLRenderer({ antialias: true, stencil: true });
    useLiveLighting();
    this.renderer.setPixelRatio(this.pixelRatio());
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // the ASTC costumes are raw-format KTX2 (no Basis transcoder needed)
    this.loader.setKTX2Loader(this.ktx2.detectSupport(this.renderer));
    this.useAstc = this.renderer.extensions.has("WEBGL_compressed_texture_astc");
    this.bloomSupported = InspixBloom.supported(this.renderer);
    this.mirrorCamera.matrixAutoUpdate = false;
    this.mirrorCamera.matrixWorldAutoUpdate = false;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = "block";
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    // the idol camera's gestures drive it or the Arena / Stand view; neither while the costume picker has the canvas
    this.idolInput = new IdolCameraInput(
      this.renderer.domElement,
      () => (this.lent ? null : this.fanCamActive ? this.idolCam : this.fixedView ? (this.fixedCams?.[this.fixedView] ?? null) : null),
      () => this.invalidate(),
    );
    this.controls.enableDamping = true;
    this.controls.target.set(0, 1.0, 0);
    this.controls.addEventListener("change", () => this.invalidate());
    this.controls.addEventListener("start", () => (this.cameraTouched = true)); // the user grabbed the view

    this.scene.background = new THREE.Color("#10131b");
    // Scene lights for the plain look and costumes exported without their Unity materials; the
    // game's toon materials take ChLight and the venue's ambient from memberToon.ts instead.
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#2a2f3d", 1.4));
    const sun = new THREE.DirectionalLight("#ffffff", 1.6);
    sun.position.set(3, 8, 6);
    this.scene.add(sun);
    this.floor = new THREE.Mesh(new THREE.CircleGeometry(14, 64), new THREE.MeshBasicMaterial({ color: "#1b2030" }));
    this.floor.rotation.x = -Math.PI / 2;
    this.scene.add(this.floor);
    this.grid = new THREE.GridHelper(28, 28, "#3a4258", "#262c3c");
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity = 0.6;
    this.scene.add(this.grid);

    const g = new Uint8Array([90, 90, 90, 255, 255, 255, 255, 255]);
    this.gradient = new THREE.DataTexture(g, 2, 1, THREE.RGBAFormat);
    this.gradient.magFilter = THREE.NearestFilter;
    this.gradient.minFilter = THREE.NearestFilter;
    this.gradient.needsUpdate = true;

    for (const m of index.members) {
      const color = new THREE.Color(MEMBER_COLORS[m.characterId] ?? "#ffffff");
      const skeleton = new THREE.LineSegments(
        new THREE.BufferGeometry(),
        new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }),
      );
      skeleton.renderOrder = 1000; // after the ghosts, whose render order goes up with their count
      this.scene.add(skeleton);
      // the recording's FootShadowManipulator (exports before it was decoded have none: no shadow)
      const shadow = m.footShadow ? new FootShadow() : null;
      if (shadow) this.scene.add(shadow.mesh);
      const costumes = m.costumes.map((c) => ({ ...c, root: c.root ?? LEGACY_ROOT, rootRotation: c.rootRotation ?? [0, 0, 0, 1] as Quat }));
      this.members.set(m.characterId, {
        cid: m.characterId, name: m.name, costumes, worn: costumes, source: m.characterId,
        visibility: m.visibility ?? [], onStage: true, rigs: new Map(), ready: new Map(), failed: new Set(),
        active: null, skeleton, hips: new THREE.Vector3(), facing: new THREE.Vector3(0, 0, 1),
        visible: true, present: false, drawnAlpha: 0, pose: null, bounds: new THREE.Sphere(new THREE.Vector3(), 0), height: 0, heldItems: new Set(),
        shadow, shadowChanges: m.footShadow,
      });
    }
    this.resize();
    this.setCamera("front");
  }

  dispose() {
    for (const r of this.realtimeProbes) r.dispose();
    this.realtimeProbes = [];
    this.idolInput.dispose();
    this.disposed = true;
    this.controls.dispose();
    for (const b of this.bloomViews) b.dispose();
    this.capper?.dispose();
    this.ktx2.dispose();
    for (const m of this.members.values()) m.shadow?.dispose();
    this.timed?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private pixelRatio(): number {
    return Math.min(window.devicePixelRatio, 2) * this.resolution;
  }

  /** Render at a fraction of the screen's resolution (1 = full). */
  setResolution(scale: number) {
    if (scale === this.resolution) return;
    this.resolution = scale;
    this.renderer.setPixelRatio(this.pixelRatio());
    this.resize();
  }

  resize() {
    if (this.lent) return; // the costume picker's preview has the canvas; release() resizes it back
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = "100%";
    this.renderer.domElement.style.height = "100%";
    this.layout();
    // setSize clears the canvas; redraw now so a capped frame rate doesn't show it blank
    if (!this.disposed && this.time) this.render();
    this.invalidate();
  }

  /**
   * Viewports in CSS pixels: the whole canvas, or with split on the left half for the main camera
   * and the right half for the back camera. Sets each camera's aspect and projection (every frame,
   * so toggling split needs no extra call). The main view is mirrored at render time when `mirror`.
   */
  private layout(): View[] {
    const { x: width, y: h } = this.renderer.getSize(new THREE.Vector2());
    const half = this.split ? Math.floor(width / 2) : width;
    const views: View[] = [{ cam: this.camera, x: 0, w: half, h, mirror: this.mirror }];
    if (this.split) views.push({ cam: this.backCamera, x: half, w: width - half, h, mirror: false });
    for (const v of views) {
      v.cam.aspect = Math.max(1, v.w) / Math.max(1, h);
      v.cam.updateProjectionMatrix();
    }
    return views;
  }

  /**
   * Render the main view, and with split on the back view beside it: the main camera rotated 180°
   * about the vertical through the target (same height and distance), so orbit, zoom, follow and fan
   * cam all carry over to it.
   */
  private render() {
    if (this.split) {
      const back = this.backCamera;
      const target = this.controls.target;
      const eye = this.camera.position;
      back.fov = this.camera.fov;
      back.near = this.camera.near;
      back.far = this.camera.far;
      back.position.set(2 * target.x - eye.x, eye.y, 2 * target.z - eye.z);
      back.lookAt(target);
    }
    const views = this.layout();
    const bloom = this.bloom && this.venueBloom && this.bloomSupported && !!this.venue?.visible;
    // free the HDR targets (hundreds of MB at 4K) while unused, and the back view's without split
    for (let i = bloom ? views.length : 0; i < this.bloomViews.length; i++) this.bloomViews[i]?.dispose();
    this.bloomViews.length = bloom ? Math.min(this.bloomViews.length, views.length) : 0;
    const draw = (cam: THREE.Camera, i: number, v: View) => {
      if (!bloom) return this.renderer.render(this.scene, cam);
      this.bloomViews[i] ??= new InspixBloom(InspixBloom.samples(this.renderer));
      this.bloomViews[i].render(this.renderer, this.scene, cam, v.w, v.h);
    };
    this.renderer.setScissorTest(this.split);
    this.culled = { members: 0, outlines: 0 };
    // Every renderer.render() works out all the world matrices again (~7,400 nodes with the venue, ~0.8 ms),
    // and a frame has several: the pools' depth pass (one per cull side), split view's back view. Posing
    // is done by now, so work them out once here and let every pass reuse them (a mirrored first view
    // works out its own before anything reads them).
    if (views[0]?.mirror) this.scene.matrixWorldAutoUpdate = false;
    else this.updateWorld();
    try {
      this.drawViews(views, draw, bloom);
    } finally {
      this.scene.matrixWorldAutoUpdate = true;
      this.renderer.setScissorTest(false);
    }
  }

  private drawViews(views: View[], draw: (cam: THREE.Camera, i: number, v: View) => void, bloom: boolean) {
    for (const [i, v] of views.entries()) {
      // the cameras aren't in the scene: OrbitControls and the back camera's lookAt leave their world
      // matrix a frame old, which the pools' depth (its redraw check and inverse view) would read
      v.cam.updateMatrixWorld();
      this.renderer.setViewport(v.x, 0, v.w, v.h);
      this.renderer.setScissor(v.x, 0, v.w, v.h);
      this.prepareView(v.cam); // in unmirrored stage space: the mirror is applied below
      // where the view lands in the target the scene is drawn into (the bloom source starts at 0)
      this.dmxViewport.set(bloom ? 0 : v.x, 0, v.w, v.h);
      if (!v.mirror) {
        if (this.venue?.visible) this.dmxRender?.beforeRender(this.renderer, this.scene, v.cam, this.dmxViewport, i);
        draw(v.cam, i, v);
        continue;
      }
      const mc = this.mirrorCamera;
      mc.fov = v.cam.fov;
      mc.near = v.cam.near;
      mc.far = v.cam.far;
      mc.aspect = v.cam.aspect;
      mc.updateProjectionMatrix();
      mc.matrixWorld.copy(MIRROR_X).multiply(v.cam.matrixWorld).multiply(MIRROR_X);
      mc.matrixWorldInverse.copy(mc.matrixWorld).invert();
      // the toon shaders' light direction is a uniform, so mirror it with the scene
      const light = toonGlobals._MainLightPosition.value as THREE.Vector4;
      light.x = -light.x;
      this.scene.scale.x = -1;
      try {
        this.updateWorld(); // the mirrored draw (and the decals' object space) needs the mirrored matrices
        if (this.venue?.visible && this.dmxRender) this.dmxRender.beforeRender(this.renderer, this.scene, mc, this.dmxViewport, i);
        draw(mc, i, v);
      } finally {
        this.scene.scale.x = 1;
        light.x = -light.x;
        this.updateWorld(); // the next view, and posing next frame, read world matrices
      }
    }
  }

  /**
   * Work out the world matrices while render() has turned the renderer's own update off. The flag also
   * keeps updateMatrixWorld() from recomputing the scene's own matrix (the mirror's scale), so lift it:
   * inside render(), update the scene through this, never scene.updateMatrixWorld() directly.
   */
  private updateWorld() {
    this.scene.matrixWorldAutoUpdate = true;
    this.scene.updateMatrixWorld();
    this.scene.matrixWorldAutoUpdate = false;
  }

  /**
   * Per-view visibility and order: hide whoever blocks this camera's fan-cam shot, and sort the
   * ghosted members back to front, each one's depth twins just before her colour (see depthTwin).
   */
  private prepareView(cam: THREE.PerspectiveCamera) {
    const ghosts: Member[] = [];
    const cull = this.cullMembers;
    if (cull) {
      TMP_FRUSTUM.setFromProjectionMatrix(TMP_PROJ.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    }
    const culled = this.culled; // summed over the frame's views (render resets it)
    for (const m of this.members.values()) {
      const model = m.active?.model;
      if (!model || m.drawnAlpha <= 0) continue;
      const seen = !cull || !m.active!.warm || m.bounds.radius <= 0 || TMP_FRUSTUM.intersectsSphere(m.bounds);
      if (!seen) culled.members++;
      model.visible = seen;
      if (model.visible) m.active!.warm = true;
      // her outlines, unless she's too small in this view for them to show
      const thin = cull && model.visible && m.bounds.radius > 0 && this.pxTall(m.height, m.bounds.center, cam) < OUTLINE_MIN_PX;
      if (thin) culled.outlines++;
      for (const l of m.active!.looks) if (l.outline) l.outline.visible = (l.outlineOn ?? true) && !thin;
      if (model.visible && m.drawnAlpha < 0.999) ghosts.push(m);
    }
    const d = (m: Member) => m.hips.distanceToSquared(cam.position);
    ghosts.sort((a, b) => d(b) - d(a));
    ghosts.forEach((m, i) => {
      // all of her depth twins, then her colour in the game's queue order (outlines after their pass)
      const k = GHOST_ORDER * (i + 1);
      for (const l of m.active!.looks) {
        if (l.depth) l.depth.renderOrder = k;
        l.mesh.renderOrder = k + 1 + l.order;
        if (l.outline) l.outline.renderOrder = k + 1.5 + l.order;
      }
    });
  }

  /**
   * Fan cam: the game's idol camera on one member (idolCamera.ts IdolCamera, the player's LiveCameraType 4):
   * 5 m audience-side of her head, trailing her, with the game's drag / right-drag / wheel gestures
   * instead of orbiting. null turns it off.
   */
  fanCam(cid: number | null) {
    if (cid !== null && this.fixedView) this.fixedView = null;
    this.follow = cid;
    this.fanCamActive = cid !== null;
    this.idolCam.reset(); // SetTargetIdol / Enable: the default framing
    this.idolInput.enabled = this.fanCamActive || this.fixedView !== null;
    this.controls.enabled = !this.fanCamActive && !this.onAir && !this.fixedView;
    if (!this.fanCamActive) {
      this.camera.fov = DEFAULT_FOV;
      this.camera.up.set(0, 1, 0);
      this.camera.updateProjectionMatrix();
      this.setCamera(this.lastPreset);
    }
    this.invalidate();
  }

  /** A member's head and hips in Unity world space for the game's cameras, or null while she isn't on stage. */
  private focusTarget(cid: number): FocusTarget | null {
    const m = this.members.get(cid);
    const head = this.boneWorld(cid, 10); // HumanBodyBones.Head
    return m?.present && head ? { head, hips: [-m.hips.x, m.hips.y, m.hips.z] } : null;
  }

  /** The venue's fixed views the camera menu can offer: Arena and Stand, when its settings were exported. */
  get fixedViews(): FixedView[] {
    return this.fixedCams ? ["arena", "stand"] : [];
  }

  /**
   * The game's Arena view or Stand view (LiveCameraType 2 / 3, FesLiveFixedCamera): the venue's fixed camera,
   * reset to its default framing, which the idol camera's gestures turn, slide and zoom within its limits.
   * null hands the view back to the last preset.
   */
  setFixedView(view: FixedView | null) {
    if (view && !this.fixedCams) return;
    if (view) {
      if (this.onAir) this.setOnAir(false);
      if (this.fanCamActive) {
        this.fanCamActive = false;
        this.follow = null;
      }
      this.fixedCams![view].reset(); // Enable → ResetToDefaultAngle
    }
    this.fixedView = view;
    this.idolInput.enabled = view !== null || this.fanCamActive;
    this.controls.enabled = !view && !this.fanCamActive && !this.onAir;
    if (!view) {
      this.camera.fov = DEFAULT_FOV;
      this.camera.up.set(0, 1, 0);
      this.camera.updateProjectionMatrix();
      this.setCamera(this.lastPreset);
    }
    this.invalidate();
  }

  setCamera(preset: CameraPreset) {
    if (this.fixedView) {
      // a preset takes the view back from the Arena / Stand camera
      this.fixedView = null;
      this.idolInput.enabled = this.fanCamActive;
      this.controls.enabled = !this.fanCamActive && !this.onAir;
      this.camera.fov = DEFAULT_FOV;
      this.camera.up.set(0, 1, 0);
      this.camera.updateProjectionMatrix();
    }
    if (this.onAir) this.setOnAir(false); // a preset takes the view back from the stream's camera
    this.lastPreset = preset;
    this.cameraTouched = false;
    const target = new THREE.Vector3(0, 1.0, 0);
    const a = this.audience.clone().setY(0).normalize();
    const side = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), a);
    const pos = {
      front: a.clone().multiplyScalar(12).add(new THREE.Vector3(0, 1.4, 0)),
      back: a.clone().multiplyScalar(-12).add(new THREE.Vector3(0, 1.8, 0)),
      left: side.clone().multiplyScalar(-11).add(new THREE.Vector3(0, 1.4, 0)),
      right: side.clone().multiplyScalar(11).add(new THREE.Vector3(0, 1.4, 0)),
      top: a.clone().multiplyScalar(0.01).add(new THREE.Vector3(0, 16, 0)),
    }[preset];
    if (this.follow !== null) {
      const m = this.members.get(this.follow);
      if (m) {
        target.set(m.hips.x, 1.0, m.hips.z);
        pos.multiplyScalar(0.45).add(new THREE.Vector3(m.hips.x, 0.3, m.hips.z));
      }
    }
    // a With×MEETS room: the front view is the director's fixed camera from the stream (where the
    // broadcast watched from); the other views stay inside the walls and under the ceiling (the
    // concert distances are outside them), pulling the camera in along its line to the target
    const room = this.showStage && this.venue ? this.roomBox : null;
    const fixed = this.index.cameras?.[0];
    if (room && fixed && preset === "front" && this.follow === null) {
      const [ex, ey] = fixed.euler.map(THREE.MathUtils.degToRad);
      const fwd = toGltfT([Math.sin(ey) * Math.cos(ex), -Math.sin(ex), Math.cos(ey) * Math.cos(ex)]);
      pos.fromArray(toGltfT(fixed.position));
      target.copy(pos).addScaledVector(new THREE.Vector3(...fwd), Math.max(1, Math.abs(pos.z)));
    } else if (room) {
      const d = pos.clone().sub(target);
      let k = 1;
      for (const ax of ["x", "y", "z"] as const) {
        const lim = d[ax] > 0 ? room.max[ax] - 0.3 - target[ax] : room.min[ax] + 0.3 - target[ax];
        if (Math.abs(d[ax]) > 1e-6 && d[ax] * lim >= 0) k = Math.min(k, lim / d[ax]);
      }
      pos.copy(target).addScaledVector(d, Math.max(0.01, k)); // a floor only against a degenerate box
    }
    this.camera.position.copy(pos);
    this.controls.target.copy(target);
    this.controls.update();
  }

  private visibleAt(m: Member, t: number): boolean {
    let v = true;
    for (const e of m.visibility) {
      if (e.t > t) break;
      v = e.visible;
    }
    return v;
  }

  /** Character ids on stage at the last update. */
  onStageMembers(): Set<number> {
    return new Set([...this.members.values()].filter((m) => m.onStage).map((m) => m.cid));
  }

  /**
   * Body position on the stage (Unity space) from a packet's. The game spawns each costume's
   * avatar at a root carried in the stream (CharacterModelInitialData, in the index as
   * root/rootRotation), never moves its anchor in these lives, and applies the packet with
   * HumanPoseHandler.SetHumanPose (MotionController.UpdateHumanoidParameters), whose bodyPosition is
   * relative to that root and normalized by the avatar's humanScale.
   *
   * A costume from the cast scales the height by its own avatar (so her feet stay on the floor) but
   * the ground position by the recorded one's, so a taller or shorter body keeps the recorded formation
   * instead of spreading or closing it. Both are the same without one. A reassigned slot (cast source)
   * stands where her own recording puts her, from the slot's position track. Null while that isn't
   * loaded.
   */
  private stageRoot(m: Member, c: Member["costumes"][number], t: number, pos: Vec3, out: Vec3): Vec3 | null {
    const height = this.humanScales.get(outfitOf(c.costume)) ?? 1;
    const recorded = this.entryAt(m.costumes, t)?.costume;
    let ground = height;
    if (recorded && recorded !== outfitOf(c.costume)) {
      // setCast loads the recorded costumes' avatars; until then she isn't placed (rather than placed wrong)
      const s = this.humanScales.get(recorded);
      if (s === undefined) return null;
      ground = s;
    }
    let x = pos[0];
    let z = pos[2];
    if (m.source !== m.cid) {
      if (!this.store.samplePosition(m.cid, t, this.slotPos)) return null;
      x = this.slotPos[0];
      z = this.slotPos[2];
    }
    const p = qrot(c.rootRotation, [x * ground, pos[1] * height, z * ground]);
    for (let i = 0; i < 3; i++) out[i] = c.root[i] + p[i];
    return out;
  }

  /** Body rotation on the stage (Unity space): HumanPose.bodyRotation is relative to the root too. */
  private stageRotation(c: Member["costumes"][number], rot: Quat): Quat {
    return qmul(c.rootRotation, rot);
  }

  /**
   * Where member cid's hips are at time t (three.js world space, same placement as update), for
   * looking ahead of the playhead. False while she's off stage, that motion chunk isn't loaded or
   * her costume's avatar (with its humanScale) hasn't arrived.
   */
  positionAt(cid: number, t: number, out: THREE.Vector3): boolean {
    const m = this.members.get(cid);
    const src = m && this.members.get(m.source);
    const c = m && src && this.visibleAt(m, t) && this.visibleAt(src, t) ? this.costumeEntryAt(m, t) : null;
    if (!c || !this.humanScales.has(outfitOf(c.costume)) || !this.store.samplePosition(m!.source, t, this.aheadPos)) return false;
    const r = this.stageRoot(m!, c, t, this.aheadPos, this.aheadRoot);
    if (!r) return false;
    out.set(-r[0], r[1], r[2]); // toGltfT
    return true;
  }

  private entryAt(periods: Member["costumes"], t: number): Member["costumes"][number] | null {
    let c: Member["costumes"][number] | null = null;
    for (const e of periods) if (t >= e.from - 0.5) c = e;
    return c ?? periods[0] ?? null;
  }

  /**
   * The costume period she's drawn in at t: the cast's costume if it gives one, or what she wore if that
   * costume can't be loaded (not exported, a 404).
   */
  private costumeEntryAt(m: Member, t: number): Member["costumes"][number] | null {
    const e = this.entryAt(m.worn, t);
    return e && m.worn !== m.costumes && m.failed.has(e.costume) ? this.entryAt(m.costumes, t) : e;
  }

  /**
   * Override slots' costumes and motion sources (wardrobe.ts). A costume replaces every recorded period
   * (keeping each period's spawn root); a source drives the slot with another performer's recording.
   * Rigs of costumes no longer worn stay cached (lowMemory frees them as usual).
   */
  setCast(cast: Cast) {
    for (const m of this.members.values()) {
      const o = cast.get(m.cid);
      // a cast outfit and/or head: the rig key per recorded period (rigKey: "outfit+head")
      m.worn = o?.costume || o?.head ? m.costumes.map((c) => ({ ...c, costume: rigKey(o.costume ?? c.costume, o.head) })) : m.costumes;
      m.source = o?.source !== undefined && this.members.has(o.source) ? o.source : m.cid;
      if (o?.costume) {
        // the recorded costumes' humanScale places her on the recorded formation (stageRoot)
        for (const c of new Set(m.costumes.map((x) => x.costume))) void this.avatar(c).catch(() => undefined);
      }
      // a costume tried and dropped from the cast: free it (the recorded ones stay, as preload loaded them)
      const keep = new Set([...m.costumes, ...m.worn].map((c) => c.costume));
      for (const [costume, rig] of m.ready) if (!keep.has(costume) && !rig.loading) this.unloadRig(m, costume, rig);
    }
    this.invalidate();
  }

  /** The avatar JSON of a costume (fetched once for the whole stage). */
  private avatar(costume: string): Promise<AvatarJson> {
    let p = this.avatars.get(costume);
    if (!p) {
      p = fetch(`${this.assetBase}/costume/${costume}/${costume}_avatar.json`).then((r) => {
        if (!r.ok) throw new Error(`avatar ${r.status}`);
        return r.json() as Promise<AvatarJson>;
      });
      p.then(
        (av) => {
          this.humanScales.set(costume, av.scale);
          this.invalidate();
        },
        () => setTimeout(() => this.avatars.delete(costume), RETRY_MS), // retried later, not on every frame
      );
      this.avatars.set(costume, p);
    }
    return p;
  }

  /** The face JSON of a costume, or null without one (fetched once for the whole stage). */
  private faceJson(costume: string): Promise<FaceJson | null> {
    let p = this.faceJsons.get(costume);
    if (!p) {
      // a 404 means the costume has no face rig; other failures are asked for again later
      let failed = false;
      p = fetch(`${this.assetBase}/face/${costume}_face.json`)
        .then((r) => {
          if (r.ok) return r.json() as Promise<FaceJson>;
          if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
          return null;
        })
        .catch(() => {
          failed = true;
          setTimeout(() => this.faceJsons.delete(costume), RETRY_MS);
          return null;
        });
      void p.then((f) => {
        if (!failed) this.faceReady.set(costume, f);
        this.invalidate();
      });
      this.faceJsons.set(costume, p);
    }
    return p;
  }

  /**
   * The recorded expression indices for this rig's face: as they are when the source performer is the
   * same character, else through expressionRemap from her own face (the costume she wore at t), which
   * is loaded on first use (identity until it arrives).
   */
  private faceExpression(rig: Rig, source: Member, t: number) {
    const e = expressionAt(this.expressions[String(source.cid)], t);
    const from = this.entryAt(source.costumes, t)?.costume;
    if (!from || !rig.face || characterOf(from) === characterOf(rig.faceCostume)) return e;
    if (rig.remap?.from !== from || !rig.remap.table) {
      const src = this.faceReady.get(from);
      if (src === undefined) void this.faceJson(from);
      rig.remap = { from, table: src ? expressionRemap(src, rig.face.face) : null };
    }
    const table = rig.remap.table;
    return table ? { next: table[e.next] ?? 0, last: table[e.last] ?? 0, w: e.w } : e;
  }

  /** The costume a member wears in the recording at the time last drawn (the picker's "As recorded"). */
  recordedCostume(cid: number): string | null {
    const m = this.members.get(cid);
    return m ? (this.entryAt(m.costumes, this.time) ?? m.costumes[0])?.costume ?? null : null;
  }

  private costumeAt(m: Member, t: number): string | null {
    return this.costumeEntryAt(m, t)?.costume ?? null;
  }

  /**
   * A costume's model, ready to draw: the ASTC GLB where the GPU takes it (else, or on any failure, the
   * plain one), with the game's toon materials when the export carries the Unity materials.
   */
  private async loadModel(costume: string): Promise<{ model: THREE.Object3D; game: GameCostume | null; astc: boolean } | null> {
    const dir = `${this.assetBase}/costume/${costume}`;
    const urls = [...(this.useAstc ? [`${dir}/${costume}_astc.glb`] : []), `${dir}/${costume}.glb`];
    for (const url of urls) {
      try {
        const g = await this.loader.loadAsync(url);
        if (this.disposed) return null;
        const cap = this.textureCap;
        const capper = cap ? (this.capper ??= new TextureCapper(this.renderer)) : null;
        const loadTexture = (i: number) =>
          (g.parser.getDependency("texture", i) as Promise<THREE.Texture>).then((tex) =>
            capper && !this.disposed ? capper.cap(tex, cap) : tex,
          );
        // an ASTC export keeps Unity's bottom-up texture rows (export_astc.py)
        const astc = g.scene.userData.textureRows === "unity";
        // the game's toon shading when the export carries the Unity materials, else MeshToon
        const game = hasUnityMaterials(g.scene) ? await prepareLiveCostume(g.scene, loadTexture, astc) : null;
        return { model: g.scene, game, astc };
      } catch (e) {
        if (url === urls[urls.length - 1]) throw e;
        if (!url.endsWith("_astc.glb") || !String(e).includes("404")) console.warn(`[live] ${costume}: ${url} failed, using the plain GLB`, e);
      }
    }
    return null;
  }

  /** Load a member's rig for a worn key: an outfit costume, or "outfit+head" (wardrobe.rigKey). */
  private loadRig(m: Member, costume: string): Promise<Rig | null> {
    if (!m.rigs.has(costume)) {
      const outfit = outfitOf(costume);
      const p = (async () => {
        const av = await this.avatar(outfit);
        // the 2023 SyncMotionData lives recorded rotations whose twist is already placed (twistDistribution false)
        const solver = new HumanoidSolver(av, this.index.twistDistribution !== false);
        this.humanScales.set(outfit, av.scale);
        // Publish a skeleton-capable rig as soon as the tiny avatar JSON arrives so on-stage
        // performers appear immediately as skeletons while their multi-MB GLB streams in.
        const rig: Rig = {
          costume,
          faceCostume: outfit,
          facePairs: null,
          solver,
          model: null,
          loading: true,
          nodes: av.nodes.map(() => null),
          copyFaceBones: null,
          face: null,
          sub: { move: [], rotate: [] },
          subRest: { move: [], rotate: [] },
          subBones: null,
          looks: [],
          lookKey: "",
          slots: [],
          trackBindings: new Map(),
          lastUsed: performance.now(),
          textureBytes: 0,
          astc: false,
        };
        m.ready.set(costume, rig);
        this.invalidate(); // the skeleton can be drawn now

        const built = await this.buildModel(costume, av, m.name, MEMBER_COLORS[m.cid] ?? "#ffffff");
        if (this.disposed) {
          rig.loading = false;
          return rig;
        }
        if (built) {
          const { model } = built;
          rig.astc = built.astc;
          rig.looks = built.looks;
          rig.slots = built.slots;
          rig.faceCostume = built.faceCostume;
          rig.copyFaceBones = built.copyFaceBones;
          rig.facePairs = built.facePairs;
          model.visible = false;
          this.scene.add(model);
          const byName = (n: string) => model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(n)) ?? null;
          const sub = { move: (av.subBones?.move ?? []).map(byName), rotate: (av.subBones?.rotate ?? []).map(byName) };
          rig.nodes = av.nodes.map((n) => byName(n.name));
          rig.face = built.face ? new FaceRig(built.face, model) : null;
          rig.sub = sub;
          rig.subRest = {
            move: sub.move.map((n) => n?.position.clone() ?? null),
            rotate: sub.rotate.map((n) => n?.quaternion.clone() ?? null),
          };
          // the game's SubBoneController, for frames the stream has no helper bones for (sub-bones off, a gap):
          // set up now, at rest; the hand takes the forearm's twist, so resting helpers would pinch the wrist
          rig.subBones = this.index.twistDistribution !== false ? createSubBoneController(model) : null;
          rig.lookKey = "";
          rig.model = model;
          rig.textureBytes = textureBytes(model, rig.looks);
        }
        rig.loading = false;
        this.invalidate();
        return rig;
      })().catch((e) => {
        console.warn(`[live] ${m.name} ${costume}:`, e);
        m.failed.add(costume);
        return null;
      });
      m.rigs.set(costume, p);
    }
    return m.rigs.get(costume)!;
  }

  /**
   * A worn key's model, ready to draw but not in the scene: the outfit's game looks in the colour of whoever's
   * face it shows, with the head's face rig and hair grafted on (graftHead) when the key has one. A head that
   * fails to load or graft leaves the outfit with its own. null if the outfit can't load (or the stage is gone).
   */
  private async buildModel(key: string, av: AvatarJson, who: string, fallbackColor: string): Promise<BuiltModel | null> {
    const outfit = outfitOf(key);
    const head = faceOf(key) !== outfit ? faceOf(key) : null;
    const donorPromise = head
      ? Promise.all([this.loadModel(head), this.avatar(head), this.faceJson(head)]).catch((e) => {
          console.warn(`[live] ${who} head ${head}:`, e);
          return null;
        })
      : null;
    const ownFace = head ? null : this.faceJson(outfit);
    const [loaded, donorParts] = await Promise.all([this.loadModel(outfit), donorPromise]);
    const [donor, donorAv, donorFace] = donorParts?.[0] ? donorParts : [null, null, null];
    if (!loaded || this.disposed) return null;
    const { model, game } = loaded;
    // the plain look in the colour of whoever the face belongs to (a cast costume can be another's)
    const color = MEMBER_COLORS[characterOf(donor ? head! : outfit)] ?? fallbackColor;
    const built: BuiltModel = {
      model,
      astc: loaded.astc,
      looks: game ? this.gameLooks(game, color, loaded.astc) : this.toonify(model, color),
      slots: game?.slots ?? [],
      copyFaceBones: null,
      facePairs: null,
      faceCostume: outfit,
      face: null,
    };
    const own = liveFaceCopier(model, av);
    built.copyFaceBones = own?.copy ?? null;
    built.facePairs = own?.pairs ?? null;
    if (donor && donorAv) {
      const donorLooks = donor.game ? this.gameLooks(donor.game, color, donor.astc) : this.toonify(donor.model, color);
      const grafted = this.graftHead(built, key, av, donor.model, donorLooks, donor.game?.slots ?? [], donorAv);
      if (grafted) {
        built.faceCostume = head!;
        built.copyFaceBones = grafted.copyFaceBones;
        built.facePairs = grafted.copyFaceBones ? grafted.pairs : null;
      }
    }
    built.face = built.faceCostume === head ? donorFace : await (ownFace ?? this.faceJson(outfit));
    return built;
  }

  /**
   * A worn key's model for the costume picker's preview (costumePreview.ts), built like a stage rig (game looks,
   * grafted head) but not in the stage's scene, with its costume look on. `free` releases what only it uses.
   */
  async previewModel(key: string): Promise<PreviewModel | null> {
    for (const m of this.members.values()) {
      const rig = m.ready.get(key);
      if (rig?.model && !rig.loading) return this.cloneRig(rig);
    }
    const av = await this.avatar(outfitOf(key));
    const built = await this.buildModel(key, av, "preview", "#ffffff");
    if (!built) return null;
    this.applyLook(built.looks, false, 1);
    return {
      model: built.model, face: built.face, copyFaceBones: built.copyFaceBones, faceCostume: built.faceCostume,
      subBones: createSubBoneController(built.model),
      cutouts: cutoutsOf(built.looks), free: () => this.freeParts([built.model], built.looks),
    };
  }

  /**
   * A costume already on stage, copied for the preview without downloading or uploading anything again: the
   * clone shares the rig's geometry and textures (one renderer, see lendRenderer) and has its own skeleton,
   * materials (their object space bound to its own root bones) and morph weights, at rest where the stage
   * posed the rig (props left out, helper bones at their rest pose).
   */
  private cloneRig(rig: Rig): PreviewModel {
    const src = rig.model!;
    const holders = new Set(this.itemHolders.values());
    const held = src.children.filter((c) => holders.has(c));
    for (const h of held) src.remove(h);
    const model = cloneSkinned(src);
    const twin = new Map<THREE.Object3D, THREE.Object3D>();
    const walk = (a: THREE.Object3D, b: THREE.Object3D) => {
      twin.set(a, b);
      a.children.forEach((c, i) => walk(c, b.children[i]));
    };
    walk(src, model); // before the props go back: the clone has the same children as the source now
    for (const h of held) src.add(h);
    model.position.set(0, 0, 0);
    model.quaternion.identity();
    model.scale.set(1, 1, 1);
    model.visible = true;
    rig.sub.move.forEach((n, i) => n && rig.subRest.move[i] && twin.get(n)!.position.copy(rig.subRest.move[i]!));
    rig.sub.rotate.forEach((n, i) => n && rig.subRest.rotate[i] && twin.get(n)!.quaternion.copy(rig.subRest.rotate[i]!));
    // own materials (ghost alpha, object space), sharing the stage's textures
    const materials: THREE.Material[] = [];
    const own = (m: THREE.Material) => {
      const c = m.clone();
      const uniforms = (m as THREE.ShaderMaterial).uniforms;
      const copied = (c as THREE.ShaderMaterial).uniforms;
      if (uniforms) {
        for (const k in uniforms) {
          // the same textures (no second upload), and the shared light and time globals (clone() copies them)
          if (toonGlobals[k] && uniforms[k] === toonGlobals[k]) copied[k] = toonGlobals[k];
          else if ((uniforms[k].value as THREE.Texture | null)?.isTexture) copied[k].value = uniforms[k].value;
        }
      }
      materials.push(c);
      return c;
    };
    const rebind = (orig: THREE.Mesh, copy: THREE.Mesh) => {
      const space = objectSpaceOf(orig);
      if (space) bindObjectSpace(copy, twin.get(space) ?? null);
    };
    const looks = rig.looks.map((l): LookMesh => {
      const mesh = twin.get(l.mesh) as THREE.Mesh;
      const outline = l.outline ? (twin.get(l.outline) as THREE.Mesh) : null;
      const costume = l.costume.map(own);
      if (outline) {
        outline.material = own(l.outline!.material as THREE.Material);
        outline.morphTargetInfluences = mesh.morphTargetInfluences; // the outline follows the face's expression
        rebind(l.outline!, outline);
      }
      const depth = l.depth ? (twin.get(l.depth) as THREE.Mesh) : null;
      if (depth) depth.morphTargetInfluences = mesh.morphTargetInfluences;
      if (l.objectSpace) rebind(l.mesh, mesh);
      return {
        ...l, mesh, outline, costume, plain: costume, depth, objectSpace: l.objectSpace ? mesh.onBeforeRender : null,
      };
    });
    this.applyLook(looks, false, 1);
    const skeletons = new Set<THREE.Skeleton>();
    model.traverse((o) => {
      const sk = (o as THREE.SkinnedMesh).skeleton;
      if (sk) skeletons.add(sk);
    });
    // while it's shown, unloading the rig must leave the geometry and textures they share (freeParts keeps them)
    this.clones.add(model);
    return {
      model,
      face: rig.face?.face ?? null,
      copyFaceBones: rig.facePairs ? createFaceBonesCopier(model, rig.facePairs) : null,
      faceCostume: rig.faceCostume,
      // the stage rig recorded its rest pose at build; the clone inherits it with the userData
      subBones: createSubBoneController(model),
      cutouts: cutoutsOf(looks),
      free: () => {
        this.clones.delete(model);
        const onStage = [...this.members.values()].some((m) => [...m.ready.values()].includes(rig));
        if (!onStage) return this.freeParts([model], looks); // the rig went meanwhile: what they shared is the clone's now
        for (const m of materials) m.dispose();
        for (const sk of skeletons) sk.dispose(); // its bone texture; geometry and textures are the rig's
      },
    };
  }

  /** Clones of stage rigs the costume picker shows (cloneRig): what they share isn't freed with the rig. */
  private clones = new Set<THREE.Object3D>();

  /** The costume picker's preview has the renderer (lendRenderer): the stage neither draws nor takes input. */
  private lent = false;

  /**
   * Lend the renderer, canvas and all, to the costume picker's preview (costumePreview.ts), like the game's
   * render studio drawing into the same GPU: costumes already on stage are drawn from the textures they have
   * uploaded instead of a second WebGL context holding copies. The canvas moves into `container`; the stage
   * stops drawing and taking gestures until release() puts it back. The modal covers the stage meanwhile.
   */
  lendRenderer(container: HTMLElement): { renderer: THREE.WebGLRenderer; release: () => void } {
    this.lent = true;
    const controls = this.controls.enabled;
    this.controls.enabled = false;
    // full resolution for one small figure, under the venue's base light (the songs' light tracks set their own)
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const light = LIGHT_GLOBALS.map((k) => (toonGlobals[k].value as THREE.Vector4).clone());
    useLiveLighting();
    const canvas = this.renderer.domElement;
    const home = { parent: canvas.parentElement ?? this.container, next: canvas.nextSibling };
    container.appendChild(canvas);
    return {
      renderer: this.renderer,
      release: () => {
        if (!this.lent) return;
        this.lent = false;
        if (this.disposed) return; // dispose() took the canvas out; don't put a dead one back
        this.controls.enabled = controls; // off while fan cam or on air drives the camera
        LIGHT_GLOBALS.forEach((k, i) => (toonGlobals[k].value as THREE.Vector4).copy(light[i]));
        this.renderer.setPixelRatio(this.pixelRatio());
        home.parent.insertBefore(canvas, home.next);
        this.renderer.setScissorTest(false);
        this.renderer.autoClear = true;
        this.resize();
      },
    };
  }

  /**
   * Put another costume's head and hair on an outfit (the cast's `head`; the game never mixes them):
   * the outfit's own face rig and hair go, and the donor's face rig (`3d_face_*`) and hair meshes move
   * onto the outfit. Only the bones the recording drives (humanoid and sub-bones) map to the outfit's by
   * name. Every other bone the hair is weighted to (its spring chains and hair roots, even where the
   * outfit has bones of the same name at other offsets) stays the donor's, grafted under its nearest
   * driven ancestor at its offset from it in the donor's rest pose. The hair skins are rebound with the
   * donor's bind inverses, the game materials' object space follows, the donor's looks and avatar-track
   * slots move to the rig, and the rest of the donor is freed. Returns the face copier for the grafted
   * face (the donor's face bones on the outfit's UpperChest, neck, head and eyes), or null if the head
   * can't be grafted, leaving the outfit as it was.
   */
  private graftHead(
    built: BuiltModel, key: string, av: AvatarJson,
    donor: THREE.Object3D, donorLooks: LookMesh[], donorSlots: MemberMaterialSlot[], donorAv: AvatarJson,
  ): { copyFaceBones: (() => void) | null; pairs: FaceBonePairs } | null {
    const model = built.model;
    const name = THREE.PropertyBinding.sanitizeNodeName;
    const prefix = av.nodes[av.hips].name.replace(/Hips$/, ""); // e.g. CerTrA_
    const donorPrefix = donorAv.nodes[donorAv.hips].name.replace(/Hips$/, "");
    const toOutfit = (n: string) => (n.startsWith(donorPrefix) ? prefix + n.slice(donorPrefix.length) : n);
    const driven = new Set(
      [...donorAv.nodes.map((n) => n.name), ...(donorAv.subBones?.move ?? []), ...(donorAv.subBones?.rotate ?? [])].map(name),
    );
    const mapped = (o: THREE.Object3D) => (driven.has(o.name) ? model.getObjectByName(name(toOutfit(o.name))) ?? null : null);
    const isFaceRoot = (o: THREE.Object3D) => o.name.startsWith("3d_face");
    const hairNode = (slots: MemberMaterialSlot[]) => new Set(slots.filter((x) => x.category === 1).map((x) => x.node));
    const inSubtree = (o: THREE.Object3D, roots: THREE.Object3D[]) => {
      for (let p: THREE.Object3D | null = o; p; p = p.parent) if (roots.includes(p)) return true;
      return false;
    };

    // the donor's parts, measured in its rest pose (it has never been posed)
    donor.updateWorldMatrix(true, true);
    const donorHair = hairNode(donorSlots);
    let faceRoot: THREE.Object3D | null = null;
    donor.traverse((o) => { if (!faceRoot && isFaceRoot(o)) faceRoot = o; });
    const hairLooks = donorLooks.filter((l) => {
      const sm = l.mesh as THREE.SkinnedMesh;
      return sm.isSkinnedMesh && (donorHair.has(sm.name) || /^Hair/.test(sm.name));
    });
    const faceLooks = faceRoot ? donorLooks.filter((l) => inSubtree(l.mesh, [faceRoot!])) : [];
    // the bones the hair is weighted to and their ancestors up to a driven bone: the donor's own
    const own = new Set<THREE.Object3D>();
    for (const l of hairLooks) {
      const h = l.mesh as THREE.SkinnedMesh;
      const idx = h.geometry.getAttribute("skinIndex");
      const wt = h.geometry.getAttribute("skinWeight");
      if (!idx || !wt) continue;
      const get = [idx.getX, idx.getY, idx.getZ, idx.getW];
      const weight = [wt.getX, wt.getY, wt.getZ, wt.getW];
      for (let v = 0; v < idx.count; v++) {
        for (let k = 0; k < 4; k++) {
          if (!(weight[k].call(wt, v) > 0)) continue;
          for (let o: THREE.Object3D | null = h.skeleton.bones[get[k].call(idx, v)]; o && o !== donor && !own.has(o) && !mapped(o); o = o.parent) own.add(o);
        }
      }
    }
    // each run of them, and the face rig, hangs from a driven bone
    const tops = [...own].filter((b) => !own.has(b.parent!));
    if (faceRoot) tops.push(faceRoot);
    const anchors = tops.map((n) => {
      let a = n.parent;
      while (a && a !== donor && !mapped(a)) a = a.parent;
      return a && a !== donor ? a : null;
    });
    if (!faceRoot || anchors.includes(null)) {
      console.warn(`[live] ${key}: the head's ${faceRoot ? "hair bones don't hang from the body" : "costume has no face rig"}; keeping the outfit's own`);
      this.freeParts([donor], donorLooks, [model]);
      return null;
    }
    // Unity draws a skinned mesh in its root bone's space (read before the mesh leaves its parent)
    const rootOf = new Map(hairLooks.map((l) => {
      const n: string | undefined = l.mesh.userData.rootBone ?? l.mesh.parent?.userData.rootBone;
      return [l, n ? donor.getObjectByName(name(n)) ?? null : null] as const;
    }));

    // the outfit's own face rig and hair: out of the scene graph, their looks and slots dropped
    const ownHair = hairNode(built.slots);
    const drop: THREE.Object3D[] = [];
    model.traverse((o) => {
      if (isFaceRoot(o) || ((o as THREE.Mesh).isMesh && (ownHair.has(o.name) || /^Hair/.test(o.name)))) drop.push(o);
    });
    const dropped = built.looks.filter((l) => inSubtree(l.mesh, drop));
    for (const l of dropped) if (l.outline) drop.push(l.outline);
    built.looks = built.looks.filter((l) => !dropped.includes(l));
    built.slots = built.slots.filter((x) => !ownHair.has(x.node) && !dropped.some((l) => l.mesh.name === x.node));
    for (const o of drop) o.removeFromParent();

    tops.forEach((n, i) => {
      const anc = anchors[i]!;
      const rel = anc.matrixWorld.clone().invert().multiply(n.matrixWorld);
      mapped(anc)!.add(n);
      rel.decompose(n.position, n.quaternion, n.scale);
    });

    // the hair skins (their outline and depth twins share the skeleton) onto the outfit; bones without
    // weight only need to be somewhere on it
    const meshGroup = model.getObjectByName("Cos")?.parent ?? model;
    const anywhere = (model.getObjectByName(name(av.nodes[av.hips].name)) ?? model) as THREE.Bone;
    const skeletons = new Map<THREE.Skeleton, THREE.Skeleton>();
    const rebind = (mesh: THREE.SkinnedMesh) => {
      let sk = skeletons.get(mesh.skeleton);
      if (!sk) {
        sk = new THREE.Skeleton(mesh.skeleton.bones.map((b) => (own.has(b) ? b : (mapped(b) as THREE.Bone) ?? anywhere)), mesh.skeleton.boneInverses);
        skeletons.set(mesh.skeleton, sk);
      }
      mesh.bind(sk, mesh.bindMatrix);
    };
    const objectSpaced = (mesh: THREE.Mesh | null) =>
      !!mesh && materialList(mesh.material).some((x) => (x as THREE.ShaderMaterial).uniforms?.uObjectToWorld);
    for (const l of hairLooks) {
      meshGroup.add(l.mesh);
      if (l.outline) meshGroup.add(l.outline);
      for (const mesh of [l.mesh, l.outline, l.depth]) if ((mesh as THREE.SkinnedMesh | null)?.isSkinnedMesh) rebind(mesh as THREE.SkinnedMesh);
      const root = rootOf.get(l);
      if (root && objectSpaced(l.mesh)) {
        const space = own.has(root) ? root : mapped(root);
        bindObjectSpace(l.mesh, space);
        l.objectSpace = l.mesh.onBeforeRender;
        if (objectSpaced(l.outline)) bindObjectSpace(l.outline!, space);
      }
    }
    const grafted = [...hairLooks, ...faceLooks];
    built.looks.push(...grafted);
    const graftedNodes = new Set(grafted.map((l) => l.mesh.name));
    built.slots.push(...donorSlots.filter((x) => graftedNodes.has(x.node)));
    this.freeParts(drop, dropped, [model]);
    this.freeParts([donor], donorLooks.filter((l) => !grafted.includes(l)), [model]);

    // FaceBonesCopier for the grafted face: the donor's face bones, the outfit's body bones
    const pairs: FaceBonePairs = {};
    for (const [k, v] of Object.entries(liveFaceBonePairs(donorAv)) as [keyof FaceBonePairs, [string, string]][]) {
      pairs[k] = [v[0], name(toOutfit(v[1]))];
    }
    const spine = pairs.spine03;
    const ok = spine && model.getObjectByName(spine[0]) && model.getObjectByName(spine[1]);
    return { copyFaceBones: ok ? createFaceBonesCopier(model, pairs) : null, pairs };
  }

  /**
   * Swap the exported PBR materials for toon ones, and build the plain-colour alternative: the
   * member's colour with toon shading, keeping only the texture's alpha so hair cards and lace
   * stay cut out instead of turning into solid quads.
   */
  private toonify(root: THREE.Object3D, memberColor: string): LookMesh[] {
    const plainColor = new THREE.Color(memberColor).lerp(new THREE.Color("#ffffff"), 0.35);
    const looks: LookMesh[] = [];
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false; // skinned bounds don't follow the animation
      // EyeLens is the game's (nearly invisible) refraction mesh and EyeShadow is drawn by its own
      // shader; neither has a texture here, so as plain materials they'd paint the eyes flat white.
      if (HIDDEN_MESHES.test(mesh.name) || HIDDEN_MESHES.test(mesh.parent?.name ?? "")) {
        mesh.visible = false;
        return;
      }
      const array = Array.isArray(mesh.material);
      const mats = array ? (mesh.material as THREE.Material[]) : [mesh.material as THREE.Material];
      const look: LookMesh = {
        mesh, array, costume: [], plain: [], base: [], depth: null, twinSrc: [], outline: null, order: 0, objectSpace: null,
      };
      for (const mat of mats) {
        const src = mat as THREE.MeshStandardMaterial;
        const common = {
          map: src.map ?? null, transparent: src.transparent, opacity: src.opacity, alphaTest: src.alphaTest,
          side: src.side, depthWrite: src.depthWrite,
        };
        const unlit = UNLIT.test(mesh.name) || UNLIT.test(src.name);
        const m = unlit ? new THREE.MeshBasicMaterial(common) : new THREE.MeshToonMaterial({ ...common, gradientMap: this.gradient });
        m.name = src.name;
        const plain = this.plainMaterial(src, plainColor);
        if (/EyeHi|Highlight|Lens/i.test(src.name)) {
          m.blending = THREE.AdditiveBlending;
          m.depthWrite = false;
          plain.visible = false; // eye sparkles would read as stray white dots on a flat figure
        }
        look.costume.push(m);
        look.plain.push(plain);
        look.twinSrc.push(m);
        look.base.push({ transparent: m.transparent, opacity: m.opacity });
      }
      mesh.material = array ? look.costume : look.costume[0];
      looks.push(look);
    });
    for (const l of looks) l.depth = this.depthTwin(l); // after the traversal, which would visit them
    return looks;
  }

  /**
   * The plain-colour look of an exported material: the member's colour with toon shading, keeping
   * only the texture's alpha so hair cards and lace stay cut out instead of turning into solid quads.
   */
  private plainMaterial(src: THREE.MeshStandardMaterial, color: THREE.Color): THREE.MeshToonMaterial {
    const plain = new THREE.MeshToonMaterial({
      map: src.map ?? null, transparent: src.transparent, opacity: src.opacity, alphaTest: src.alphaTest,
      side: src.side, depthWrite: src.depthWrite, color, gradientMap: this.gradient,
    });
    plain.name = `${src.name} (plain)`;
    plain.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace(
        "#include <map_fragment>",
        "#ifdef USE_MAP\n\tdiffuseColor.a *= texture2D( map, vMapUv ).a;\n#endif",
      );
    };
    plain.customProgramCacheKey = () => "live-plain-alpha";
    return plain;
  }

  /** Looks for a costume with the game's materials (memberToon.ts), plus the plain alternative. */
  private gameLooks(game: GameCostume, memberColor: string, unityRows = false): LookMesh[] {
    const plainColor = new THREE.Color(memberColor).lerp(new THREE.Color("#ffffff"), 0.35);
    const looks = game.meshes.map((g): LookMesh => {
      const src = g.src as THREE.MeshStandardMaterial;
      // the plain look and the depth twins sample src.map through three's uv transform: flip v for an
      // ASTC export's bottom-up rows (the game shaders ignore the transform; they use UNITY_TEXTURE_ROWS)
      if (unityRows && src.map) {
        src.map.repeat.set(1, -1);
        src.map.offset.set(0, 1);
      }
      const plain = this.plainMaterial(src, plainColor);
      plain.visible = !g.plainHidden;
      return {
        mesh: g.mesh, array: false, costume: [g.mesh.material as THREE.Material], plain: [plain],
        // only the plain look reads base (setLook fades game materials by constant alpha)
        base: [{ transparent: plain.transparent, opacity: plain.opacity }], depth: null, twinSrc: [src], outline: g.outline,
        order: g.order, objectSpace: g.objectSpace,
      };
    });
    for (const l of looks) l.depth = this.depthTwin(l);
    return looks;
  }

  /**
   * Show or hide the venue model (live/stage/<index.stage>.glb), downloading it on first show. It
   * is exported in the same game space as the members, so it goes in at the origin.
   */
  setStage(show: boolean) {
    this.showStage = show;
    const id = this.index.stage;
    if (show && id && !this.venueRequested) {
      this.venueRequested = true;
      this.loader
        .loadAsync(`${this.assetBase}/stage/${id}.glb`)
        .then(async (gltf) => {
          await this.prepareVenue(gltf);
          if (this.disposed) return;
          this.venue = gltf.scene;
          this.scene.add(gltf.scene);
          // a room (the With×MEETS venues, a few metres across) bounds the camera presets
          const box = new THREE.Box3().setFromObject(gltf.scene);
          const size = box.getSize(new THREE.Vector3());
          if (size.x < 20 && size.z < 20) {
            this.roomBox = box;
            // re-frame the preset inside the room, unless the view was taken over meanwhile (the stream's
            // camera, following a member, or the user orbiting)
            if (!this.onAir && this.follow === null && !this.cameraTouched) this.setCamera(this.lastPreset);
          }
          // batch once the lighting tracks (which materials stay apart) and DMX setup (layers) are in
          void Promise.allSettled([this.loadStageLighting(), this.loadDmx(gltf.scene)]).then((loads) => {
            for (const l of loads) if (l.status === "rejected") console.warn(`[live] stage ${id}:`, l.reason);
            this.batchVenue(gltf.scene);
          });
          void this.loadProps(gltf.scene);
          void this.loadTimed(id);
        })
        .catch((e) => console.warn(`[live] stage ${id}:`, e))
        .finally(() => {
          this.venueSettled = true;
          this.applyStage();
        });
    }
    this.applyStage();
  }

  /** The venue model is shown but still downloading. */
  get stageLoading(): boolean {
    return this.showStage && this.venueRequested && !this.venueSettled;
  }

  private applyStage() {
    this.invalidate();
    const shown = this.showStage && !!this.venue;
    if (this.venue) this.venue.visible = shown;
    this.floor.visible = !shown;
    this.grid.visible = !shown;
  }

  /**
   * Swap the venue's exported PBR materials (the Unity shader is in their extras) for unlit ones:
   * the hall is lit by its baked lightmaps, not by the scene lights that shade the members. The
   * game renders in gamma space, so colour factors are read as sRGB like the textures, and three's
   * linear-space product then encodes back to the game's plain product.
   */
  private async prepareVenue(gltf: GLTF, timed = false) {
    // false = the scene has no InspixBloomVolume; older exports don't say (the concert stages all have one)
    if (!timed) this.venueBloom = gltf.scene.userData.bloom !== false;
    const off = new THREE.MeshBasicMaterial({ visible: false });
    const texture = (i: number) => gltf.parser.getDependency("texture", i) as Promise<THREE.Texture>;
    // Reflection probes (export_live_stage.py): six face images each, reflected by the URP Lit variants
    const parser = gltf.parser as unknown as {
      loadImageSource(i: number, loader: THREE.Loader): Promise<THREE.Texture>;
      textureLoader: THREE.Loader;
    };
    type ProbeJson = {
      name: string; intensity: number; faces?: number[]; position?: number[]; boxSize?: number[]; importance?: number;
      realtime?: RealtimeProbeJson;
    };
    const cubeOf = async (faces: number[]) => {
      const images = await Promise.all(faces.map((i) => parser.loadImageSource(i, parser.textureLoader)));
      const cube = new THREE.CubeTexture(images.map((t) => t.image));
      cube.colorSpace = THREE.NoColorSpace;
      cube.needsUpdate = true;
      return cube;
    };
    const realtime: RealtimeProbe[] = [];
    const halfFloat = InspixBloom.supported(this.renderer);
    const probes: ReflectionProbe[] = (await Promise.all(
      ((gltf.scene.userData.reflectionProbes ?? []) as ProbeJson[]).map(async (p): Promise<ReflectionProbe | null> => {
        if (p.realtime) {
          // rendered by the viewer (RealtimeProbe), like the engine does each frame
          const rt = new RealtimeProbe(p.name, p.realtime, p.intensity, p.position, p.boxSize, p.importance, halfFloat);
          realtime.push(rt);
          return rt.probe;
        }
        if (!p.faces) return null;
        return {
          name: p.name, intensity: p.intensity, cube: await cubeOf(p.faces), flip: -1, position: p.position, boxSize: p.boxSize,
          importance: p.importance, users: new Set(),
        };
      }),
    )).filter((p): p is ReflectionProbe => !!p);
    // what URP reflects where no probe covers a renderer: the scene's generated skybox reflection, or
    // (false: 02 and 04 have no skybox) nothing, the engine's default cube, taken to be black
    const skyJson = gltf.scene.userData.skyboxReflection as { faces: number[]; intensity: number } | false | undefined;
    const sky: ReflectionProbe | undefined = skyJson
      ? { name: "skybox", intensity: skyJson.intensity, cube: await cubeOf(skyJson.faces), flip: -1, users: new Set() }
      : skyJson === false ? { name: "skybox (none)", intensity: 0, cube: null, flip: -1, users: new Set() } : undefined;
    if (!timed) {
      this.venueProbes = probes;
      for (const r of this.realtimeProbes) r.dispose();
      this.realtimeProbes = realtime;
      this.probesDirty = true;
    } else for (const r of realtime) r.dispose(); // only the main venue's probes are rendered
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    // a renderer's world bounds (its own geometry), to pick its reflection probe the way Unity does
    gltf.scene.updateMatrixWorld(true);
    const bounds = (mesh: THREE.Mesh) => {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      return mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
    };
    // ChLight (export_live_stage.py): URP Lit surfaces on a layer its culling mask has are lit by it
    const light = gltf.scene.userData.mainLight as MainLight | undefined;
    const hidden = timed ? this.venueHidden : (this.venueHidden = {});
    const convert = async (src: THREE.MeshStandardMaterial, lit: boolean, probe: ReflectionProbe | undefined): Promise<THREE.Material> => {
      src.dispose();
      const shader: string = src.userData.unityShader ?? "";
      // Every additive material here is a light the show's cues drive (DMX beams and their floor
      // decals, Densyoku string and flower lights, blinders, penlights). At rest they're dimmed to
      // nothing, so the static stage leaves them out; the DMX fixtures' own meshes get their
      // materials back from DmxRenderer (loadDmx).
      if (src.userData.additive) return off;
      // Venue exports with the full Unity material (export_live_stage.py): the game's lightbake
      // shading, which the timelines' renderer tracks drive (stageLighting.ts).
      if (isLightbake(src)) return createLightbakeMaterial(src, texture, probe, lit ? light : undefined);
      // With×MEETS rooms: their own background shader (an unlit base × lightmap on uv1)
      if (isRoomBg(src)) return createRoomBgMaterial(src.name, src.userData.unity, texture);
      // RS_Glass (3d_stage_02's dome): its probe's reflection at the glass colour's alpha (the probe is
      // per renderer, below)
      if (isGlass(src) && (probes.length || sky)) return createGlassMaterial(src);
      if (isSkyDome(src)) return createSkyDomeMaterial(src, texture);
      // RS_Ocean (the beach's sea): its probe and tangents are per renderer, below
      if (isOcean(src)) return createOceanMaterial(src, texture, this.venueClock, lit ? light : undefined);
      // RS_Glow (moons, glow balls) and RS_VertexWind_Alpha (the sea's reflection band): unlit, alpha-blended
      if (isGlow(src) || isVertexWindAlpha(src)) return createUnlitGraphMaterial(src, texture, this.venueClock);
      // URP Unlit (texture × _BaseColor), Unity's built-in Unlit/Texture (its texture alone) and
      // Unlit/Color (_Color alone): what three's basic material draws
      const builtin = BUILTIN_UNLIT_TEXTURE.test(shader);
      const unlitColor = shader === "Unlit/Color";
      if (shader === "Universal Render Pipeline/Unlit" || builtin || unlitColor) {
        const c = unlitColor ? (src.userData.unity?.colors?._Color ?? [1, 1, 1, 1]) : builtin ? [1, 1, 1] : src.color.toArray();
        const m = new THREE.MeshBasicMaterial({
          name: src.name, map: unlitColor ? null : src.map, color: new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace),
          transparent: src.transparent, opacity: src.opacity, alphaTest: src.alphaTest, side: src.side,
          depthWrite: src.depthWrite,
        });
        // Unity alpha-tests the texture alone; the factor's alpha would cut it all.
        if (src.alphaTest > 0) m.opacity = 1;
        return m;
      }
      // Anything else is a shader the viewer hasn't ported (RS_Ocean, RS_Glow, URP Lit, ...): left out
      // rather than drawn as a flat texture, like the story reader's prepareGameCostume. Listed in the
      // diagnostics (scripts/audit_live_shaders.py lists them for every venue).
      hidden[shader || "(no shader)"] = (hidden[shader || "(no shader)"] ?? 0) + 1;
      return off;
    };
    // a renderer's layer (export_live_stage.py node extras.layer; a multi-primitive node's meshes sit
    // under it), for the main light's culling mask
    const layerOf = (mesh: THREE.Mesh): number =>
      (mesh.userData.layer ?? (mesh.userData.pid === undefined && mesh.userData.renderer === undefined ? mesh.parent?.userData.layer : 0)) ?? 0;
    const converted = new Map<string, Promise<THREE.Material>>();
    const probeIds = new Map<ReflectionProbe, number>();
    await Promise.all(
      meshes.map(async (mesh) => {
        const srcs = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const lit = lightReaches(light, layerOf(mesh));
        // the reflection URP gives this renderer (the URP Lit variants read it)
        const probe = probeFor(probes, bounds(mesh), sky);
        const mats = await Promise.all(
          srcs.map(async (s) => {
            // one conversion per material, light state and (for the materials that reflect one) probe:
            // batches group renderers by it (batchVenue). By probe object, not name: stage 18 has two
            // probes called "Reflection Probe"
            const own = readsProbe(s) ? probe : undefined;
            const key = `${s.uuid}|${lit}|${own ? (probeIds.get(own) ?? probeIds.set(own, probeIds.size).get(own)) : ""}`;
            if (!converted.has(key)) converted.set(key, convert(s as THREE.MeshStandardMaterial, lit, own));
            const m = await converted.get(key)!;
            // one instance per renderer: the timelines set properties per renderer, like Unity's
            // material instances
            if (m === off) return m;
            if (m.userData.glass) return copyGlassMaterial(m as THREE.ShaderMaterial, own);
            if (m.userData.ocean) return copyOceanMaterial(m as THREE.ShaderMaterial, own, !!mesh.geometry.attributes.tangent);
            const copy = m.userData.lightbake || m.userData.roomBg || m.userData.skyDome || m.userData.unlitGraph
              ? copyLightbakeMaterial(m as THREE.ShaderMaterial) : m.clone();
            // the copy's uniforms are its own: give the swaying ones the stage's clock back, and register
            // the reflecting ones with their probe (a realtime probe hands its users each new render)
            if (m.userData.unlitGraph) (copy as THREE.ShaderMaterial).uniforms.uTime = this.venueClock;
            if (m.userData.lightbake && own) bindProbe(copy as THREE.ShaderMaterial, own);
            this.venueSources.set(copy, m);
            return copy;
          }),
        );
        mesh.material = Array.isArray(mesh.material) ? mats : mats[0];
      }),
    );
    if (!timed) this.venueMeshes = meshes;
    // Renderers the game starts disabled (DMX beams, effects) stay hidden.
    gltf.scene.traverse((o) => {
      if (o.userData.rendererEnabled === false) o.visible = false;
    });
    if (!timed) this.venuePaths = venuePaths(gltf); // the timed objects' GLB (loadTimed) borrows only the materials
  }

  /**
   * The venue's time-driven objects (timedAssets.ts: 3d_stage_02's fountain clocks and Shinkansen), for
   * lives whose index has the stream's wall clock (dateTime). They go in with the venue and show with it.
   */
  private async loadTimed(stage: string) {
    if (!this.index.dateTime) return;
    const json: TimedJson | null = await fetch(`${this.assetBase}/stage/${stage}_timed.json`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!json || this.disposed) return;
    const glb = json.triggers.length
      ? await this.loader.loadAsync(`${this.assetBase}/stage/${stage}_timed.glb`).catch(() => null)
      : null;
    if (glb) await this.prepareVenue(glb, true);
    const file = json.clocks[0]?.particles.texture;
    const texture = file
      ? await new THREE.TextureLoader().loadAsync(`${this.assetBase}/stage/${file}`).catch(() => null)
      : null;
    if (texture) texture.colorSpace = THREE.NoColorSpace; // gamma-space project: sample as stored
    if (this.disposed) return texture?.dispose();
    this.timed = new TimedAssets(json, glb, this.renderer, texture);
    this.scene.add(this.timed.group);
    this.invalidate();
  }

  /**
   * The room props the recording spawns (props.json, scripts/alst_export.py; With×MEETS only), from
   * live/prop/<3d_prop_NNN>/ (export_costume.py). They go under the venue, so they show with it.
   */
  private async loadProps(venue: THREE.Object3D) {
    if (!this.index.props) return;
    const data: PropsJson | null = await fetch(`${this.liveBase}/props.json`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!data || this.disposed) return;
    const models = new Map<number, Promise<THREE.Object3D | null>>();
    for (const entry of data.props) {
      if (!models.has(entry.prop)) {
        const id = propAssetId(entry.prop);
        models.set(entry.prop, this.loader.loadAsync(`${this.assetBase}/prop/${id}/${id}.glb`).then(prepareProp)
          .catch((e) => (console.warn(`[live] prop ${id}:`, e), null)));
      }
    }
    for (const entry of data.props) {
      const model = await models.get(entry.prop)!;
      if (!model || this.disposed) continue;
      // every spawn is a copy of the untouched model (one shown already may have a picture on its screen)
      const scene = model.clone();
      const root = scene.children[0] ?? scene; // the prefab root: what WorldPosition/WorldRotation move
      venue.add(scene);
      const screens = entry.images?.length ? new TvScreens(scene, this.assetBase, () => this.invalidate()) : null;
      this.roomProps.push({ entry, root, rest: { position: root.position.clone(), quaternion: root.quaternion.clone() }, screens });
    }
    this.invalidate();
  }

  /**
   * The realtime reflection probes (stages 01, 18), after this frame's venue lighting: the engine
   * re-renders them every frame, and the venue changes only with the timelines' lighting (a function of
   * t), so recapture after loading and whenever the lighting's time moved, at most 10 times a second. A
   * skipped capture asks for another frame, so a paused seek still ends with a current one.
   */
  private captureProbes(t: number) {
    if (!this.realtimeProbes.length || !this.venue) return;
    const moved = !!this.lighting && t !== this.probesCapturedAt;
    if (!this.probesDirty && !moved) return;
    const now = performance.now();
    if (!this.probesDirty && now - this.probesRenderedAt < 100) {
      this.dirty = true;
      return;
    }
    // world matrices are current after posing; don't let each of the six renders recompute them
    const auto = this.scene.matrixWorldAutoUpdate;
    this.scene.matrixWorldAutoUpdate = false;
    for (const r of this.realtimeProbes) r.capture(this.renderer, this.scene, this.venue);
    this.scene.matrixWorldAutoUpdate = auto;
    this.probesDirty = false;
    this.probesRenderedAt = now;
    this.probesCapturedAt = t;
  }

  /** Per-segment material lighting of the live (renderers.json), once the venue is in. */
  private async loadStageLighting() {
    const data: RenderersJson | null = await fetch(`${this.liveBase}/renderers.json`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!data || this.disposed) return;
    const paths = this.venuePaths;
    this.lighting = new StageLighting(
      data, this.index.timelines, (p) => paths.get(p) ?? [], this.liveBase,
      (track, values) => this.applyAvatarTrack(track, values),
      () => this.invalidate(),
    );
    this.probesDirty = true; // the venue's look changed
    this.lighting.probeTarget = {
      own: (name) => this.venueProbes.find((p) => p.name === name)?.intensity,
      // a track binds by name: every probe of that name (Unity's path binding can't tell them apart either)
      set: (name, intensity) => {
        for (const p of this.venueProbes) {
          if (p.name !== name) continue;
          for (const m of p.users) m.uniforms.uEnvIntensity.value = intensity ?? p.intensity;
        }
      },
    };
    this.invalidate();
  }

  /** The members' CharacterLighting: an avatar track's values on the matching members' materials. */
  private applyAvatarTrack(track: RendererTrack, values: AvatarValues) {
    for (const cid of track.characters ?? []) {
      const rig = this.members.get(cid)?.active;
      if (!rig?.slots.length) continue;
      let bindings = rig.trackBindings.get(track);
      if (!bindings) rig.trackBindings.set(track, (bindings = bindAvatarTrack(track, rig.slots)));
      this.avatarWriter.apply(values, bindings);
    }
  }

  /**
   * The venue's moving lights (dmx.json, scripts/export_live_dmx.py): the cues the timelines play on
   * the fixtures (dmx.ts), drawn as beam cones, floor pools and string lights on the venue's own
   * nodes (dmxRender.ts). Absent for lives exported before it.
   */
  private async loadDmx(venue: THREE.Object3D) {
    const data: DmxJson | null = await fetch(`${this.liveBase}/dmx.json`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
    if (!data || this.disposed) return;
    // a segment's cues load when it's first reached: redraw when they arrive (it may be paused there)
    const load = (path: string): Promise<DmxTimelineJson | null> =>
      fetch(`${this.liveBase}/${path}`)
        .then((r) => (r.ok ? r.json() : null))
        .finally(() => this.invalidate());
    this.dmx = new DmxEngine(data, this.index.timelines, load);
    this.dmxRender = new DmxRenderer(this.dmx, venue, this.liveBase, () => this.invalidate());
    this.invalidate();
    for (const cam of [this.camera, this.backCamera, this.mirrorCamera]) cam.layers.enable(DMX_LAYER);
  }

  /** Draw the venue's like renderers as batches (venueBatch.ts). */
  private batchVenue(venue: THREE.Object3D) {
    if (this.disposed) return;
    try {
      batchVenue(venue, this.venueMeshes, {
        sourceOf: (m) => this.venueSources.get(m),
        driven: this.lighting?.drivenMaterials() ?? new Set(),
        skipLayer: DMX_LAYER,
        onBatch: (batch, meshes) => {
          this.dmxRender?.replaceReceivers(batch, meshes);
          this.venueBatched = { batched: this.venueBatched.batched + meshes.length, batches: this.venueBatched.batches + 1 };
        },
      });
    } catch (e) {
      console.warn("[live] venue batching:", e); // the batches made so far stand; the rest draw as before
    }
    this.invalidate();
  }

  /** The DMX engine and renderer, for debugging in devtools (window.__liveStage.lights). */
  get lights() {
    return this.dmx ? { engine: this.dmx, renderer: this.dmxRender } : null;
  }

  /**
   * A depth-only copy of a mesh for ghosting. Drawn just before the ghost's colour, it leaves only
   * her nearest surface able to pass the depth test (colour uses LessEqual), so she reads as one
   * translucent silhouette instead of showing eyes through hair and body through costume. Shares the
   * mesh's geometry, skeleton and morph weights; hidden until the member is ghosted.
   */
  private depthTwin(l: LookMesh): THREE.Mesh {
    const src = l.mesh;
    const mats = l.twinSrc.map((m) => {
      const c = m as THREE.MeshBasicMaterial;
      const d = new THREE.MeshBasicMaterial({
        map: c.map, side: c.side, transparent: true, colorWrite: false, depthWrite: true,
        // blended textures (lace, soft hair tips) only hide what's behind where they're mostly opaque
        alphaTest: Math.max(c.alphaTest, c.transparent ? 0.5 : 0),
        // a hair further back, so the same surface's colour never loses the depth test to it
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      });
      d.name = `${c.name} (depth)`;
      d.visible = c.depthWrite && c.blending === THREE.NormalBlending; // not the additive eye sparkles
      return d;
    });
    const mat = l.array ? mats : mats[0];
    let twin: THREE.Mesh;
    if ((src as THREE.SkinnedMesh).isSkinnedMesh) {
      const s = src as THREE.SkinnedMesh;
      const t = new THREE.SkinnedMesh(src.geometry, mat);
      t.bindMode = s.bindMode;
      t.bind(s.skeleton, s.bindMatrix);
      twin = t;
    } else twin = new THREE.Mesh(src.geometry, mat);
    twin.morphTargetInfluences = src.morphTargetInfluences; // the same array, so expressions carry over
    twin.morphTargetDictionary = undefined; // keeps FaceRig from driving it a second time
    twin.name = `depth:${src.name}`;
    twin.frustumCulled = false;
    twin.visible = false;
    src.add(twin); // identity transform: same world matrix as the mesh
    return twin;
  }

  /**
   * Costume or plain materials, at the given opacity. Ghosted members draw in the transparent pass
   * after everyone opaque, so the followed member is never washed out by someone in front.
   */
  private setLook(rig: Rig, plain: boolean, alpha: number) {
    const key = `${plain ? "plain" : "costume"}|${alpha}`;
    if (rig.lookKey === key) return;
    rig.lookKey = key;
    this.applyLook(rig.looks, plain, alpha);
  }

  /** Put the costume or plain materials on `looks`, at the given opacity (see setLook). */
  private applyLook(looks: LookMesh[], plain: boolean, alpha: number) {
    const ghost = alpha < 0.999;
    for (const l of looks) {
      const mats = plain ? l.plain : l.costume;
      const game = !plain && l.objectSpace !== null;
      mats.forEach((mat, i) => {
        if (game) {
          setGhostAlpha(mat, alpha); // the game's passes keep their output; blend by constant alpha
          return;
        }
        const b = l.base[i];
        if (mat.transparent !== (b.transparent || ghost)) mat.needsUpdate = true;
        mat.transparent = b.transparent || ghost;
        mat.opacity = b.opacity * alpha;
      });
      l.mesh.material = l.array ? mats : mats[0];
      // the game pass reads its object space per draw; MeshToon has no such uniforms
      if (l.objectSpace) l.mesh.onBeforeRender = plain ? () => {} : l.objectSpace;
      if (l.outline) {
        const om = l.outline.material as THREE.Material;
        // a blended outline (brows) can't be faded by a constant alpha too, so it sits out ghosting
        l.outline.visible = l.outlineOn = !plain && (!ghost || isOpaquePass(om));
        setGhostAlpha(om, alpha);
      }
      if (l.depth) l.depth.visible = ghost;
      if (!ghost) {
        // ghosts are ordered per view in prepareView
        l.mesh.renderOrder = l.order;
        if (l.outline) l.outline.renderOrder = l.order + 0.5;
      }
    }
  }

  /** Earliest time >= t when member m is on stage (t itself if she is; Infinity if never again). */
  private nextOnStage(m: Member, t: number): number {
    if (this.visibleAt(m, t)) return t;
    for (const v of m.visibility) if (v.visible && v.t >= t) return v.t;
    return Infinity;
  }

  /**
   * Preload costumes in priority order: first the active costumes of members on stage at `t0`,
   * then remaining costumes two at a time in the background so initial motion/model fetches aren't
   * starved by off-stage members or encore outfits.
   */
  preload(t0 = 0) {
    if (this.lowMemory) {
      // the rest load when the playhead needs them (update)
      for (const m of this.members.values()) {
        const costume = this.costumeAt(m, t0);
        if (costume && this.visibleAt(m, t0)) void this.loadRig(m, costume);
      }
      return;
    }
    const first: Promise<Rig | null>[] = [];
    const later: { m: Member; costume: string; sortKey: number }[] = [];
    for (const m of this.members.values()) {
      const active = this.costumeAt(m, t0);
      const staged = this.visibleAt(m, t0);
      const nextOnStage = this.nextOnStage(m, t0);
      for (const c of m.worn) {
        if (staged && c.costume === active) {
          first.push(this.loadRig(m, c.costume));
        } else {
          const dist = c.costume === active ? nextOnStage : Math.max(nextOnStage, c.from);
          later.push({ m, costume: c.costume, sortKey: dist });
        }
      }
    }
    later.sort((a, b) => a.sortKey - b.sortKey);
    void Promise.all(first).then(async () => {
      let idx = 0;
      const worker = async () => {
        while (!this.disposed && idx < later.length) {
          const item = later[idx++];
          // the cast may have replaced it since this list was made
          if (item.m.worn.some((c) => c.costume === item.costume)) await this.loadRig(item.m, item.costume);
        }
      };
      await Promise.all([worker(), worker()]);
    });
  }

  /**
   * Member m's bounds for cullMembers: the sphere round her solved joints plus MEMBER_MARGIN, and round
   * the props she holds this frame (placeItems has placed them; a flag can reach well past her).
   */
  private memberBounds(m: Member, rig: Rig, pose: Pose, model: THREE.Object3D) {
    TMP_BOX.makeEmpty();
    rig.solver.globalPositions(pose).forEach((p, i) => {
      // the hips' ancestors (the avatar root) sit at the stage origin, not on her
      if (!rig.solver.hipsAncestors.has(i)) TMP_BOX.expandByPoint(TMP_V.set(-p[0], p[1], p[2])); // toGltfT
    });
    TMP_BOX.getBoundingSphere(m.bounds);
    m.bounds.radius += MEMBER_MARGIN;
    // her largest extent, so a kneeling or lying member (or one seen from above) isn't taken for a far one
    TMP_BOX.getSize(TMP_V);
    m.height = Math.max(TMP_V.x, TMP_V.y, TMP_V.z) + HEAD_TOP;
    model.updateWorldMatrix(true, false); // posing leaves world matrices to render()
    for (const h of m.heldItems) {
      const local = h.userData.sphere as THREE.Sphere | undefined; // prepared on load (itemHolder)
      if (h.visible && local) m.bounds.union(TMP_SPHERE.copy(local).applyMatrix4(TMP_MAT.multiplyMatrices(model.matrixWorld, h.matrix)));
    }
  }

  /** How tall (CSS px) something `size` m tall at `pos` looks in a view. */
  private pxTall(size: number, pos: THREE.Vector3, cam: THREE.PerspectiveCamera): number {
    const d = Math.max(0.1, cam.position.distanceTo(pos));
    return (size / (2 * d * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)))) * this.renderer.getSize(TMP_SIZE).y;
  }

  setVisible(cid: number, visible: boolean) {
    const m = this.members.get(cid);
    if (m) m.visible = visible;
    this.invalidate();
  }

  /** Costumes whose model is still downloading or being set up (Auto quality waits these out). */
  rigsLoading(): number {
    let n = 0;
    for (const m of this.members.values()) for (const r of m.ready.values()) if (r.loading) n++;
    return n;
  }

  /** Memory and load counters for the debug overlay and the crash detector (diagnostics.ts). */
  diagnostics(): StageDiagnostics {
    let rigs = 0;
    let astcRigs = 0;
    let texBytes = 0;
    for (const m of this.members.values()) {
      for (const r of m.ready.values()) {
        if (!r.model) continue;
        rigs++;
        if (r.astc) astcRigs++;
        texBytes += r.textureBytes;
      }
    }
    const mem = this.renderer.info.memory;
    const canvas = this.renderer.domElement;
    return {
      motion: this.store.stats(),
      lip: this.lips.stats(),
      sub: this.subs.stats(),
      rigs,
      textureMB: texBytes / 1e6,
      astcRigs,
      textureCap: this.textureCap,
      rigsFreed: this.freedRigs,
      lowMemory: this.lowMemory,
      geometries: mem.geometries,
      textures: mem.textures,
      drawCalls: this.renderer.info.render.calls,
      canvas: `${canvas.width}×${canvas.height}`,
      venue: this.showStage,
      venueBatched: this.venueBatched,
      venueHidden: this.venueHidden,
      culled: this.cullMembers ? this.culled : null,
    };
  }

  loadedModels(): { loaded: number; total: number; missing: number } {
    let loaded = 0, total = 0, missing = 0;
    for (const m of this.members.values()) {
      for (const costume of new Set(m.worn.map((c) => c.costume))) {
        total++;
        const r = m.ready.get(costume);
        if (r && !r.loading) r.model ? loaded++ : missing++;
        else if (m.failed.has(costume)) missing++;
      }
    }
    return { loaded, total, missing };
  }

  /** Names of visible on-stage members at time `t` whose 3D costume GLB is still loading. */
  pendingStageModels(t: number): string[] {
    const out: string[] = [];
    for (const m of this.members.values()) {
      if (!m.visible || !this.visibleAt(m, t)) continue;
      const costume = this.costumeAt(m, t);
      if (!costume || m.failed.has(costume)) continue;
      const r = m.ready.get(costume);
      if (!r || r.loading) out.push(m.name);
    }
    return out;
  }

  /**
   * Write a solved pose into the rig's bones (local transforms) and copy the body's spine, neck, head and
   * eyes onto the face rig (FaceBonesCopier). It leaves the model's world matrices for render() to work out (once per frame), so
   * code that reads a bone's matrixWorld before then updates that bone's chain itself (placeItems,
   * placeShadow, memberBounds).
   */
  private applyPose(rig: Rig, pose: Pose) {
    const { solver, nodes } = rig;
    for (const i of solver.hipsAncestors) {
      const n = nodes[i];
      if (n) {
        n.position.set(0, 0, 0);
        n.quaternion.identity();
      }
    }
    const hips = solver.av.hips;
    pose.localR.forEach((q, i) => {
      const n = nodes[i];
      if (!n || solver.hipsAncestors.has(i)) return;
      const g = toGltfQ(q);
      n.quaternion.set(g[0], g[1], g[2], g[3]);
    });
    const hn = nodes[hips];
    if (hn) {
      const t = toGltfT(pose.hipsT);
      hn.position.set(t[0], t[1], t[2]);
    }
    // the game's FaceBonesCopier: the face rig takes the body's spine, neck, head and eyes
    rig.copyFaceBones?.();
  }

  /**
   * Put the props member m holds at time t on their bones (call after posing): a holder under the
   * rig's model at the bone's world position and rotation without its scale, like ItemSyncTransform,
   * with the prefab inside it keeping its root's grip offset. A prop belongs to the costume it was
   * spawned with (the game destroys and respawns them at each costume change), so it isn't carried
   * onto the next costume, which the viewer shows slightly early. Not drawn on ghosted members, whose
   * materials fade while the props' wouldn't. A reassigned slot holds her source performer's props, and
   * a cast costume holds those of the recorded costume it stands in for.
   */
  private placeItems(m: Member, rig: Rig, t: number, show: boolean) {
    const model = rig.model;
    const held = new Set<THREE.Object3D>();
    const src = this.members.get(m.source) ?? m;
    for (const entry of show && model ? itemsAt(this.items[String(src.cid)], t) : []) {
      let owner = src.costumes[0]?.costume;
      for (const c of src.costumes) if (c.from <= entry.from) owner = c.costume;
      if (owner !== this.entryAt(src.costumes, t)?.costume) continue;
      const record = this.itemTable[String(entry.item)];
      const boneName = record ? humanBoneName(record.bone) : null;
      const bone = boneName !== null ? rig.nodes[rig.solver.av.bones[boneName] ?? -1] : null;
      if (!bone || !model) continue;
      const holder = this.itemHolder(m.cid, entry.item);
      if (holder.parent !== model) model.add(holder);
      bone.updateWorldMatrix(true, false);
      bone.matrixWorld.decompose(_pos, _quat, _scale);
      holder.matrix.copy(_inv.copy(model.matrixWorld).invert()).multiply(_mat.compose(_pos, _quat, _one));
      holder.matrixWorldNeedsUpdate = true;
      holder.visible = true;
      held.add(holder);
    }
    for (const h of m.heldItems) if (!held.has(h)) h.visible = false;
    m.heldItems = held;
  }

  /**
   * The costumes member m needs around t (update() loads and marks them): her current one while she's
   * on stage or comes on within RIG_LOOKAHEAD_S, and the next one if she changes into it within
   * RIG_LOOKAHEAD_S and is on stage then.
   */
  private neededCostumes(m: Member, t: number): { current: string | null; next: string | null } {
    const current = this.nextOnStage(m, t) < t + RIG_LOOKAHEAD_S ? (this.costumeEntryAt(m, t)?.costume ?? null) : null;
    const change = m.worn.find((c) => c.from > t && c.from < t + RIG_LOOKAHEAD_S);
    const next = change && this.nextOnStage(m, change.from) < change.from + RIG_LOOKAHEAD_S ? change.costume : null;
    return { current, next };
  }

  /** lowMemory: free costumes that aren't needed at t and haven't been for RIG_IDLE_MS. */
  private sweepRigs(t: number) {
    const now = performance.now();
    if (now - this.lastRigSweep < RIG_SWEEP_MS) return;
    this.lastRigSweep = now;
    for (const m of this.members.values()) {
      const { current, next } = this.neededCostumes(m, t);
      for (const [costume, rig] of m.ready) {
        if (costume === current || costume === next) continue;
        if (!rig.loading && rig.model && now - rig.lastUsed > RIG_IDLE_MS) this.unloadRig(m, costume, rig);
      }
    }
  }

  /**
   * Free a loaded costume's GPU memory: its geometry, materials (both looks) and textures. Props held
   * on it are detached first (their holders are reused by the next costume), and the stage's shared
   * toon gradient is kept. loadRig fetches it again (from the browser cache) if it's needed later.
   */
  private unloadRig(m: Member, costume: string, rig: Rig) {
    const model = rig.model;
    if (!model) return;
    const holders = new Set(this.itemHolders.values());
    for (const child of [...model.children]) {
      if (holders.has(child)) {
        model.remove(child);
        child.visible = false;
        m.heldItems.delete(child);
      }
    }
    this.scene.remove(model);
    this.freeParts([model], rig.looks);
    if (m.active === rig) m.active = null;
    m.ready.delete(costume);
    m.rigs.delete(costume);
    this.freedRigs++;
  }

  /**
   * Free the GPU side of the meshes under `roots` (out of the scene) and of `looks`' materials, keeping
   * whatever is still used elsewhere: the stage's gradient, and textures, geometries and skeletons the
   * scene, `keep` (a model being built) or any other look shares (gameToonMaterial's 1×1 defaults, …).
   */
  private freeParts(roots: THREE.Object3D[], looks: LookMesh[], keep: THREE.Object3D[] = []) {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();
    const skeletons = new Set<THREE.Skeleton>();
    const addMaterial = (mat: MaterialSlot) => {
      for (const x of materialList(mat)) {
        if (materials.has(x)) continue;
        materials.add(x);
        for (const tex of materialTextures(x)) textures.add(tex);
      }
    };
    for (const root of roots) {
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        geometries.add(mesh.geometry);
        addMaterial(mesh.material);
        const skin = (o as THREE.SkinnedMesh).skeleton;
        if (skin) skeletons.add(skin); // its bone texture
      });
    }
    for (const l of looks) {
      addMaterial(l.costume);
      addMaterial(l.plain);
      addMaterial(l.twinSrc);
    }
    textures.delete(this.gradient);
    const inUse = (mat: MaterialSlot) => {
      for (const x of materialList(mat)) for (const tex of materialTextures(x)) textures.delete(tex);
    };
    const used = (o: THREE.Object3D) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      inUse(mesh.material);
      geometries.delete(mesh.geometry);
      const skin = (o as THREE.SkinnedMesh).skeleton;
      if (skin) skeletons.delete(skin);
    };
    this.scene.traverse(used);
    for (const k of [...keep, ...this.clones]) k.traverse(used);
    const freed = new Set(looks);
    for (const other of this.members.values()) {
      for (const r of other.ready.values()) {
        for (const l of r.looks) {
          if (freed.has(l)) continue;
          inUse(l.costume);
          inUse(l.plain);
          inUse(l.twinSrc);
        }
      }
    }
    for (const g of geometries) g.dispose();
    for (const mat of materials) mat.dispose();
    for (const tex of textures) tex.dispose();
    for (const s of skeletons) s.dispose();
  }

  /** Her MetaballShadow from the posed hips, feet and toes (footShadow.ts), at the avatar root's height. */
  private placeShadow(m: Member, rig: Rig, entry: Member["costumes"][number]) {
    const bone = (name: string, out: THREE.Vector3) => {
      const n = rig.nodes[rig.solver.av.bones[name] ?? -1];
      if (!n) return false;
      n.updateWorldMatrix(true, false);
      out.setFromMatrixPosition(n.matrixWorld);
      return true;
    };
    const p = SHADOW_POINTS;
    if (!(bone("Hips", p[0]) && bone("LeftFoot", p[1]) && bone("RightFoot", p[3]))) return;
    if (!bone("LeftToes", p[2])) p[2].copy(p[1]);
    if (!bone("RightToes", p[4])) p[4].copy(p[3]);
    m.shadow!.place(p[0], p[1], p[2], p[3], p[4], entry.root[1]);
    m.shadow!.mesh.visible = true;
  }

  /** Start loading the props member m (or her slot's source) is given anywhere in the live (a few small GLBs each). */
  private preloadItems(m: Member) {
    for (const e of this.items[String(m.source)] ?? []) this.itemHolder(m.cid, e.item);
  }

  private itemHolder(cid: number, item: number): THREE.Object3D {
    const key = `${cid}:${item}`;
    let holder = this.itemHolders.get(key);
    if (!holder) {
      const h = new THREE.Group();
      h.name = `item:${key}`;
      h.matrixAutoUpdate = false;
      h.visible = false;
      holder = h;
      this.itemHolders.set(key, h);
      const id = itemAssetId(item);
      this.loader
        .loadAsync(`${this.assetBase}/item/${id}/${id}.glb`)
        .then(prepareItem)
        .then((model) => {
          if (this.disposed) return;
          // its bounds in the holder's space, for cullMembers (memberBounds)
          model.updateMatrixWorld(true);
          h.userData.sphere = new THREE.Box3().setFromObject(model).getBoundingSphere(new THREE.Sphere());
          h.add(model);
          this.invalidate();
        })
        .catch((e) => console.warn(`[live] item ${id}:`, e));
    }
    return holder;
  }

  private drawSkeleton(m: Member, rig: Rig, pose: Pose, show: boolean) {
    m.skeleton.visible = show;
    if (!show) return;
    const g = rig.solver.globalPositions(pose);
    const av = rig.solver.av;
    const pts: number[] = [];
    av.nodes.forEach((nd, i) => {
      if (nd.parent < 0 || rig.solver.hipsAncestors.has(nd.parent)) return;
      const a = toGltfT(g[nd.parent]);
      const b = toGltfT(g[i]);
      pts.push(...a, ...b);
    });
    const geom = m.skeleton.geometry;
    const attr = geom.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!attr || attr.count * 3 !== pts.length) geom.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    else {
      (attr.array as Float32Array).set(pts);
      attr.needsUpdate = true;
    }
    geom.computeBoundingSphere();
  }

  /** Whether member m's face is animated this frame (the `faces` option). */
  private facesFor(m: Member): boolean {
    if (this.faces === "all") return true;
    if (this.faces === "off") return false;
    const big = (cam: THREE.PerspectiveCamera) => this.pxTall(FACE_HEAD, m.hips, cam) >= FACE_MIN_PX;
    return big(this.camera) || (this.split && big(this.backCamera));
  }

  /** Something changed that update(t) would draw differently: a load finished, a setting moved. */
  invalidate() {
    this.dirty = true;
  }

  /** Whether update(t) would draw a different frame from the last one (see `dirty`). */
  needsUpdate(t: number): boolean {
    // the stores retry a failed chunk on a later prefetch, and while idle update() doesn't run
    this.store.prefetch(t);
    this.lips.prefetch(t);
    if (this.subBones) this.subs.prefetch(t);
    if (this.lent) return false;
    return this.dirty || t !== this.drawnT || this.settingsKey() !== this.drawnKey;
  }

  /**
   * The settings the viewer assigns directly, and the chunk stores' load counters: a change in any
   * of them means the next update(t) draws something new.
   */
  private settingsKey(): string {
    return [
      this.plain, this.split, this.mirror, this.follow, this.fanCamActive,
      this.othersOpacity, this.showSkeleton, this.subBones, this.movingLights, this.faces, this.bloom, this.cullMembers,
      this.store.version, this.lips.version, this.subs.version,
    ].join();
  }

  /** Pose everyone for time t and render. */
  update(t: number) {
    if (this.disposed || this.lent) return;
    if (this.lowMemory) this.sweepRigs(t);
    // before the work, so anything it sets off (controls' change, a load) asks for the next frame
    this.dirty = false;
    this.drawnT = t;
    this.drawnKey = this.settingsKey();
    this.time = t;
    this.store.prefetch(t);
    this.lips.prefetch(t);
    if (this.subBones) this.subs.prefetch(t);
    for (const m of this.members.values()) {
      m.drawnAlpha = 0;
      const entry = this.costumeEntryAt(m, t);
      if (!entry) continue;
      const costume = entry.costume;
      m.onStage = this.visibleAt(m, t);
      // Also start members entering soon, so they don't pop in as skeletons, and a costume change
      // coming up (with lowMemory nothing loaded it in the background).
      const needed = this.neededCostumes(m, t);
      if (needed.current) {
        this.loadRig(m, costume);
        this.preloadItems(m);
      }
      if (needed.next) {
        this.loadRig(m, needed.next);
        const r = m.ready.get(needed.next);
        if (r) r.lastUsed = performance.now();
      }
      const rig = m.ready.get(costume) ?? null;
      if (rig && needed.current) rig.lastUsed = performance.now();
      for (const r of m.ready.values()) if (r !== rig && r.model) r.model.visible = false;
      if (m.shadow) m.shadow.mesh.visible = false; // shown below once she's posed
      // a reassigned slot is danced by her source performer, while both are on stage
      const src = m.source === m.cid ? m : this.members.get(m.source)!;
      const s = m.onStage && (src === m || this.visibleAt(src, t)) ? this.store.sample(src.cid, t, this.muscles) : null;
      const rootT = s && rig ? this.stageRoot(m, entry, t, s.pos, [0, 0, 0]) : null;
      m.present = !!s && (!rig || !!rootT);
      if (!rig || !s || !rootT) {
        if (rig?.model) rig.model.visible = false;
        m.skeleton.visible = false;
        m.pose = null;
        continue;
      }
      const rootQ = this.stageRotation(entry, s.rot);
      const pose = rig.solver.solve(s.muscles, rootT, rootQ);
      m.pose = pose;
      m.bounds.radius = 0; // worked out below if she's drawn and culling is on (no stale spheres)
      const hipsWorld = toGltfT(rootT);
      m.hips.set(hipsWorld[0], hipsWorld[1], hipsWorld[2]);
      const rq = toGltfQ(rootQ);
      const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(rq[0], rq[1], rq[2], rq[3])).setY(0);
      if (fwd.lengthSq() > 1e-6) m.facing.copy(fwd.normalize());
      if (rig.model) {
        const alpha = this.follow !== null && m.cid !== this.follow ? this.othersOpacity : 1;
        const shown = m.visible && alpha > 0.01;
        rig.model.visible = shown;
        m.drawnAlpha = shown ? alpha : 0;
        if (shown) {
          this.setLook(rig, this.plain, alpha);
          this.applyPose(rig, pose);
          const sb = this.subBones ? this.subs.sample(src.cid, t, s.blend) : null;
          // the helper bones' offsets are the performer's own proportions: another character's body
          // keeps its own, and takes only the rotations
          const ownBody = characterOf(outfitOf(costume)) === characterOf(this.entryAt(src.costumes, t)?.costume ?? costume);
          if (sb) {
            rig.sub.move.forEach((n, i) => {
              if (!n) return;
              if (ownBody) n.position.set(-sb.pos[i * 3], sb.pos[i * 3 + 1], sb.pos[i * 3 + 2]);
              else if (rig.subRest.move[i]) n.position.copy(rig.subRest.move[i]!);
            });
            rig.sub.rotate.forEach((n, i) => {
              if (n) n.quaternion.set(sb.rot[i * 4], -sb.rot[i * 4 + 1], -sb.rot[i * 4 + 2], sb.rot[i * 4 + 3]);
            });
          } else if (rig.subBones) {
            rig.subBones();
          } else {
            rig.sub.move.forEach((n, i) => n && rig.subRest.move[i] && n.position.copy(rig.subRest.move[i]!));
            rig.sub.rotate.forEach((n, i) => n && rig.subRest.rotate[i] && n.quaternion.copy(rig.subRest.rotate[i]!));
          }
          if (rig.face && this.facesFor(m)) {
            rig.face.apply(this.faceExpression(rig, src, t), this.lips.sample(src.cid, t), blinkAt(m.cid, t));
            rig.faceResting = false;
          } else if (rig.face && !rig.faceResting) {
            rig.face.rest(); // not mid-blink or mid-syllable for as long as it isn't animated
            rig.faceResting = true;
          }
        }
        this.placeItems(m, rig, t, shown && alpha > 0.999);
        if (this.cullMembers && shown) this.memberBounds(m, rig, pose, rig.model);
        if (m.shadow && shown && footShadowOn(m.shadowChanges, t)) this.placeShadow(m, rig, entry);
      }
      this.drawSkeleton(m, rig, pose, m.visible && (this.showSkeleton || !rig.model));
      m.active = rig;
    }
    this.boneCache.clear(); // the members are posed: bone positions for this frame's lights and cameras
    // The timelines' material lighting, venue and members (after the loop: avatar tracks write to
    // each member's active rig). Without the venue the members keep their own material values.
    this.avatarWriter.reset();
    if (this.venue?.visible) {
      this.venueClock.value = t;
      for (const p of this.roomProps) {
        p.root.visible = placeProp(p.root, p.rest, p.entry, t);
        p.screens?.show(imagesAt(p.entry, t));
      }
      this.lighting?.update(t);
      this.captureProbes(t);
      if (this.dmxRender) this.dmxRender.pools = this.movingLights === "full";
      if (this.movingLights === "off") this.dmxRender?.hide();
      else {
        this.dmx?.update(t);
        this.dmxRender?.update(t, this.dmx?.aim(this.lookAtEnv));
        // after a seek the engine catches up in budgeted slices: keep drawing until it's there
        if (this.dmx && !this.dmx.ready) this.dirty = true;
      }
    }
    this.onPosed?.(t);
    const now = performance.now();
    // after an idle stretch (nothing redrawn while paused) step one frame, not the whole gap
    const gap = (now - this.lastFrame) / 1000;
    const dt = gap > 0.25 ? 1 / 60 : Math.min(0.1, gap);
    this.lastFrame = now;
    if (this.timed && this.index.dateTime) {
      this.timed.group.visible = !!this.venue?.visible; // part of the venue
      if (this.timed.group.visible) {
        this.timed.resize(this.renderer.domElement.height, this.camera.fov); // sparkles are world-sized
        this.timed.update(wallSecondsAt(this.index.dateTime, t), dt);
        if (this.timed.animating) this.dirty = true; // the sparkles keep moving
      }
    }
    if (this.follow !== null && !this.fanCamActive && !this.fixedView) {
      const m = this.members.get(this.follow);
      if (m?.present) {
        const goal = new THREE.Vector3(m.hips.x, this.controls.target.y, m.hips.z);
        const delta = goal.sub(this.controls.target).multiplyScalar(0.15);
        this.controls.target.add(delta);
        this.camera.position.add(delta);
        // the camera eases towards her over many frames: keep drawing until it arrives (the controls'
        // change event stops below 1 mm of movement per frame)
        if (delta.lengthSq() > 1e-8) this.dirty = true;
      }
    }
    if (this.fanCamActive && this.follow !== null) {
      const target = this.focusTarget(this.follow);
      this.applyCameraPose(this.idolCam.step(target, t, dt));
      // split view mirrors the main camera through the orbit target: keep it on her head
      if (target) this.controls.target.set(-target.head[0], target.head[1], target.head[2]);
      if (this.idolCam.settling) this.dirty = true;
    } else if (this.fixedView && this.fixedCams) this.applyCameraPose(this.fixedCams[this.fixedView].pose());
    else if (this.onAir && (this.cameraTrack || this.timelineCams)) this.applyBroadcastCamera(t);
    else this.controls.update();
    this.render();
  }

  /**
   * Follow the stream's own camera (camera.json: whichever camera its switcher had on air; see
   * broadcastCamera.ts). Orbiting is off meanwhile; setOnAir(false) or a preset hands the view back.
   */
  setOnAir(on: boolean) {
    if (on === this.onAir) return;
    if (on && this.fixedView) {
      this.fixedView = null;
      this.idolInput.enabled = this.fanCamActive;
    }
    this.onAir = on;
    this.controls.enabled = !on;
    if (!on) {
      this.camera.fov = DEFAULT_FOV;
      this.camera.up.set(0, 1, 0);
      this.camera.updateProjectionMatrix();
      this.setCamera(this.lastPreset);
    }
    this.invalidate();
  }

  /**
   * The song timeline's camera at t (timelineCamera.ts), or null outside a song with an exported camera. Its
   * clips follow members' bones: their world positions come from this frame's solved poses (members are
   * posed before this runs, as in the game, where LiveCameraTrackCore works in LateUpdate).
   */
  private timelinePose(t: number): CameraPose | null {
    const cams = this.timelineCams;
    if (!cams) return null;
    const list = this.index.timelineCameras ?? [];
    const tls = this.index.timelines;
    let i = -1;
    for (let k = 0; k < tls.length; k++) if (tls[k].start <= t) i = k;
    const seg = tls[i];
    const next = tls[i + 1];
    const current = seg && list.includes(seg.timeline) ? seg.timeline : null;
    cams.keep(current, next && list.includes(next.timeline) && next.start - t < 30 ? next.timeline : null);
    if (!current) return null;
    return cams.pose(current, t - seg.start, (cid, bone) => this.boneWorld(cid, bone));
  }

  /** A member's HumanBodyBones bone in Unity world space from her pose this frame, or null if she isn't there. */
  private boneWorld(cid: number, bone: number): Vec3 | null {
    const m = this.members.get(cid);
    const rig = m?.active;
    if (!m?.present || !m.pose || !rig) return null;
    if (!this.boneCache.has(cid)) this.boneCache.set(cid, rig.solver.globalPositions(m.pose));
    const name = humanBoneName(bone);
    const node = name === null ? undefined : rig.solver.av.bones[name];
    return node === undefined ? null : (this.boneCache.get(cid)?.[node] ?? null);
  }

  /**
   * boneWorld at any time t: now, this frame's pose; at another time, her motion there solved on her current
   * rig (null while that chunk isn't loaded). The aimed lights take their point at their clip's start.
   */
  private boneWorldAt(cid: number, bone: number, t: number): Vec3 | null {
    if (Math.abs(t - this.time) < 1e-6) return this.boneWorld(cid, bone);
    const m = this.members.get(cid);
    const rig = m?.active;
    const src = m && this.members.get(m.source);
    const entry = m && src && rig && this.visibleAt(m, t) && this.visibleAt(src, t) ? this.costumeEntryAt(m, t) : null;
    if (!entry) return null;
    const s = this.store.sample(src!.cid, t, this.aimMuscles);
    const rootT = s && this.stageRoot(m!, entry, t, s.pos, [0, 0, 0]);
    if (!s || !rootT) return null;
    const name = humanBoneName(bone);
    const node = name === null ? undefined : rig!.solver.av.bones[name];
    if (node === undefined) return null;
    return rig!.solver.globalPositions(rig!.solver.solve(s.muscles, rootT, this.stageRotation(entry, s.rot)))[node] ?? null;
  }

  private applyBroadcastCamera(t: number) {
    // a live without the switcher's track (camera.json) but with song cameras follows the songs' cameras;
    // one with it holds the view until the track has loaded
    if (this.index.camera && !this.cameraTrack) return;
    const [type, id] = this.cameraTrack ? (programCamera(this.cameraTrack, t) ?? [0, 0]) : [10, 0];
    let pose: CameraPose | null;
    if (type === 10) pose = this.timelinePose(t);
    else if (type === 2) {
      let cam = this.targetCams.get(id);
      if (!cam) this.targetCams.set(id, (cam = new BroadcastTargetCamera()));
      pose = cam.step(this.focusTarget(Math.floor(id / 100)), t);
    } else pose = broadcastPose(this.cameraTrack!, this.index.cameras ?? [], t);
    if (!pose) return; // a camera type camera.json doesn't have: hold the last view
    this.applyCameraPose(pose);
  }

  /** Point the main camera like a Unity camera pose (position, rotation looking down +z, vertical fov). */
  private applyCameraPose(pose: CameraPose) {
    const pos = toGltfT(pose.position);
    const fwd = toGltfT(qrot(pose.rotation, [0, 0, 1]));
    const up = toGltfT(qrot(pose.rotation, [0, 1, 0]));
    this.camera.position.set(pos[0], pos[1], pos[2]);
    this.camera.up.set(up[0], up[1], up[2]);
    this.camera.lookAt(pos[0] + fwd[0], pos[1] + fwd[1], pos[2] + fwd[2]);
    // keep the orbit target ahead of the camera, so handing the view back doesn't jump
    this.controls.target.set(pos[0] + fwd[0] * 3, pos[1] + fwd[1] * 3, pos[2] + fwd[2] * 3);
    if (this.camera.fov !== pose.fov) {
      this.camera.fov = pose.fov;
      this.camera.updateProjectionMatrix();
    }
  }
}
