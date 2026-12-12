import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
  Bone, BookmarkPlus, ChevronLeft, ChevronRight, Circle, Crosshair, Eye, EyeOff, FlipHorizontal2, Gauge, Info, Keyboard, LayoutGrid, Maximize2, Minimize2, Minus, Pause, Play, Plus, Repeat,
  RotateCcw, RotateCw, Settings, Shirt, Square, StepBack, StepForward, Users, Video, Volume2, VolumeX, X,
} from "lucide-react";
import { ChunkStore, type LiveIndex } from "./motion";
import { LiveStage, MEMBER_COLORS, isTouch, type CameraPreset } from "./LiveStage";
import { PlaybackClock } from "./clock";
import Minimap from "./Minimap";
import ShareButton from "./ShareButton";
import { ShortcutsDialog, type MouseHint, type ShortcutGroup } from "./ShortcutsDialog";
import { fmt, fmtClock, fmtSec } from "./format";
import { MoveArrows, cueMemberFor, leadFor } from "./moves";
import { MoveCue, MoveTicks, useMoves } from "./MoveCues";
import { assetUrl } from "../remoteAssets";
import { ReloadLatestFilesButton } from "../components/ReloadLatestFilesButton";
import { ClipRecorder, downloadBlob, recordingSupported } from "./recorder";
import { PREVIEW_BITRATE, currentCast, currentHide, shareSupported, uploadShare, type PreviewClip } from "./shareClip";
import { freezeFrame, offlineRenderSupported, renderClip } from "./shareRender";
import { ReplayBuffer } from "./replayBuffer";
import { LiveSubtitles } from "./LiveSubtitles";
import {
  SUB_LAST_STORAGE_KEY, SUB_MODES, SUB_MODE_STORAGE_KEY, SUB_STYLES, SUB_STYLE_STORAGE_KEY, activeCues, loadSubtitles,
  type SubMode, type SubStyle, type Subtitles,
} from "./subtitles";
import { StageTaps } from "./stageTaps";
import { stageCameras, type FixedView } from "./fixedCamera";
import { CameraDial, ViewButton } from "./CameraDial";
import LiveBrowser from "./LiveBrowser";
import { CrashGuard, clearCrashReports, crashReports, type CrashReport } from "./diagnostics";
import type { StageDiagnostics } from "./LiveStage";
import { FrameStats, deviceInfo, deviceLine, perfHints, type DeviceInfo, type PerfSnapshot } from "../engine/perfInfo";
import { Spark } from "../components/Spark";
import { copyText } from "../components/copyText";
import { CostumePicker, MemberMenu, castDetail, castLabel, useCostumeCatalog } from "./CastEditor";
import { parseCast, parseHidden, setOverride, writeCast, writeHidden, type Cast, type CastOverride } from "./wardrobe";

/**
 * Fes×LIVE 3D choreo viewer: the decoded live motion of every member on a free-camera stage,
 * with the live's audio as the clock. Slow-mo, frame stepping, A/B loops, mirroring, solo/hide
 * and follow-cam for studying the choreography. Record (recorder.ts) saves what's on screen as a
 * practice clip: one pass of the A/B loop, or until stopped.
 *
 * Data (see scripts/alst_export.py, export_live_avatar.py, export_live_costume.py):
 *   /assets/live/<live>/index.json, motion/chunk_NNNN.bin, audio.m4a
 *   /assets/live/costume/<id>/<id>.glb, <id>_avatar.json
 * URL: live.html?live=fes-20260330&song=aishii_2603  (or &t=<seconds>); live.html alone is the
 * Fes×LIVE browser (LiveBrowser.tsx), which the header's Archive button also opens over a live.
 */

const ASSET_BASE = assetUrl("/assets/live");

/** English for the archive's chapter names (the Japanese stays as the subtitle). */
function chapterLabel(name: string): string {
  if (name === "本編開始") return "Main stream";
  const after = /^(?:With×MEETS|Fes×LIVE) AFTER\s*(開場|開演)?$/.exec(name);
  if (after) return after[1] === "開場" ? "AFTER: doors open" : "AFTER";
  return name;
}
const RATES = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
/** tailwind.config's `wide`: the side-by-side layout. */
const WIDE_QUERY = "(min-width: 768px) and (min-height: 520px)";
const isPhone = () => matchMedia("(pointer: coarse)").matches && !matchMedia(WIDE_QUERY).matches;
const CAMERAS: CameraPreset[] = ["front", "back", "left", "right", "top"];
const FRAME = 1 / 30;
const LOOP_GAPS = [0, 1, 2, 3, 5];
/** The skip buttons' and arrow keys' step in seconds: 5, or 1 with Shift. */
const skipFor = (shift: boolean) => (shift ? 1 : 5);
/** A second tap within this of the first is a double tap (Android's ViewConfiguration.DOUBLE_TAP_TIMEOUT). */
const DOUBLE_TAP_MS = 300;
/**
 * Full screen's overlays sit at least 12 px (1 rem at the bottom) in from each edge, and clear of an iPhone's
 * status bar, notch, rounded corners and home indicator (env(safe-area-inset-*), with viewport-fit=cover):
 * on phones the camera row's Front button ran off the left edge, and the transport sat on the home indicator.
 */
const SAFE_TOP_LEFT = "left-[max(0.75rem,env(safe-area-inset-left))] top-[max(0.75rem,env(safe-area-inset-top))]";
const SAFE_LEFT = "left-[max(0.75rem,env(safe-area-inset-left))]";
/** Below the full-screen camera bar (its buttons are about 2.5 rem tall on touch screens). */
const SAFE_BELOW_BAR = "top-[calc(max(0.75rem,env(safe-area-inset-top))+3rem)]";
const SAFE_TOP_RIGHT =
  "left-[max(0.75rem,env(safe-area-inset-left))] right-[max(0.75rem,env(safe-area-inset-right))] top-[max(0.75rem,env(safe-area-inset-top))]";
const SAFE_BOTTOM =
  "pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] wide:pl-[max(1rem,env(safe-area-inset-left))] wide:pr-[max(1rem,env(safe-area-inset-right))]";

/** Costumes still being set up: the render loop's "busy" (phones load them as needed). */
function modelsLoading(stage: LiveStage): boolean {
  if (stage.lowMemory) return stage.rigsLoading() > 0;
  const m = stage.loadedModels();
  return m.loaded + m.missing < m.total;
}

/** Time within a song (or the live), e.g. "1:02" for a segment or clip name. */
const songTime = (t: number, song: { start: number } | undefined) => fmt(t - (song?.start ?? 0)).replace(/\.\d$/, "");

/**
 * A practice clip in progress: "starting" while a loop recording waits at A for its motion and models
 * (Stop cancels it), then "recording". until = the live time it stops at (one loop pass), or null.
 */
type Recording = {
  phase: "starting" | "recording";
  cancelled: boolean;
  rec: ClipRecorder | null;
  until: number | null;
  /** File name without the speed and mirror tags, which are added from what the clip used. */
  base: string;
  rates: Set<number>;
  mirrored: boolean;
  /** A share preview: gets the clip (or null and why) instead of it being downloaded. */
  onDone?: (blob: Blob | null, rec: ClipRecorder | null, error?: string) => void;
};

/** A saved practice loop. */
type Segment = { id: string; name: string; a: number; b: number };

type Settings = {
  rate: number; mirror: boolean; offsetMs: number; hidden: number[]; skeleton: boolean;
  volume: number; muted: boolean;
  /** Opacity of everyone but the followed member. */
  othersOpacity: number;
  /** Seconds of pause before each loop repeat. */
  loopGap: number;
  segments: Segment[];
  /** Split view: front (the interactive camera) and its exact back view side by side. */
  split: boolean;
  /** Formation minimap overlay. */
  minimap: boolean;
  /** Instant replay: keep encoding the last seconds played, so "Share the last N s" is instant (replayBuffer.ts). */
  replay: boolean;
  /** Spin/walk markers: timeline ticks, early cues and floor arrows (moves.ts). */
  moves: boolean;
  /**
   * The venue model (index.stage) instead of the placeholder floor (~33 MB), when chosen (saved only then); unset, it
   * follows stageDefault: a With×MEETS's room, and a Fes×LIVE's venue whenever its lights are on (Game, Balanced).
   */
  stage?: boolean;
  /** The stream's full-screen stills over the stage while it showed them (index.covers; With×MEETS). */
  covers: boolean;
} & Detail;

/**
 * Detail the viewer can drop for speed (QUALITY presets set them all; "plain" doubles as its own
 * View switch). lights/bloom only matter with the 3D stage on.
 */
type Detail = {
  /** The venue's moving lights: everything, cones and string lights only (no floor pools), or off. */
  lights: "full" | "beams" | "off";
  bloom: boolean;
  /** Face animation for everyone, only for faces big enough on screen to read, or nobody. */
  faces: "all" | "near" | "off";
  /** Skirt, hair and accessory helper bones from the stream. */
  secondary: boolean;
  /** Fraction of the screen's resolution to render at. */
  resolution: number;
  /** Frames per second at most (0 = every display frame). */
  fpsCap: number;
  plain: boolean;
  /** Skip members outside the view, and the outline pass of members too small on screen to show it. */
  cull: boolean;
};
type Quality = "game" | "balanced" | "light" | "minimal";
const QUALITY: Record<Quality, { label: string; title: string; detail: Detail }> = {
  game: {
    label: "Game",
    title: "Everything the game draws",
    detail: { lights: "full", bloom: true, faces: "all", secondary: true, resolution: 1, fpsCap: 0, plain: false, cull: false },
  },
  balanced: {
    label: "Balanced",
    title: "Moving lights without their floor pools; faces too small on screen to read stay still",
    detail: { lights: "beams", bloom: true, faces: "near", secondary: true, resolution: 1, fpsCap: 0, plain: false, cull: false },
  },
  light: {
    label: "Light",
    title: "No moving lights or bloom, 75% resolution, 60 fps at most; members out of view aren't drawn, and far-away ones lose their outlines",
    detail: { lights: "off", bloom: false, faces: "near", secondary: true, resolution: 0.75, fpsCap: 60, plain: false, cull: true },
  },
  minimal: {
    label: "Minimal (practice)",
    title: "Plain-coloured members without faces or skirt/hair motion, no stage effects: just the formation and the moves",
    detail: { lights: "off", bloom: false, faces: "off", secondary: false, resolution: 0.75, fpsCap: 60, plain: true, cull: true },
  },
};
const DETAIL_KEYS = Object.keys(QUALITY.game.detail) as (keyof Detail)[];
/** The preset whose values the settings match, or null (custom). */
const qualityOf = (s: Detail): Quality | null =>
  (Object.keys(QUALITY) as Quality[]).find((q) => DETAIL_KEYS.every((k) => QUALITY[q].detail[k] === s[k])) ?? null;

/**
 * Detail settings describe the device, not the live, so they're kept for every live under one key, and With×MEETS
 * (talk in a room) under their own: a concert's practice quality (plain colours, no faces) doesn't carry into them.
 */
const detailStorageKey = (choreo: boolean) => (choreo ? "live-viewer:quality" : "live-viewer:quality-wm");
const pick = (s: Detail): Detail => Object.fromEntries(DETAIL_KEYS.map((k) => [k, s[k]])) as Detail;
const omit = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
/**
 * Detail saved before a key existed: the missing keys come from the preset the saved ones match (Game's
 * if none), so a device on Light stays on Light instead of turning Custom.
 */
function completeDetail(stored: Partial<Detail> | null): Partial<Detail> | null {
  if (!stored || typeof stored !== "object") return stored;
  const missing = DETAIL_KEYS.filter((k) => !(k in stored));
  if (!missing.length) return stored;
  const q = (Object.keys(QUALITY) as Quality[]).find((q) =>
    DETAIL_KEYS.every((k) => missing.includes(k) || QUALITY[q].detail[k] === stored[k])) ?? "game";
  return { ...Object.fromEntries(missing.map((k) => [k, QUALITY[q].detail[k]])), ...stored };
}

/**
 * Auto quality: when playback stays under SLOW_FPS for SLOW_WINDOW_MS (loading excluded), step down a
 * preset and say so. It never steps up, and it's off for good once the user sets the quality by hand.
 */
const autoStorageKey = (choreo: boolean) => (choreo ? "live-viewer:quality-auto" : "live-viewer:quality-auto-wm");
const AUTO_STEPS: Partial<Record<Quality, Quality>> = { game: "balanced", balanced: "light" };
const SLOW_FPS = 25;
const SLOW_WINDOW_MS = 3000;
/** The "add to Home Screen for real full screen" tip, once dismissed. */
const HOME_TIP_STORAGE_KEY = "live-viewer:home-screen-tip";
const fullscreenElement = () =>
  document.fullscreenElement ?? (document as unknown as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ?? null;

const DEFAULTS: Settings = {
  rate: 1, mirror: false, offsetMs: 0, hidden: [], skeleton: false, volume: 1, muted: false,
  othersOpacity: 1, loopGap: 0, segments: [],
  split: false, minimap: false, replay: true,
  moves: false, covers: false,
  ...QUALITY.game.detail,
};
/**
 * Defaults that changed after settings were first saved: the keys each version drops once from every
 * live's saved settings (or only With×MEETS' / Fes×LIVE's, or only one saved value), so they take the new
 * default (anything set again afterwards sticks). The versions applied are kept device-wide, each on its own, so one landing
 * after a higher-numbered one still runs, and a tab on an older build can't run one again.
 */
type SettingsReset = keyof Settings | { key: keyof Settings; only?: "wm" | "fes"; value?: unknown };
const SETTINGS_RESETS: Record<number, SettingsReset[]> = {
  2: ["moves"], // the spin & walk cues start off
  3: ["covers"], // the stream's still images start off: the 3D room shows through the breaks
  // a Fes×LIVE's venue follows its quality: every live saved the old default (off) with each change, while an "on"
  // was chosen
  4: [{ key: "stage", only: "fes", value: false }],
  5: ["minimap", { key: "stage", only: "wm" }], // the formation minimap starts off; a With×MEETS opens in its 3D room
};
/** The highest version applied: what builds before the set below kept (and still read). */
const SETTINGS_VERSION_KEY = "live-viewer:settings-version";
/** Every version applied (a JSON array); missing: everything up to SETTINGS_VERSION_KEY's. */
const SETTINGS_RESETS_KEY = "live-viewer:settings-resets";
function migrateSavedSettings() {
  let applied: number[];
  try {
    applied = JSON.parse(localStorage.getItem(SETTINGS_RESETS_KEY) ?? "null");
  } catch {
    applied = [];
  }
  if (!Array.isArray(applied)) {
    const upTo = Number(localStorage.getItem(SETTINGS_VERSION_KEY) ?? 1);
    applied = Object.keys(SETTINGS_RESETS).map(Number).filter((v) => v <= upTo);
  }
  const pending = Object.keys(SETTINGS_RESETS).map(Number).filter((v) => !applied.includes(v));
  if (pending.length === 0) return;
  const drop = pending.flatMap((v) => SETTINGS_RESETS[v]);
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith("live-viewer:")) continue;
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? "");
      if (!saved || typeof saved !== "object" || !("rate" in saved)) continue; // not a live's settings
      const wm = key.startsWith("live-viewer:wm-");
      for (const r of drop) {
        const { key: k, only, value } = typeof r === "string" ? { key: r, only: undefined, value: undefined } : r;
        if ((only === "wm" && !wm) || (only === "fes" && wm)) continue;
        if (value === undefined || saved[k] === value) delete saved[k];
      }
      localStorage.setItem(key, JSON.stringify(saved));
    } catch {
      // not JSON: not ours to fix
    }
  }
  localStorage.setItem(SETTINGS_RESETS_KEY, JSON.stringify([...applied, ...pending].sort((a, b) => a - b)));
  localStorage.setItem(SETTINGS_VERSION_KEY, String(Math.max(...applied, ...pending)));
}

export default function LiveViewer({ liveId }: { liveId: string }) {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const [browserOpen, setBrowserOpen] = useState(false);
  const browserOpenRef = useRef(false);
  browserOpenRef.current = browserOpen;
  const storageKey = `live-viewer:${liveId}`;

  const containerRef = useRef<HTMLDivElement>(null);
  /**
   * The stage is too narrow for the status pills beside the camera buttons (a phone; a portrait tablet's stage beside
   * the side panel), so they go to its bottom-left corner, which nothing else uses there.
   */
  const [narrowStage, setNarrowStage] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  const clockRef = useRef<PlaybackClock | null>(null);
  const [silent, setSilent] = useState<string | null>(null);
  const stageRef = useRef<LiveStage | null>(null);
  const storeRef = useRef<ChunkStore | null>(null);

  const [index, setIndex] = useState<LiveIndex | null>(null);
  /** The stream's own camera can be shown: its switcher's track (camera.json) or the songs' timeline cameras. */
  const hasOnAir = !!(index?.camera || index?.timelineCameras?.length);
  const [fixedView, setFixedViewState] = useState<FixedView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [buffering, setBuffering] = useState(false);
  /** Play was pressed and the clock waits for the audio to start (clock.waiting), "slow" past its SLOW_START_MS. */
  const [audioWait, setAudioWait] = useState<"wait" | "slow" | null>(null);
  const [models, setModels] = useState({ loaded: 0, total: 0, missing: 0 });
  const [loadingStageModels, setLoadingStageModels] = useState<string[]>([]);
  const [loadingVenue, setLoadingVenue] = useState(false);
  const [onStage, setOnStage] = useState<Set<number>>(new Set());
  const [loopA, setLoopA] = useState<number | null>(null);
  const [loopB, setLoopB] = useState<number | null>(null);
  const [loopOn, setLoopOn] = useState(false);
  const [follow, setFollow] = useState<number | null>(null);
  // who each slot is drawn as and whose motion drives it (wardrobe.ts), kept in the URL for sharing
  const [cast, setCast] = useState<Cast>(() => new Map());
  const castRef = useRef(cast);
  castRef.current = cast;
  /** The URL's cast has been read (it needs the live's member order, so it waits for index.json). */
  const castParsed = useRef(false);
  /** The URL's hidden members (`hide`), read with the cast, until the settings carry them. */
  const urlHidden = useRef<number[] | null>(null);
  /**
   * While the hidden members shown are a link's (`hide`), the visitor's own saved choice, which is what gets
   * stored: a shared link doesn't change their settings. Their own Show/hide clears it.
   */
  const savedHidden = useRef<number[] | null>(null);
  const [wantCatalog, setWantCatalog] = useState(false);
  const catalog = useCostumeCatalog(wantCatalog || cast.size > 0);
  const [fanCam, setFanCam] = useState(false);
  const [camera, setCameraState] = useState<CameraPreset>("front");
  /** The view was dragged, panned or zoomed away from the preset: its button isn't lit (a click snaps back to it). */
  const [cameraMoved, setCameraMoved] = useState(false);
  /** Showing the stream's own camera (camera.json), instead of a preset or orbiting. */
  const [onAir, setOnAirState] = useState(false);
  /**
   * The choreography tools (formation minimap, spin & walk cues, split view, mirror, skeleton, fan cam in
   * front, practice loops) are for Fes×LIVE dances. A With×MEETS is mostly talk in a room: they're hidden
   * there and treated as off, whatever a live's saved settings say.
   */
  const choreo = !liveId.startsWith("wm-");
  // the game's Arena / Stand views (fixedCamera.ts) for the venue, on concert stages (a With×MEETS room's
  // walls stand where the Stand camera would be, and the game offered only its own camera there)
  const fixedViews: FixedView[] = useMemo(() => (choreo && stageCameras(index?.stage) ? ["arena", "stand"] : []), [choreo, index]);
  const [settings, setSettings] = useState<Settings>(() => {
    try {
      migrateSavedSettings();
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
      const device = completeDetail(JSON.parse(localStorage.getItem(detailStorageKey(choreo)) ?? "null"));
      // a live's saved settings carry the detail keys too (from when they were shared by every live): with no detail
      // saved under this kind's key yet (a With×MEETS before it had its own), they're not this kind's choice
      const live = saved && typeof saved === "object" ? (device === null ? omit(saved, DETAIL_KEYS) : saved) : {};
      // a first visit on a phone or tablet starts on Light rather than everything the game draws
      const first = device === null && isTouch() ? QUALITY.light.detail : {};
      return { ...DEFAULTS, ...first, ...live, ...device };
    } catch {
      // storage unreadable or blocked: like a first visit
      return { ...DEFAULTS, ...(isTouch() ? QUALITY.light.detail : {}) };
    }
  });
  const { rate, offsetMs, hidden, volume, muted, othersOpacity, plain, loopGap, segments } = settings;
  const mirror = choreo && settings.mirror;
  const skeleton = choreo && settings.skeleton;
  const split = choreo && settings.split;
  const minimap = choreo && settings.minimap;
  // a stream nobody was on screen in (an ASMR, a radio show) showed its stills the whole time: they're
  // all there is to see, so they stay on, over black between them; its room (livelocation 3 in the
  // archive record) was loaded by the game but never on air, so it isn't downloaded or drawn
  const audioOnly = !!index && index.members.length === 0 && !!index.covers?.length;
  const showCovers = settings.covers || audioOnly;
  // a With×MEETS opens in its room (the stream is the members in it, not a choreography on a floor), a Fes×LIVE on
  // its venue while its lights are on (Game, Balanced, or custom with lights): lighter quality waits to be asked for
  // the ~33 MB venue, and when quality drops (Auto, a crash) the venue goes with it unless it was chosen
  const stageDefault = !choreo || settings.lights !== "off";
  const stageOn = settings.stage ?? stageDefault;
  const showStage = stageOn && !audioOnly;
  // an upright stream (a 1080×1920 video): its cameras kept their vertical fov on that screen, so the
  // stage is a 9:16 frame and the On air view matches the broadcast's framing
  const portrait = !!index?.portrait;
  const { lights, bloom, faces, secondary, resolution, fpsCap, cull } = settings;
  const quality = qualityOf(settings);
  /** Wall-clock time (performance.now) when a paused loop repeat resumes, during a loop gap. */
  const resumeAtRef = useRef<number | null>(null);
  const [gapLeft, setGapLeft] = useState<number | null>(null);
  /** The practice clip being recorded (the one source of truth; rec below only mirrors it for the UI). */
  const recRef = useRef<Recording | null>(null);
  /** A share preview is being rendered offline: the render loop leaves the stage alone. */
  const clipRenderRef = useRef(false);
  /** The instant-replay buffer (settings.replay), fed by the render loop. */
  const replayRef = useRef<ReplayBuffer | null>(null);
  const [replayOff, setReplayOff] = useState<string | null>(null);
  const [rec, setRec] = useState<{ phase: "starting" | "recording" | "saving"; seconds: number; length: number | null } | null>(null);
  const [recNote, setRecNote] = useState<string | null>(null);
  const recSupported = useMemo(recordingSupported, []);
  const update = useCallback((p: Partial<Settings>) => setSettings((s) => ({ ...s, ...p })), []);
  const [autoInitially] = useState(() => {
    let auto = localStorage.getItem(autoStorageKey(choreo));
    if (auto === null) {
      // Auto is newer than the quality setting: a device already on anything but the old default
      // (Game) chose it by hand
      let stored: Partial<Detail> | null = null;
      try {
        stored = completeDetail(JSON.parse(localStorage.getItem(detailStorageKey(choreo)) ?? "null"));
      } catch {
        // unreadable: like a first visit
      }
      auto = stored && qualityOf({ ...QUALITY.game.detail, ...stored }) !== "game" ? "off" : "on";
      localStorage.setItem(autoStorageKey(choreo), auto);
    }
    return auto !== "off";
  });
  const autoQualityRef = useRef(autoInitially);
  /** A detail setting changed by hand: Auto quality stops for good. */
  const updateDetail = useCallback((p: Partial<Detail>) => {
    autoQualityRef.current = false;
    localStorage.setItem(autoStorageKey(choreo), "off");
    update(p);
  }, [update, choreo]);
  const [autoNote, setAutoNote] = useState<{ from: Quality; to: Quality } | null>(null);

  // On-device crash detection (diagnostics.ts): if the last visit died on screen (an iPhone out of
  // memory), say so and drop to Light. The diagnostics panel (?debug=1, the sidebar's Performance &
  // diagnostics button, G, or the notices' Details / Why?) shows the live counters.
  const crashGuardRef = useRef<CrashGuard | null>(null);
  const [crashNote, setCrashNote] = useState<{ report: CrashReport; lightened: boolean } | null>(null);
  const [showDiag, setShowDiag] = useState(() => params.get("debug") === "1");
  const showDiagRef = useRef(showDiag);
  showDiagRef.current = showDiag;
  const [diag, setDiag] = useState<StageDiagnostics | null>(null);
  /** The diagnostics timeline (DiagnosticsPanel's graphs): a sample every 500 ms, the last 2 minutes. */
  const historyRef = useRef<DiagSample[]>([]);
  const [history, setHistory] = useState<DiagSample[]>([]);
  // why it's slow (perfInfo.ts): the GPU, frame timings split into the viewer's work and the rest, hints
  const deviceRef = useRef<DeviceInfo | null>(null);
  const framesRef = useRef(new FrameStats());
  const [perf, setPerf] = useState<PerfSnapshot | null>(null);
  const perfSnapshot = (d: StageDiagnostics): PerfSnapshot => {
    // the window can be rotated or resized after load: its size and DPR as they are now
    const device = deviceRef.current && { ...deviceRef.current, screen: `${innerWidth}×${innerHeight}`, devicePixelRatio: Math.round(devicePixelRatio * 1000) / 1000 };
    const frames = framesRef.current.summary();
    const [w, h] = d.canvas.split("×").map(Number);
    const pixelRatio = Math.round((stageRef.current?.renderer.getPixelRatio() ?? 1) * 100) / 100;
    return { device, frames, hints: device ? perfHints(device, frames, { width: w, height: h, pixelRatio }, d, fpsCapRef.current) : [] };
  };
  const fpsCapRef = useRef(0);
  /** The last Auto quality step and the frames behind it, kept for the panel ("Why?" after the window moved on). */
  const autoStepRef = useRef<AutoStep | null>(null);
  /** Opening the panel: fill it now rather than at the next 500 ms sample, which could be minutes old. */
  const openDiag = (open: boolean) => {
    const stage = stageRef.current;
    if (open && stage) {
      const d = stage.diagnostics();
      setDiag(d);
      setPerf(perfSnapshot(d));
      setHistory(historyRef.current.slice());
    }
    setShowDiag(open);
  };
  /** Everything about this visit's performance, for "Copy report" and window.__liveReport(). */
  const reportRef = useRef(() => ({}) as object);
  const qualityRef = useRef(quality);
  reportRef.current = () => {
    const d = stageRef.current?.diagnostics() ?? null;
    return {
      at: new Date().toISOString(),
      url: location.href,
      quality: quality ?? "custom",
      autoQuality: autoQualityRef.current,
      lastAutoStep: autoStepRef.current,
      settings,
      ...(d ? perfSnapshot(d) : { device: deviceRef.current, frames: framesRef.current.summary(), hints: [] }),
      stats: d,
    };
  };
  qualityRef.current = quality;
  useEffect(() => {
    const guard = new CrashGuard(liveId, qualityRef.current ?? "custom", (report) => {
      const heavy = qualityRef.current === "game" || qualityRef.current === "balanced";
      // and the venue back to following the quality (off on Light), even if it was chosen: it may be what ran out
      if (heavy) update({ ...QUALITY.light.detail, ...(choreo ? { stage: undefined } : {}) });
      setCrashNote({ report, lightened: heavy });
    });
    crashGuardRef.current = guard;
    return () => {
      guard.stop();
      crashGuardRef.current = null;
    };
  }, [liveId, choreo, update]);
  const stepDownRef = useRef(() => {});
  stepDownRef.current = () => {
    const to = quality && AUTO_STEPS[quality];
    if (!quality || !to) return;
    const f = framesRef.current.summary();
    const why = f ? `${f.fps} fps; frame ${f.intervalP50} ms, viewer work ${f.workP50} ms` : "slow frames";
    console.info(`[live] auto quality: ${quality} → ${to} (${why})`);
    autoStepRef.current = { at: Date.now(), from: quality, to, why };
    crashGuardRef.current?.note(`auto quality ${quality} → ${to} (${why})`);
    update(QUALITY[to].detail);
    // a second step while the notice is up: Undo still goes back to where Auto started
    setAutoNote((n) => ({ from: n?.from ?? quality, to }));
  };
  useEffect(() => {
    if (!autoNote) return;
    const id = window.setTimeout(() => setAutoNote(null), 10000);
    return () => window.clearTimeout(id);
  }, [autoNote]);
  /** Loading (motion, models, the venue) slows frames for reasons quality can't fix; Auto skips it. */
  const busyRef = useRef(true);

  // full screen: the element's own when the browser allows it, else (iPhone Safari) the page's whole
  // window ("fake"); either way just the stage, with the transport over it fading out while it plays
  const rootRef = useRef<HTMLDivElement>(null);
  const [fs, setFs] = useState<"native" | "fake" | null>(null);
  const [homeTip, setHomeTip] = useState(false);
  // phones under 430 px wide: the camera row's buttons drop their extra touch padding to fit on one line
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 429px)").matches);
  /** A phone (touch and not the wide layout): the play bar is one row, like YouTube's mobile player. */
  const [phone, setPhone] = useState(isPhone);
  useEffect(() => {
    // the window crossing the wide breakpoint, or the pointer changing (a tablet's keyboard and trackpad)
    const mqs = [matchMedia(WIDE_QUERY), matchMedia("(pointer: coarse)")];
    const on = () => setPhone(isPhone());
    for (const mq of mqs) mq.addEventListener("change", on);
    return () => mqs.forEach((mq) => mq.removeEventListener("change", on));
  }, []);
  useEffect(() => {
    const mq = matchMedia("(max-width: 429px)");
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  /**
   * The controls sit over the picture and fade while it plays, as in the YouTube app: in full screen, and on
   * phones on the page too (play and the skips in the middle, the time, settings and full screen along the bottom).
   */
  const overlay = fs !== null || phone;
  const [chromeShown, setChromeShown] = useState(true);
  /** The keyboard shortcuts dialog (? or the keyboard button) is open. */
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const openShortcuts = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur(); // Space next is play/pause, not this button
    setShortcutsOpen(true);
  };
  /** The transport's gear panel is open (phones: speed, loop, mute, mirror, skeleton, record; With×MEETS on wide screens: speed and loop). */
  const [gearOpen, setGearOpen] = useState(false);
  const gearRef = useRef<HTMLDivElement>(null);
  /** The camera menu (the game's camera-type sidebar: Dynamic / Arena / Stand view, idol camera) is open. */
  const [camMenuOpen, setCamMenuOpen] = useState(false);
  const camMenuRef = useRef<HTMLDivElement>(null);
  /** The stage's box (the camera dial is laid out in its pixels). */
  const stageBoxRef = useRef<HTMLDivElement>(null);
  const [stageBox, setStageBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = stageBoxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStageBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const chromeTimerRef = useRef(0);
  const pokeChrome = useCallback(() => {
    setChromeShown(true);
    window.clearTimeout(chromeTimerRef.current);
    chromeTimerRef.current = window.setTimeout(() => setChromeShown(false), 3000);
  }, []);
  const hideChrome = useCallback(() => {
    window.clearTimeout(chromeTimerRef.current);
    setChromeShown(false);
  }, []);
  /** A finger's tap on the stage (stageTaps.ts), at client x, y, lifted at t; set below, once seekBy exists. */
  const tapRef = useRef<(x: number, y: number, t: number) => void>(() => {});
  /** The last tap: when, which third of the stage (-1 left, 0 middle, 1 right), whether the controls were
   * hidden before it, and whether it skipped. */
  const lastTapRef = useRef<{ t: number; side: -1 | 0 | 1; wasHidden: boolean; skipped: boolean } | null>(null);
  useEffect(() => {
    const sync = () => setFs((f) => (fullscreenElement() ? "native" : f === "native" ? null : f));
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, []);
  useEffect(() => {
    if (fs !== "fake") return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setFs(null);
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = overflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [fs]);
  useEffect(() => {
    if (overlay) pokeChrome();
  }, [fs, overlay, playing, pokeChrome]);
  const toggleFullscreen = () => {
    if (fs === "native") {
      const d = document as unknown as { exitFullscreen?: () => Promise<void>; webkitExitFullscreen?: () => void };
      void (d.exitFullscreen ?? d.webkitExitFullscreen)?.call(document);
      return;
    }
    if (fs === "fake") return setFs(null);
    const el = rootRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | undefined }) | null;
    if (!el) return;
    const fake = () => {
      setFs("fake");
      const homeScreen = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone;
      const iOS = /iP(hone|od|ad)/.test(navigator.userAgent);
      if (iOS && !homeScreen && !localStorage.getItem(HOME_TIP_STORAGE_KEY)) setHomeTip(true);
    };
    const req = el.requestFullscreen ?? el.webkitRequestFullscreen;
    if (!req) return fake();
    const done = req.call(el);
    // phones turn to the stream's shape like a video app: sideways, or upright for an upright stream
    // (Android; browsers that can't lock refuse quietly)
    const lock = () => {
      if (isTouch()) (screen.orientation as { lock?: (o: string) => Promise<void> }).lock?.(portrait ? "portrait" : "landscape").catch(() => {});
    };
    if (done) done.then(lock, fake);
    else window.setTimeout(() => !fullscreenElement() && fake(), 150); // old WebKit returns nothing
  };
  // the controls stay up while the gear panel is open
  const chromeHidden = overlay && !chromeShown && playing && !gearOpen && !camMenuOpen;
  // the gear panel closes on a tap or click anywhere outside it (a tap on the stage closes it through
  // tapRef, without also toggling the controls) and on Escape
  useEffect(() => {
    if (!gearOpen && !camMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (t === stageRef.current?.renderer.domElement) return;
      if (!gearRef.current?.contains(t)) setGearOpen(false);
      if (!camMenuRef.current?.contains(t)) setCamMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setGearOpen(false);
      setCamMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [gearOpen, camMenuOpen]);
  // controls over the picture and up: lift the subtitles just clear of them (the scrub bar, or on phones the row
  // above it)
  const pictureRef = useRef<HTMLDivElement>(null);
  const scrubRef = useRef<HTMLDivElement>(null);
  const playRowRef = useRef<HTMLDivElement>(null);
  const [subLift, setSubLift] = useState(0);
  useEffect(() => {
    if (!overlay || chromeHidden) {
      setSubLift(0);
      return;
    }
    const measure = () => {
      const pic = pictureRef.current?.getBoundingClientRect();
      const bar = scrubRef.current?.getBoundingClientRect();
      const row = playRowRef.current?.getBoundingClientRect();
      const top = Math.min(bar?.top ?? Infinity, row?.top ?? Infinity);
      if (pic && top < Infinity) setSubLift(Math.max(0, Math.round(pic.bottom - top + 6)));
    };
    measure();
    const t = setTimeout(measure, 350); // after the controls' fade-in and any layout change
    window.addEventListener("resize", measure);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", measure);
    };
  }, [fs, overlay, chromeHidden, portrait]);
  useEffect(() => {
    // (an unset stage isn't written: the live follows the quality the next time it's opened)
    const own = savedHidden.current ? { ...settings, hidden: savedHidden.current } : settings;
    localStorage.setItem(storageKey, JSON.stringify(own));
    localStorage.setItem(detailStorageKey(choreo), JSON.stringify(pick(settings)));
  }, [storageKey, settings, choreo]);

  const base = `${ASSET_BASE}/${liveId}`;
  const duration = index?.duration ?? 0;

  // spin/walk markers: cues for the followed (or only visible) member
  const moves = choreo && settings.moves;
  const movesFile = useMoves(choreo ? base : null);
  const cueMember = moves && movesFile ? cueMemberFor(follow, onStage, hidden) : null;
  const cueEvents = cueMember === null ? undefined : movesFile?.members[String(cueMember)];
  const arrowsRef = useRef(new MoveArrows());
  const cueRef = useRef({ cid: cueMember, events: cueEvents, lead: leadFor(rate) });
  cueRef.current = { cid: cueMember, events: cueEvents, lead: leadFor(rate) };
  // the move-cue arrows are drawn into the scene, so a paused view redraws when they change
  useEffect(() => stageRef.current?.invalidate(), [cueMember, cueEvents, rate]);

  const songs = useMemo(() => {
    if (!index) return [];
    const tl = index.timelines as (LiveIndex["timelines"][number] & {
      label?: string; kind?: string; titleEn?: string; titleJa?: string;
    })[];
    const pretty = (s: string) => s.replace(/_\d{4}$/, "").replace(/^\w/, (c) => c.toUpperCase());
    const list = tl
      .map((t, i) => ({ ...t, end: tl[i + 1]?.start ?? index.duration }))
      .filter((t) => t.kind === "song")
      .map((t) => ({
        label: t.titleEn ?? pretty(t.label ?? t.timeline),
        sub: t.titleJa && t.titleJa !== t.titleEn ? t.titleJa : "",
        start: Math.max(0, t.start),
        end: t.end,
      }));
    if (list.length || !index.chapters?.length) return list;
    // no songs (a With×MEETS): the archive's chapters instead
    const ch = index.chapters;
    return ch.map((c, i) => ({ label: chapterLabel(c.name), sub: c.name, start: c.start, end: ch[i + 1]?.start ?? index.duration }));
  }, [index]);
  const byChapter = !!index?.chapters?.length && !(index.timelines as { kind?: string }[]).some((t) => t.kind === "song");

  // load the live index
  useEffect(() => {
    fetch(`${base}/index.json`)
      .then((r) => {
        if (!r.ok) throw new Error(`index.json: HTTP ${r.status}`);
        return r.json();
      })
      .then((ix: LiveIndex) => setIndex(ix))
      .catch((e) => setError(String(e)));
  }, [base]);

  // With×MEETS subtitles (subs.json), when the stream has them; the language is chosen device-wide
  const [subs, setSubs] = useState<Subtitles | null>(null);
  const [subMode, setSubModeState] = useState<SubMode>(
    () => (localStorage.getItem(SUB_MODE_STORAGE_KEY) as SubMode | null) ?? "en",
  );
  const setSubMode = (m: SubMode) => {
    setSubModeState(m);
    localStorage.setItem(SUB_MODE_STORAGE_KEY, m);
    if (m !== "off") localStorage.setItem(SUB_LAST_STORAGE_KEY, m);
  };
  const toggleSubs = () =>
    setSubMode(subMode === "off" ? ((localStorage.getItem(SUB_LAST_STORAGE_KEY) as SubMode | null) ?? "en") : "off");
  const [subStyle, setSubStyleState] = useState<SubStyle>(
    () => (localStorage.getItem(SUB_STYLE_STORAGE_KEY) as SubStyle | null) ?? "box",
  );
  const setSubStyle = (st: SubStyle) => {
    setSubStyleState(st);
    localStorage.setItem(SUB_STYLE_STORAGE_KEY, st);
  };
  useEffect(() => {
    setSubs(null);
    if (!index?.subs) return;
    let live = true;
    loadSubtitles(`${base}/${index.subs}`)
      .then((s) => live && setSubs(s))
      .catch((e) => console.warn("subtitles:", e));
    return () => {
      live = false;
    };
  }, [base, index]);

  // build the stage
  useEffect(() => {
    if (!index || !containerRef.current) return;
    const store = new ChunkStore(base, index);
    storeRef.current = store;
    const stage = new LiveStage(containerRef.current, store, index, ASSET_BASE, base);
    if (params.get("astc") === "0") stage.useAstc = false;
    stageRef.current = stage;
    (window as unknown as { __liveStage?: LiveStage }).__liveStage = stage; // for debugging in devtools
    deviceRef.current = deviceInfo(stage.renderer);
    framesRef.current = new FrameStats();
    console.info(`[live] device: ${deviceLine(deviceRef.current)}`);
    // the same report as the panel's Copy button, from devtools
    (window as unknown as { __liveReport?: () => object }).__liveReport = () => reportRef.current();
    stage.onPosed = (t) =>
      arrowsRef.current.update(stage, t, cueRef.current.events, cueRef.current.cid, cueRef.current.lead);
    const onResize = () => {
      stage.resize();
      setNarrowStage((containerRef.current?.clientWidth ?? 1000) < (isTouch() ? 560 : 440)); // the camera bar's width, roughly
    };
    onResize();
    window.addEventListener("resize", onResize);
    const ro = new ResizeObserver(onResize);
    ro.observe(containerRef.current);
    const taps = new StageTaps(containerRef.current, stage.renderer.domElement, stage.controls, (x, y, t) => tapRef.current(x, y, t));
    // the user grabbed the view (orbit, pan or zoom; a tap never reaches the controls)
    const onGrab = () => setCameraMoved(true);
    stage.controls.addEventListener("start", onGrab);

    const song = params.get("song");
    const startT = Number(params.get("t") ?? NaN);
    const tl = (index.timelines as { start: number; label?: string }[]).find((x) => x.label?.startsWith(song ?? "aishii"));
    const t0 = Number.isFinite(startT) ? startT : Math.max(0, tl?.start ?? 0);
    if (audioRef.current && !clockRef.current) clockRef.current = new PlaybackClock(audioRef.current);
    if (clockRef.current) clockRef.current.time = t0;
    setTime(t0);
    setBuffering(!store.isReady(t0));
    store.prefetch(t0);
    if (!castParsed.current) {
      castParsed.current = true;
      castRef.current = parseCast(params, index.members.map((m) => m.characterId));
      setCast(castRef.current);
      urlHidden.current = parseHidden(params, index.members.map((m) => m.characterId));
      const fromLink = urlHidden.current;
      if (fromLink) {
        setSettings((s) => {
          savedHidden.current = s.hidden;
          return { ...s, hidden: fromLink };
        });
      }
    }
    stage.setCast(castRef.current); // before preload, so it loads the costumes she'll be drawn in
    stage.preload(t0);

    return () => {
      window.removeEventListener("resize", onResize);
      ro.disconnect();
      taps.dispose();
      stage.controls.removeEventListener("start", onGrab);
      // a recording of this canvas would go on capturing a dead one: end it with what it has
      void stopRecordingRef.current("The stage was reloaded, so the recording stopped");
      stage.dispose();
      stageRef.current = null;
    };
  }, [index, base, params]);

  // render loop: the playback clock (audio when it plays, else silent) drives everything
  useEffect(() => {
    let raf = 0;
    let lastUi = 0;
    let lastDraw = 0;
    let lastDiag = 0;
    let drawsSinceDiag = 0;
    let lastTick = 0;
    let slowStart = 0;
    let slowFrames = 0;
    const tick = (now: number) => {
      const tickStart = performance.now();
      let drewPlayback = false;
      const clock = clockRef.current;
      const stage = stageRef.current;
      // nothing to draw under the Fes×LIVE browser (it covers the stage); the clock is paused
      if (clock && stage && !browserOpenRef.current) {
        clock.sync();
        const r = recRef.current;
        let clipEnded = false;
        if (r?.rec) {
          if (r.rec.state === "inactive") stopRecordingRef.current("The browser stopped the recording early");
          else if (r.until !== null && clock.time >= r.until) {
            // stay on the clip's last frame, just before B: at B the loop would wrap (every frame,
            // paused or not) and a loop gap would start playing again
            clock.pause();
            clock.time = r.until - 0.001;
            resumeAtRef.current = null;
            clipEnded = true;
            stopRecordingRef.current();
          } else r.rec.setPaused(clock.paused);
        }
        // a share preview runs to its own end, through the A/B loop if one is on
        if (!clipEnded && !r?.onDone && loopOn && loopA !== null && loopB !== null && loopB > loopA && clock.time >= loopB) {
          clock.time = loopA;
          if (loopGap > 0) {
            clock.pause();
            resumeAtRef.current = now + loopGap * 1000;
          }
        }
        if (resumeAtRef.current !== null && now >= resumeAtRef.current) {
          resumeAtRef.current = null;
          clock.play();
        }
        const t = clock.time + offsetMs / 1000;
        // the frame cap skips drawing, not the clock or the loop logic above; the schedule advances by
        // whole intervals so a 60 fps cap on a 75 or 144 Hz display averages 60, not every other frame
        const interval = fpsCap ? 1000 / fpsCap : 0;
        // render on demand: while paused with nothing changed (time, camera, settings, a load
        // finishing) the update and render are skipped; the cap only paces frames that change
        // a share preview rendering offline owns the stage (shareRender.ts) until it's done
        if (!clipRenderRef.current && stage.needsUpdate(t) && (!fpsCap || now - lastDraw >= interval - 1)) {
          lastDraw = fpsCap && now - lastDraw < 2 * interval ? lastDraw + interval : now;
          stage.update(t); // draws the move-cue arrows through onPosed, after posing
          // instant replay: the frame just drawn, while playing at 1× (live time = the audio clock)
          if (replayRef.current && !clock.paused && clock.rate === 1 && !r) {
            replayRef.current.capture(stage.renderer.domElement, clock.time);
          }
          // playback frames only: a paused view draws on demand, and loading frames (costume setup, a
          // chunk not there yet) aren't what playback costs; recorded at the end of the tick
          drewPlayback = !clock.paused && !busyRef.current && !!storeRef.current?.isReady(t);
          if (!drewPlayback) framesRef.current.gap();
          drawsSinceDiag++;
        }
        // Auto quality counts animation frames while playing (not draws, so a frame cap isn't slow);
        // a gap of over a second (a hidden or throttled tab, not a slow frame) starts the window over;
        // never while recording, where a step would change the captured canvas's size and look
        if (!autoQualityRef.current || clock.paused || busyRef.current || r || now - lastTick > 1000 || document.hidden) {
          slowStart = now;
          slowFrames = 0;
        } else if (++slowFrames && now - slowStart >= SLOW_WINDOW_MS) {
          if ((slowFrames * 1000) / (now - slowStart) < SLOW_FPS) stepDownRef.current();
          slowStart = now;
          slowFrames = 0;
        }
        lastTick = now;
        // while a share preview renders, the React UI holds still: its re-renders would take frames
        // from the render (most of them on slow devices; shareRender.ts)
        if (!clipRenderRef.current && now - lastUi > 50) {
          lastUi = now;
          setTime(clock.time);
          setPlaying(!clock.paused || resumeAtRef.current !== null);
          setGapLeft(resumeAtRef.current === null ? null : Math.ceil((resumeAtRef.current - now) / 1000));
          const rr = recRef.current?.rec;
          if (rr) {
            const until = recRef.current?.until ?? null;
            // what's left of the loop at the current speed, so a speed change mid-clip updates the total
            const length = until === null ? null : rr.seconds + Math.max(0, until - clock.time) / clock.rate;
            setRec((p) => (p && p.phase === "recording" ? { ...p, seconds: rr.seconds, length } : p));
          }
          setSilent(clock.silentReason);
          setBuffering(!storeRef.current?.isReady(t));
          setAudioWait(clock.waiting ? (clock.slowStart ? "slow" : "wait") : null);
          const loaded = stage.loadedModels();
          setModels(loaded);
          const pending = stage.pendingStageModels(t);
          setLoadingStageModels((prev) =>
            prev.length === pending.length && prev.every((n, i) => n === pending[i]) ? prev : pending,
          );
          setLoadingVenue(stage.stageLoading);
          busyRef.current =
            !storeRef.current?.isReady(t) || clock.waiting || pending.length > 0 || stage.stageLoading ||
            // phones load costumes as needed: any being set up still hitches frames
            (stage.lowMemory ? stage.rigsLoading() > 0 : loaded.loaded + loaded.missing < loaded.total);
          const staged = stage.onStageMembers();
          setOnStage((prev) => (prev.size === staged.size && [...staged].every((c) => prev.has(c)) ? prev : staged));
          if (now - lastDiag > 500) {
            const d = stage.diagnostics();
            const perf = perfSnapshot(d);
            crashGuardRef.current?.beat(d, qualityRef.current ?? "custom", perf);
            const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
            const h = historyRef.current;
            h.push({
              at: now,
              heapMB: heap ? heap.usedJSHeapSize / 1e6 : null,
              dataMB: (d.motion.bytes + d.lip.bytes + d.sub.bytes) / 1e6,
              downloads: d.motion.inflight + d.lip.inflight + d.sub.inflight,
              costumes: d.rigs,
              textureMB: d.textureMB,
              textures: d.textures,
              fps: lastDiag ? (drawsSinceDiag * 1000) / (now - lastDiag) : 0,
            });
            if (h.length > 240) h.shift();
            drawsSinceDiag = 0;
            lastDiag = now;
            if (showDiagRef.current) {
              setDiag(d);
              setPerf(perf);
              setHistory(h.slice());
            }
          }
        }
      }
      // the viewer's main-thread work for the frame: the whole tick (update, UI state, diagnostics). React
      // renders the state set here later, outside it, so slow re-renders show in the interval instead
      if (drewPlayback) framesRef.current.record(now, performance.now() - tickStart);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [loopOn, loopA, loopB, offsetMs, loopGap, fpsCap]);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    a.volume = volume;
    a.muted = muted;
  }, [volume, muted]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !index) return;
    for (const m of index.members) stage.setVisible(m.characterId, !hidden.includes(m.characterId));
    stage.showSkeleton = skeleton;
    stage.othersOpacity = othersOpacity;
    stage.plain = plain;
  }, [hidden, skeleton, othersOpacity, plain, index]);

  useEffect(() => {
    // not before the URL's cast has been read, nor with the stale state of the render that read it
    if (!index || !castParsed.current || cast !== castRef.current) return;
    stageRef.current?.setCast(cast);
    writeCast(cast, index.members.map((m) => m.characterId));
  }, [cast, index]);

  useEffect(() => {
    // likewise the hidden members, once the URL's are in the settings (not the saved ones they replace)
    if (!index || !castParsed.current || (urlHidden.current && hidden !== urlHidden.current)) return;
    urlHidden.current = null;
    writeHidden(hidden, index.members.map((m) => m.characterId));
  }, [hidden, index]);

  // Mirror flips only the main (front) view, through its projection, so split halves never swap.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.split = split;
    stage.mirror = mirror;
  }, [split, mirror, index]);

  useEffect(() => {
    stageRef.current?.setStage(showStage);
  }, [showStage, index]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.movingLights = lights;
    stage.bloom = bloom;
    stage.faces = faces;
    stage.subBones = secondary;
    stage.cullMembers = cull;
    stage.setResolution(resolution);
    // frame timings and hints describe the settings they were measured with
    framesRef.current = new FrameStats();
  }, [lights, bloom, faces, secondary, resolution, cull, index]);
  fpsCapRef.current = fpsCap;

  const seek = useCallback(
    (t: number) => {
      const clock = clockRef.current;
      if (!clock) return;
      resumeAtRef.current = null; // moving the playhead cancels a pending loop repeat
      replayRef.current?.reset(); // instant replay keeps only one unbroken stretch (replayBuffer.ts)
      clock.time = Math.min(Math.max(0, t), duration || t);
      setTime(clock.time);
      crashGuardRef.current?.note(`seek ${fmt(clock.time)}`);
    },
    [duration],
  );

  /** Shift held: the skip buttons and arrow keys step 1 s instead of 5, and hold-to-slow goes slower. */
  const [shiftHeld, setShiftHeld] = useState(false);
  const skipStep = skipFor(shiftHeld);
  useEffect(() => {
    // every key and click carries the real Shift state, which fixes a release the page missed (an OS
    // shortcut swallowing the keyup); typing in a field or the archive browser doesn't switch it on
    const sync = (e: KeyboardEvent | PointerEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
      setShiftHeld(e.shiftKey && !typing && !browserOpenRef.current);
    };
    const release = () => setShiftHeld(false); // Shift let go in another window
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    window.addEventListener("pointerdown", sync);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("pointerdown", sync);
      window.removeEventListener("blur", release);
    };
  }, []);

  /**
   * Skip by delta seconds with a YouTube-style "‹ −5" flash on that side of the stage; skips the same
   * way while it's still showing add up (−5, −10, …).
   */
  const [seekFlash, setSeekFlash] = useState<{ amount: number; n: number; fading: boolean } | null>(null);
  /** repeat: a held key's auto-repeat, which adds to the total without popping the flash in again */
  const seekBy = (delta: number, repeat = false) => {
    const clock = clockRef.current;
    if (!clock) return;
    const from = clock.time;
    seek(from + delta);
    const moved = clock.time - from; // less than delta at either end of the live
    if (Math.abs(moved) < 0.05) return;
    setSeekFlash((f) => ({
      amount: f && Math.sign(f.amount) === Math.sign(moved) ? f.amount + moved : moved,
      n: (f?.n ?? 0) + (repeat && f ? 0 : 1),
      fading: false,
    }));
  };
  // shown 0.6 s after the last skip, then faded out
  useEffect(() => {
    if (!seekFlash) return;
    const fade = window.setTimeout(() => setSeekFlash((f) => f && { ...f, fading: true }), 600);
    const clear = window.setTimeout(() => setSeekFlash(null), 850);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(clear);
    };
  }, [seekFlash?.n, seekFlash?.amount]);

  // a finger's tap on the stage, as in the YouTube app: with the controls over the picture (full screen,
  // phones) it shows them, or hides them if they're up; a double tap on the left or right third skips back
  // or forward by the skip buttons' 5 s (and puts the controls back the way they were before its first
  // tap), each further tap there adding 5 more
  tapRef.current = (x, y, now) => {
    // a tap outside the open gear panel or camera menu only closes it
    if (gearOpen || camMenuOpen) {
      setGearOpen(false);
      setCamMenuOpen(false);
      return;
    }
    const r = containerRef.current?.getBoundingClientRect();
    if (!r) return;
    const f = (x - r.left) / r.width;
    const side = f < 1 / 3 ? -1 : f > 2 / 3 ? 1 : 0;
    const last = lastTapRef.current;
    if (side && last && last.side === side && now - last.t < DOUBLE_TAP_MS) {
      lastTapRef.current = { ...last, t: now, skipped: true };
      if (!last.skipped && overlay) (last.wasHidden ? hideChrome : pokeChrome)();
      seekBy(side * skipFor(false));
      return;
    }
    lastTapRef.current = { t: now, side, wasHidden: chromeHidden, skipped: false };
    if (overlay) (chromeHidden ? pokeChrome : hideChrome)();
  };

  const togglePlay = useCallback(() => {
    const clock = clockRef.current;
    if (!clock) return;
    crashGuardRef.current?.note(clock.paused ? "play" : "pause");
    if (resumeAtRef.current !== null) {
      // pausing during a loop gap: cancel the pending repeat
      resumeAtRef.current = null;
      setPlaying(false);
      setGapLeft(null);
      return;
    }
    if (clock.paused) {
      if (loopOn && loopA !== null && loopB !== null && (clock.time >= loopB || clock.time < loopA)) clock.time = loopA;
      clock.play();
    } else clock.pause();
    setPlaying(!clock.paused);
  }, [loopOn, loopA, loopB]);

  /**
   * Hold-to-slow: Z plays at 0.5× (Shift+Z 0.25×) while held, starting playback if it was paused; letting
   * go goes back to the chosen speed and play state. It's not a saved setting.
   */
  const slowRef = useRef<{ wasPlaying: boolean } | null>(null);
  const [slowHeld, setSlowHeld] = useState(false);
  const startSlow = () => {
    const clock = clockRef.current;
    if (!clock || slowRef.current) return;
    slowRef.current = { wasPlaying: !clock.paused || resumeAtRef.current !== null };
    setSlowHeld(true);
    if (clock.paused && resumeAtRef.current === null) togglePlay();
  };
  const stopSlowRef = useRef(() => {});
  stopSlowRef.current = () => {
    const s = slowRef.current;
    if (!s) return;
    slowRef.current = null;
    setSlowHeld(false);
    const clock = clockRef.current;
    // paused before: pause again (togglePlay also cancels a loop gap's pending repeat), unless a
    // recording started meanwhile
    if (clock && !s.wasPlaying && !recRef.current && (!clock.paused || resumeAtRef.current !== null)) togglePlay();
  };
  useEffect(() => {
    // Z's keyup, or Meta/Control going down: on macOS a key held with Cmd never gets its keyup
    const onUp = (e: KeyboardEvent) => e.key.toLowerCase() === "z" && stopSlowRef.current();
    const onDown = (e: KeyboardEvent) => (e.key === "Meta" || e.key === "Control") && stopSlowRef.current();
    const release = () => stopSlowRef.current(); // Z let go in another window
    window.addEventListener("keyup", onUp);
    window.addEventListener("keydown", onDown);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("blur", release);
    };
  }, []);
  /** The speed the clock actually plays at: the chosen one, or hold-to-slow's (never faster than chosen). */
  const playRate = slowHeld ? Math.min(rate, shiftHeld ? 0.25 : 0.5) : rate;
  useEffect(() => {
    if (clockRef.current) clockRef.current.rate = playRate;
  }, [playRate, index]);

  const step = useCallback(
    (dir: 1 | -1) => {
      clockRef.current?.pause();
      seek((clockRef.current?.time ?? 0) + dir * FRAME);
    },
    [seek],
  );

  const setCamera = useCallback((p: CameraPreset) => {
    setCameraState(p);
    setCameraMoved(false);
    setOnAirState(false);
    setFixedViewState(null);
    const stage = stageRef.current;
    if (stage?.fanCamActive) {
      // a preset hands the view back from the fan cam; she stays followed
      const cid = stage.follow;
      stage.fanCam(null);
      stage.follow = cid;
      setFanCam(false);
    }
    stage?.setCamera(p);
  }, []);

  const setOnAir = useCallback((on: boolean) => {
    setOnAirState(on);
    const stage = stageRef.current;
    if (on) {
      // the stream's camera replaces following a member, the fan cam and the Arena / Stand view
      setFixedViewState(null);
      setFollow(null);
      setFanCam(false);
      stage?.fanCam(null);
    }
    stage?.setOnAir(on);
  }, []);

  const setFollowMember = useCallback((cid: number | null) => {
    setFollow(cid);
    setFanCam(false);
    const stage = stageRef.current;
    if (cid !== null) {
      setFixedViewState(null); // stage.setCamera below takes the view back from a fixed view
      setOnAirState(false); // following her is the viewer's camera, not the stream's
      stage?.setOnAir(false);
    }
    if (stage) {
      if (stage.fanCamActive) stage.fanCam(null); // hands the view back (orbiting, the viewer's fov)
      stage.follow = cid;
      stage.setCamera(camera);
      setCameraMoved(false); // the view is back on the preset (around her, or the stage)
    }
  }, [camera]);

  /** Fan cam: the game's idol camera on one member (LiveStage.fanCam, idolCamera.ts). */
  const startFanCam = useCallback((cid: number | null) => {
    setFollow(cid);
    setFanCam(cid !== null);
    if (cid !== null) {
      setFixedViewState(null);
      setOnAirState(false);
      stageRef.current?.setOnAir(false);
    }
    stageRef.current?.fanCam(cid);
  }, []);

  /** The game's Arena / Stand view (LiveStage.setFixedView, fixedCamera.ts); null hands the view back to the preset. */
  const selectFixedView = useCallback((v: FixedView | null) => {
    setFixedViewState(v);
    if (v) {
      setOnAirState(false);
      setFanCam(false);
      setFollow(null);
    }
    stageRef.current?.setFixedView(v);
  }, []);

  const toggleHidden = (cid: number) => {
    savedHidden.current = null; // her own choice from here on
    update({ hidden: hidden.includes(cid) ? hidden.filter((h) => h !== cid) : [...hidden, cid] });
  };
  const solo = (cid: number) => {
    const all = index?.members.map((m) => m.characterId) ?? [];
    const isSolo = hidden.length === all.length - 1 && !hidden.includes(cid);
    savedHidden.current = null;
    update({ hidden: isSolo ? [] : all.filter((c) => c !== cid) });
  };

  const setPoint = (which: "A" | "B") => {
    const t = clockRef.current?.time ?? 0;
    if (which === "A") {
      setLoopA(t);
      if (loopB !== null && loopB <= t) setLoopB(null);
    } else {
      setLoopB(t);
      if (loopA !== null && loopA >= t) setLoopA(null);
    }
  };
  useEffect(() => {
    if (loopA !== null && loopB !== null && loopB > loopA) setLoopOn(true);
  }, [loopA, loopB]);

  const loopSong = (s: { start: number; end: number }) => {
    setLoopA(s.start);
    setLoopB(s.end);
    setLoopOn(true);
    seek(s.start);
  };

  const songAt = useCallback((t: number) => songs.find((s) => t >= s.start && t < s.end), [songs]);

  /** Save the current A/B loop, named after its song and the times within the song. */
  const saveSegment = () => {
    if (loopA === null || loopB === null || loopB <= loopA) return;
    const song = songAt(loopA);
    const name = `${song?.label ?? "Live"} ${songTime(loopA, song)}–${songTime(loopB, song)}`;
    update({ segments: [...segments, { id: `${Date.now()}`, name, a: loopA, b: loopB }] });
  };
  /** End the clip and download it (or cancel one still getting ready). reason: why it ended early. */
  const stopRecording = useCallback(async (reason?: string) => {
    const r = recRef.current;
    if (!r) return;
    recRef.current = null;
    if (!r.rec) {
      r.cancelled = true;
      setRec(null);
      r.onDone?.(null, null, reason ?? "Cancelled");
      return;
    }
    setRec((p) => (p ? { ...p, phase: "saving" } : p));
    const blob = await r.rec.stop();
    setRec(null);
    if (r.onDone) {
      r.onDone(blob.size ? blob : null, r.rec, reason ?? r.rec.error ?? (blob.size ? undefined : "Nothing was recorded"));
      return;
    }
    const lead = reason ? `${reason}. ` : r.rec.error ? `Recording error (${r.rec.error}). ` : "";
    if (!blob.size) {
      setRecNote(`${lead}Nothing was recorded.`);
      return;
    }
    const rates = [...r.rates];
    const speed = rates.length > 1 ? "mixed speed" : rates[0] !== 1 ? `${rates[0]}x` : "";
    const name = [r.base, speed, r.mirrored ? "mirrored" : ""].filter(Boolean).join(" ").replace(/[\\/:*?"<>|]/g, "_");
    downloadBlob(blob, `${name}.${r.rec.extension}`);
    setRecNote(
      `${lead}Saved ${name}.${r.rec.extension} (${(blob.size / 1e6).toFixed(1)} MB)` +
        (r.rec.hasAudio
          ? ""
          : audioRef.current?.error
            ? " without sound: this browser can't play the live's audio"
            : " without sound: this browser can't capture the audio") +
        (r.rec.problem ? `. ${r.rec.problem}` : ""),
    );
  }, []);
  const stopRecordingRef = useRef(stopRecording);
  stopRecordingRef.current = stopRecording;

  // the clip's name says which speeds and whether a mirrored view it used
  useEffect(() => {
    const r = recRef.current;
    if (r?.phase !== "recording") return;
    r.rates.add(playRate);
    if (mirror) r.mirrored = true;
  }, [playRate, mirror]);

  // A hidden tab stops the render loop but not the audio or the recorder, which would fill the clip
  // with a still frame and run past B: pause both. Play resumes.
  useEffect(() => {
    const onVisibility = () => {
      const r = recRef.current;
      if (!document.hidden || !r?.rec) return;
      clockRef.current?.pause();
      r.rec.setPaused(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  /**
   * Record a practice clip of what's on screen. With an A/B loop it records one pass of the loop
   * (waiting at A until that stretch's motion and models are loaded); otherwise it plays from here
   * until stopped. Pausing pauses the recording. A share preview (`preview`) records its own stretch
   * the same way and hands the clip to `onDone` instead of downloading it.
   */
  const startRecording = useCallback(async (preview?: {
    a: number; b: number; bitrate: number; onDone: NonNullable<Recording["onDone"]>;
  }) => {
    const stage = stageRef.current;
    const clock = clockRef.current;
    if (!stage || !clock || recRef.current) {
      preview?.onDone(null, null, recRef.current ? "A recording is already running" : "The stage isn't ready");
      return;
    }
    const loop = preview ?? (loopA !== null && loopB !== null && loopB > loopA ? { a: loopA, b: loopB } : null);
    const from = loop?.a ?? clock.time;
    const song = songAt(from);
    const at = (t: number) => songTime(t, song).replace(":", "m");
    const entry: Recording = {
      phase: "starting", cancelled: false, rec: null, until: loop?.b ?? null,
      base: [liveId, song?.label ?? "", loop ? `${at(loop.a)}-${at(loop.b)}` : at(from)].filter(Boolean).join(" "),
      rates: new Set([playRate]), mirrored: mirror, onDone: preview?.onDone,
    };
    recRef.current = entry;
    setRecNote(null);
    setRec({ phase: "starting", seconds: 0, length: null });
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const toA = (a: number) => {
      clock.pause();
      resumeAtRef.current = null;
      seek(a);
    };
    try {
      if (loop) {
        toA(loop.a);
        const t = loop.a + offsetMs / 1000;
        const deadline = performance.now() + 20_000;
        // the same "busy" as the render loop's: motion, venue and costumes all set up
        while (!entry.cancelled && performance.now() < deadline &&
               (!storeRef.current?.isReady(t) || stage.pendingStageModels(t).length > 0 || stage.stageLoading || modelsLoading(stage))) {
          await new Promise((r) => setTimeout(r, 100));
        }
        toA(loop.a); // in case the playhead moved while it waited
      }
      // A drawn, and the layout settled, before the first recorded frame: clearing the last "Saved"
      // note shortens the bar below the stage, and a canvas resize mid-clip would keep the clip avc3
      // (not playable in QuickTime, recorder.ts). Paused meanwhile, so the clip starts where its name says.
      clock.pause();
      await frame();
      if (entry.cancelled || stageRef.current !== stage) {
        if (recRef.current === entry) recRef.current = null;
        if (!entry.cancelled) {
          setRec(null);
          entry.onDone?.(null, null, "The stage was reloaded");
        }
        return;
      }
      const recorder = new ClipRecorder(stage.renderer.domElement, audioRef.current, 60, preview?.bitrate);
      recorder.start();
      entry.rec = recorder;
      entry.phase = "recording";
      // a preview is real time, whatever speed the viewer is on (recordPreview puts the speed back)
      if (preview) clock.rate = 1;
      clock.play();
      setRec({ phase: "recording", seconds: 0, length: loop ? (loop.b - loop.a) / clock.rate : null });
    } catch (e) {
      // captureStream / MediaRecorder can refuse (unsupported options, tainted media)
      if (recRef.current === entry) recRef.current = null;
      void entry.rec?.stop();
      setRec(null);
      const message = `Couldn't record: ${e instanceof Error ? e.message : String(e)}`;
      if (entry.onDone) entry.onDone(null, null, message);
      else setRecNote(message);
    }
  }, [loopA, loopB, songAt, liveId, rate, playRate, mirror, offsetMs, seek]);

  const toggleRecording = useCallback(() => {
    if (recRef.current) void stopRecording();
    else void startRecording();
  }, [startRecording, stopRecording]);

  // instant replay: one buffer per live while the setting is on (replayBuffer.ts); ?debug=1 exposes it
  // as window.__replay for measuring
  useEffect(() => {
    if (!settings.replay || !index || !ReplayBuffer.supported()) return;
    const rb = new ReplayBuffer((reason) => setReplayOff(reason));
    replayRef.current = rb;
    setReplayOff(null);
    if (params.get("debug") === "1") (window as unknown as { __replay?: ReplayBuffer }).__replay = rb;
    return () => {
      rb.dispose();
      if (replayRef.current === rb) replayRef.current = null;
    };
  }, [settings.replay, index, params]);

  /** How the stage is being filmed, kept with a share in case old previews are ever re-rendered. */
  const currentView = () => {
    const stage = stageRef.current;
    return {
      camera: onAir ? "onAir" : camera, follow, fanCam, mirror, split,
      position: stage?.camera.position.toArray().map((v) => +v.toFixed(3)),
      target: stage?.controls.target.toArray().map((v) => +v.toFixed(3)),
      fov: stage?.camera.fov,
    };
  };

  /** "Share the last N s": the replay buffer's clip, no rendering (ShareButton). */
  const makeReplayLink = useCallback(
    async (seconds: number, onStage: (stage: string) => void): Promise<string> => {
      const rb = replayRef.current;
      if (!rb) throw new Error("Instant replay is off");
      onStage("Preparing…");
      const clip = await rb.clip(seconds);
      const label = songAt(clip.t0)?.label;
      const title = [index?.title ?? liveId, label, fmtSec(clip.t0)].filter(Boolean).join(" · ");
      return uploadShare(
        { live: liveId, t: clip.t0, seconds: clip.seconds, title, view: currentView(), addAudio: true, cast: currentCast(), hide: currentHide() },
        { blob: clip.blob, mime: "video/mp4", width: clip.width, height: clip.height },
        onStage,
      );
    },
    // currentView reads the latest camera state on each call
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [songAt, index, liveId, onAir, camera, follow, fanCam, mirror, split],
  );

  /** For the Share popover: what the replay buffer holds, or why there's none (its button explains). */
  const replayStatus = useCallback((): { seconds: number; unavailable?: string } => {
    if (!ReplayBuffer.supported()) return { seconds: 0, unavailable: "This browser can't encode video, so there's no instant replay here." };
    if (!settings.replay) return { seconds: 0, unavailable: "Instant replay is off (View → Advanced → Instant replay)." };
    if (replayOff) return { seconds: 0, unavailable: `Instant replay turned itself off: ${replayOff}.` };
    return { seconds: replayRef.current?.availableSeconds ?? 0 };
  }, [settings.replay, replayOff]);

  const playRateRef = useRef(playRate);
  playRateRef.current = playRate;
  /**
   * A share link with a video preview (ShareButton): record `seconds` from `from` at 1× from the view
   * on screen, then upload it with a thumbnail (shareClip.ts). Resolves to the preview link (live.html?…&clip=<id> on the signer).
   */
  const makePreviewLink = useCallback(
    async (from: number, seconds: number, onStage: (stage: string) => void): Promise<string> => {
      const stage = stageRef.current;
      if (!stage) throw new Error("The stage isn't ready");
      const b = Math.min(from + seconds, duration || from + seconds);
      if (b - from < 1) throw new Error("Too close to the end of the live");
      const canvas = stage.renderer.domElement;
      // how it was filmed, kept with the share in case old previews are ever re-rendered
      const view = {
        camera: onAir ? "onAir" : camera, follow, fanCam, mirror, split,
        position: stage.camera.position.toArray().map((v) => +v.toFixed(3)),
        target: stage.controls.target.toArray().map((v) => +v.toFixed(3)),
        fov: stage.camera.fov,
      };
      const label = songAt(from)?.label;
      const title = [index?.title ?? liveId, label, fmtSec(from)].filter(Boolean).join(" · ");
      const request = { live: liveId, t: from, seconds: b - from, title, view, cast: currentCast(), hide: currentHide() };

      // Rendered offline where WebCodecs can encode H.264 (a few seconds, no waiting on real time;
      // the signer adds the audio), else recorded in real time with its sound.
      if (await offlineRenderSupported()) {
        const clock = clockRef.current;
        if (!clock || recRef.current) throw new Error(recRef.current ? "A recording is already running" : "The stage isn't ready");
        clock.pause();
        resumeAtRef.current = null;
        const offset = offsetMs / 1000;
        const ready = (t: number) => {
          stage.needsUpdate(t); // starts the chunk loads for t
          return !!storeRef.current?.isReady(t) && stage.pendingStageModels(t).length === 0 && !stage.stageLoading && !modelsLoading(stage);
        };
        // a camera that eases needs a moment to settle before the clip starts (shareRender.ts preroll)
        const preroll = onAir || follow !== null || fanCam ? 1.5 : 0;
        onStage("Getting ready…");
        const readyFrom = performance.now();
        const deadline = readyFrom + 20_000;
        while (performance.now() < deadline && !(ready(Math.max(0, from + offset - preroll)) && ready(from + offset) && ready(b + offset - 0.05))) {
          await new Promise((r) => setTimeout(r, 100));
        }
        // the viewer holds the share time's frame while the clip renders underneath
        const frozen = freezeFrame(stage, from + offset);
        clipRenderRef.current = true;
        let lastPct = -1;
        let rendered: Awaited<ReturnType<typeof renderClip>>;
        try {
          rendered = await renderClip(stage, {
            from: from + offset,
            seconds: b - from,
            preroll,
            ready,
            // a few UI updates a second, not one per frame (each is a React render)
            onProgress: (done) => {
              const pct = Math.floor(done * 10) * 10;
              if (pct !== lastPct) onStage(`Making the preview… ${(lastPct = pct)}%`);
            },
          });
        } finally {
          clipRenderRef.current = false;
          seek(from); // back where the share started; the render loop redraws it
          await frozen.remove(); // the live view is back before the upload starts
        }
        console.info("[share] rendered offline", JSON.stringify({ waitedForLoadMs: Math.round(performance.now() - readyFrom - rendered.stats.totalMs), ...rendered.stats }));
        return uploadShare(
          { ...request, addAudio: true },
          { blob: rendered.blob, mime: "video/mp4", width: rendered.width, height: rendered.height },
          onStage,
        );
      }

      onStage(`Recording a ${Math.round(b - from)} s preview…`);
      const clip = await new Promise<PreviewClip>((resolve, reject) => {
        void startRecording({
          a: from, b, bitrate: PREVIEW_BITRATE,
          onDone: (blob, rec, error) => {
            if (clockRef.current) clockRef.current.rate = playRateRef.current;
            if (!blob || !rec) reject(new Error(error ?? "Nothing was recorded"));
            else resolve({ blob, mime: rec.mimeType, width: canvas.width, height: canvas.height });
          },
        });
      });
      return uploadShare(request, clip, onStage);
    },
    [startRecording, duration, onAir, camera, follow, fanCam, mirror, split, songAt, index, liveId, offsetMs, seek],
  );

  const playSegment = (s: Segment) => loopSong({ start: s.a, end: s.b });
  const renameSegment = (id: string, name: string) =>
    update({ segments: segments.map((s) => (s.id === id ? { ...s, name } : s)) });
  const deleteSegment = (id: string) => update({ segments: segments.filter((s) => s.id !== id) });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (browserOpenRef.current) return; // the Fes×LIVE browser has the keyboard
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "?") {
        e.preventDefault();
        // not over another modal (the costume picker): a click in this one would dismiss it
        if (!e.repeat && (shortcutsOpen || !document.querySelector('[aria-modal="true"]'))) setShortcutsOpen((v) => !v);
        return;
      }
      if (shortcutsOpen) return; // the dialog is in front (it closes on Escape)
      let handled = true;
      if (k === " ") togglePlay();
      else if (k === ",") step(-1);
      else if (k === ".") step(1);
      // ±5 s like a video player (and the skip buttons); Shift for 1 s
      else if (k === "arrowleft") seekBy(-skipFor(e.shiftKey), e.repeat);
      else if (k === "arrowright") seekBy(skipFor(e.shiftKey), e.repeat);
      else if (k === "[" || k === "]") {
        const i = RATES.findIndex((r) => r >= rate - 1e-6);
        const j = Math.min(Math.max((i < 0 ? RATES.length - 1 : i) + (k === "]" ? 1 : -1), 0), RATES.length - 1);
        update({ rate: RATES[j] });
      } else if (k === "a") setPoint("A");
      else if (k === "b") setPoint("B");
      else if (k === "l") setLoopOn((v) => !v);
      // C is captions where there are some (as on YouTube and in the story reader), else clear the loop
      else if (k === "c" && subs) toggleSubs();
      else if (k === "c") {
        setLoopA(null);
        setLoopB(null);
        setLoopOn(false);
      } else if (k === "s" && choreo) saveSegment();
      else if (k === "p") updateDetail({ plain: !plain });
      else if (k === "m" && choreo) update({ mirror: !mirror });
      else if (k === "d" && choreo) update({ split: !split });
      else if (k === "k" && choreo) update({ skeleton: !skeleton });
      else if (k === "n" && choreo) update({ minimap: !minimap });
      else if (/^[1-5]$/.test(k)) setCamera(CAMERAS[Number(k) - 1]);
      else if (k === "6" && hasOnAir) setOnAir(!onAir);
      else if (k === "7" && fixedViews.length) selectFixedView(fixedView === "arena" ? null : "arena");
      else if (k === "8" && fixedViews.length) selectFixedView(fixedView === "stand" ? null : "stand");
      else if (k === "f") setFollowMember(null);
      else if (k === "v" && follow !== null) startFanCam(fanCam ? null : follow);
      else if (k === "w" && choreo) update({ moves: !moves });
      else if (k === "t" && index?.stage && !audioOnly) update({ stage: !stageOn });
      else if (k === "i" && index?.covers?.length && !audioOnly) update({ covers: !settings.covers });
      else if (k === "r" && recSupported) toggleRecording();
      else if (k === "g" && !e.repeat) openDiag(!showDiagRef.current);
      else if (k === "z") {
        if (!e.repeat) startSlow();
      }
      else handled = false;
      if (handled) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const pct = (t: number) => `${duration ? (Math.max(0, t) / duration) * 100 : 0}%`;
  const scrubTo = (x: number) => {
    const el = scrubRef.current;
    if (!el || !duration) return;
    const r = el.getBoundingClientRect();
    seek(((x - r.left) / r.width) * duration);
  };
  const currentSong = songs.find((s) => time >= s.start && time < s.end);
  const currentCover = useMemo(() => {
    let name = "";
    for (const [at, n] of index?.covers ?? []) {
      if (at > time) break;
      name = n;
    }
    return name;
  }, [index, time]);
  const subCues = useMemo(() => (subs && subMode !== "off" ? activeCues(subs.cues, time, 2, subs.maxDur) : []), [subs, subMode, time]);

  if (error) {
    return (
      <div className="p-6 text-red-300">
        Couldn't load the live: {error}{" "}
        <a href="?" className="text-amber-300 underline hover:text-amber-200">Browse the Fes×LIVE archive</a>
      </div>
    );
  }

  // Speed, loop and the choreo toggles: in the transport row on wide screens, behind the gear on phones
  // (and speed and loop behind it on wide screens too for With×MEETS)
  // (inPanel: with their labels, which the row shows only on wide screens)
  // The shortcuts dialog's rows: the keyboard handler's keys, with the same conditions (no mirror on a talk
  // stream, no on-air key without a broadcast camera, …)
  const shortcutGroups = (): ShortcutGroup[] => [
    {
      title: "Playback",
      rows: [
        { what: "Play / pause", keys: [["Space"]] },
        { what: "Back / forward 5 s", keys: [["←"], ["→"]] },
        { what: "Back / forward 1 s", keys: [["Shift", "←"], ["Shift", "→"]] },
        { what: "Previous / next frame", keys: [[","], ["."]] },
        { what: "Slower / faster", keys: [["["], ["]"]] },
        { what: "Half speed while held", keys: [["Z"]] },
        { what: "Quarter speed while held", keys: [["Shift", "Z"]] },
      ],
    },
    {
      title: "Loop",
      rows: [
        { what: "Set loop start", keys: [["A"]] },
        { what: "Set loop end", keys: [["B"]] },
        { what: "Loop on / off", keys: [["L"]] },
        // C is the subtitles where the stream has them (the keyboard handler's order)
        ...(subs ? [] : [{ what: "Clear the loop", keys: [["C"]] }]),
        ...(choreo ? [{ what: "Save the loop to Practice loops", keys: [["S"]] }] : []),
      ],
    },
    {
      title: "Camera",
      rows: [
        { what: "Front, back, left, right, top", keys: [["1"], ["5"]], range: true },
        ...(hasOnAir ? [{ what: "Dynamic (the stream's own cameras)", keys: [["6"]] }] : []),
        ...(fixedViews.length ? [{ what: "Arena view", keys: [["7"]] }, { what: "Stand view", keys: [["8"]] }] : []),
        { what: "Stop following", keys: [["F"]] },
        { what: "Fan cam on the member you follow", keys: [["V"]] },
      ],
    },
    {
      title: "View",
      rows: [
        ...(subs ? [{ what: "Subtitles on / off", keys: [["C"]] }] : []),
        { what: "Plain colours (no costume detail)", keys: [["P"]] },
        ...(choreo
          ? [
              { what: "Mirror", keys: [["M"]] },
              { what: "Skeleton", keys: [["K"]] },
              { what: "Formation minimap", keys: [["N"]] },
              { what: "Split view: front and back", keys: [["D"]] },
              { what: "Spin & walk cues", keys: [["W"]] },
            ]
          : []),
        ...(index?.stage && !audioOnly ? [{ what: "3D stage", keys: [["T"]] }] : []),
        ...(index?.covers?.length && !audioOnly ? [{ what: "Title cards and slides", keys: [["I"]] }] : []),
      ],
    },
    {
      title: "General",
      rows: [
        ...(recSupported ? [{ what: "Record a clip", keys: [["R"]] }] : []),
        { what: "Performance & diagnostics", keys: [["G"]] },
        { what: "Keyboard shortcuts", keys: [["?"]] },
      ],
    },
  ];
  const mouseHints = (): MouseHint[] => [
    { view: "Camera presets", gestures: "Drag to orbit, right-drag to pan, wheel to zoom" },
    { view: fixedViews.length ? "Fan cam, Arena and Stand views" : "Fan cam", gestures: "Drag to turn, right-drag to slide, wheel to zoom" },
  ];

  const label = (text: string, inPanel: boolean) => <span className={inPanel ? "" : "hidden wide:inline"}>{text}</span>;
  const speedButtons = RATES.map((r) => (
    <button
      key={r}
      onClick={() => update({ rate: r })}
      className={`rounded px-1.5 py-0.5 touch:px-3 touch:py-2 text-xs ${Math.abs(rate - r) < 1e-6 ? "bg-amber-500 text-black" : "bg-slate-800 text-slate-300 hover:bg-slate-700"}`}
    >
      {r}×
    </button>
  ));
  const loopControls = (inPanel: boolean) => (
    <>
      <button onClick={() => setPoint("A")} className="rounded bg-slate-800 px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 hover:bg-slate-700" aria-label={`Set loop start A (${fmt(loopA)})`}>
        A<span className={inPanel ? "" : "hidden wide:inline"}> {fmt(loopA)}</span>
      </button>
      <button onClick={() => setPoint("B")} className="rounded bg-slate-800 px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 hover:bg-slate-700" aria-label={`Set loop end B (${fmt(loopB)})`}>
        B<span className={inPanel ? "" : "hidden wide:inline"}> {fmt(loopB)}</span>
      </button>
      <button
        onClick={() => setLoopOn((v) => !v)}
        disabled={loopA === null || loopB === null}
        aria-label="Loop"
        className={`flex items-center gap-1 rounded px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 disabled:opacity-40 ${loopOn ? "bg-emerald-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
      >
        <Repeat size={12} />{label("Loop", inPanel)}
      </button>
      {choreo && (
        <button
          onClick={saveSegment}
          disabled={loopA === null || loopB === null}
          className="flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 hover:bg-slate-700 disabled:opacity-40"
          title="Save this loop to Practice loops (S)"
          aria-label="Save loop"
        >
          <BookmarkPlus size={12} />{label("Save", inPanel)}
        </button>
      )}
      {(loopA !== null || loopB !== null) && (
        <button
          onClick={() => {
            setLoopA(null);
            setLoopB(null);
            setLoopOn(false);
          }}
          className="flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 hover:bg-slate-700"
          title={subs ? "Clear A, B and the loop" : "Clear A, B and the loop (C)"}
          aria-label="Clear loop"
        >
          <X size={12} />{label("Clear", inPanel)}
        </button>
      )}
    </>
  );
  const toolButtons = (inPanel: boolean) => (
    <>
      {/* phones set the volume with their buttons; mute lives in the gear panel there (the row has a volume slider on wide screens) */}
      {inPanel && (
        <button
          onClick={() => update({ muted: !muted })}
          className={`flex items-center gap-1 rounded px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 text-xs ${muted ? "bg-slate-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
        >
          {muted || volume === 0 ? <VolumeX size={12} /> : <Volume2 size={12} />}{muted ? "Unmute" : "Mute"}
        </button>
      )}
      {choreo && (
        <button
          onClick={() => update({ mirror: !mirror })}
          aria-label="Mirror"
          className={`flex items-center gap-1 rounded px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 text-xs ${mirror ? "bg-sky-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
        >
          <FlipHorizontal2 size={12} />{label("Mirror", inPanel)}
        </button>
      )}
      {choreo && (
        <button
          onClick={() => update({ skeleton: !skeleton })}
          aria-label="Skeleton"
          className={`flex items-center gap-1 rounded px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 text-xs ${skeleton ? "bg-violet-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
        >
          <Bone size={12} />{label("Skeleton", inPanel)}
        </button>
      )}
      <button
        onClick={() => {
          if (inPanel) setGearOpen(false); // the recording should show the stage, not the panel
          toggleRecording();
        }}
        aria-label={rec ? "Stop recording" : "Record"}
        disabled={!recSupported || rec?.phase === "saving"}
        className={`flex items-center gap-1 rounded px-1.5 py-0.5 touch:min-h-9 touch:px-3 touch:py-2 text-xs disabled:opacity-40 ${rec ? "bg-rose-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
        title={
          !recSupported
            ? "This browser can't record the canvas"
            : "Save what's on screen as a video: one pass of the A/B loop if set, else until you stop (R). Keep this tab in front while it records."
        }
      >
        {rec ? <Square size={11} fill="currentColor" /> : <Circle size={11} className="text-rose-400" fill="currentColor" />}
        {label(rec ? "Stop" : loopA !== null && loopB !== null && loopB > loopA ? "Record loop" : "Record", inPanel)}
      </button>
    </>
  );

  return (
    // Wide screens: header, stage beside the settings, transport along the bottom (a grid). Phones,
    // either way up: the stage full width at the top with the transport under it, then the settings,
    // and the page scrolls; in portrait the stage and transport stay pinned while it does.
    <div
      ref={rootRef}
      // with viewport-fit=cover the page reaches under an iPhone's notch in landscape: the page is padded
      // by the safe area, full screen keeps the picture edge to edge and pads its overlays instead
      className={fs ? `fixed inset-0 z-50 bg-black ${chromeHidden ? "cursor-none" : ""}` : "min-h-dvh pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] wide:grid wide:h-dvh wide:grid-cols-[minmax(0,1fr)_18rem] wide:grid-rows-[auto_minmax(0,1fr)_auto] wide:[grid-template-areas:'header_header'_'stage_panel'_'transport_transport']"}
    >
      <header className={`${fs ? "hidden" : "flex"} min-w-0 items-center gap-3 border-b border-slate-800 px-3 py-2 text-sm wide:px-4 wide:[grid-area:header]`}>
        <span className="hidden shrink-0 font-semibold text-amber-300 wide:inline">Fes×LIVE Choreo Viewer</span>
        <button
          onClick={() => {
            // the browser covers the stage: stop the live (and any recording) while choosing
            if (recRef.current) void stopRecordingRef.current();
            clockRef.current?.pause();
            resumeAtRef.current = null;
            setPlaying(false);
            setBrowserOpen(true);
          }}
          className="flex shrink-0 items-center gap-1 rounded bg-slate-800 px-2 py-0.5 text-xs text-slate-200 hover:bg-slate-700 touch:px-3 touch:py-2"
          title="Choose another live (the game's archive list)"
        >
          <LayoutGrid size={12} /> Archive
        </button>
        <span className="truncate text-slate-400">{index?.title ?? "Loading…"}</span>
        {currentSong && (
          <span className="hidden rounded bg-amber-500/15 px-2 py-0.5 text-amber-200 wide:inline">
            {byChapter ? "" : "♪ "}{currentSong.label}
            {currentSong.sub && <span className="ml-1.5 font-jp text-amber-200/70">{currentSong.sub}</span>}
          </span>
        )}
        <div className="ml-auto">
          <ShareButton
            liveId={liveId}
            title={index?.title}
            getTime={() => clockRef.current?.time ?? time}
            makePreviewLink={recordingSupported() && shareSupported() ? makePreviewLink : undefined}
            replayStatus={replayStatus}
            makeReplayLink={shareSupported() ? makeReplayLink : undefined}
          />
        </div>
        <span className="hidden shrink-0 text-xs text-slate-500 wide:inline">
          models {models.loaded}/{models.total}
          {models.missing > 0 && ` (${models.missing} shown as skeletons)`}
        </span>
      </header>

      <div
        // a finger on the stage shows or hides the controls when it lifts as a tap (tapRef), not here
        onPointerDown={overlay ? (e) => (e.pointerType !== "touch" || (e.target !== stageRef.current?.renderer.domElement && e.target !== stageBoxRef.current)) && pokeChrome() : undefined}
        onPointerMove={overlay ? (e) => e.pointerType === "mouse" && pokeChrome() : undefined}
        // phones: the controls are drawn over the stage, positioned in this box (landscape phones don't pin it)
        className={fs ? "absolute inset-0" : `sticky top-0 z-20 bg-[#0b0e14] ${phone ? "short:relative" : "short:static wide:contents"}`}
      >
        <div
          ref={stageBoxRef}
          // a finger on the black bars round a letterboxed picture shows or hides the controls like one on it
          onClick={(e) => {
            if (!overlay || e.target !== e.currentTarget) return;
            if (gearOpen || camMenuOpen) return;
            (chromeHidden ? pokeChrome : hideChrome)();
          }}
          className={
            fs
              ? "absolute inset-0 bg-black [container-type:size]"
              // a landscape phone keeps the header above the stage in view (its controls are drawn over the stage;
              // elsewhere the transport under it too)
              : portrait
                ? `relative h-[60dvh] w-full bg-black [container-type:size] ${phone ? "short:h-[calc(100dvh-3.5rem)]" : "short:h-[calc(100dvh-9.5rem)]"} wide:h-auto wide:min-w-0 wide:[grid-area:stage]`
                : `relative aspect-video max-h-[75dvh] w-full bg-black ${phone ? "short:max-h-[calc(100dvh-3.5rem)]" : "short:max-h-[calc(100dvh-9.5rem)]"} wide:aspect-auto wide:max-h-none wide:min-w-0 wide:[grid-area:stage]`
          }
        >
          {/* the picture: the whole stage, or for an upright stream the largest 9:16 frame that fits, centred; full
              screen on an upright screen keeps a sideways stream's 16:9 between black bars, as a video app does */}
          <div
            ref={pictureRef}
            className={
              portrait
                ? "absolute left-1/2 top-1/2 h-[min(100cqh,calc(100cqw*16/9))] w-[min(100cqw,calc(100cqh*9/16))] -translate-x-1/2 -translate-y-1/2"
                : fs && stageBox.h > stageBox.w
                  ? "absolute inset-x-0 top-1/2 h-[calc(100cqw*9/16)] -translate-y-1/2"
                  : "absolute inset-0"
            }
          >
            <div ref={containerRef} className="absolute inset-0" />
            {audioOnly && <div className="pointer-events-none absolute inset-0 bg-black" />}
            {showCovers && currentCover && (
              // the stream showed this still instead of the 3D view (CoverImageReceiver; recovered from the
              // archive video by withmeets_tv_images.py --covers)
              <img
                src={`${ASSET_BASE}/cover/${currentCover.replace(/\.[^.]+$/, "")}.webp`}
                alt=""
                className="pointer-events-none absolute inset-0 h-full w-full bg-black object-contain"
                onError={(e) => ((e.currentTarget as HTMLImageElement).style.display = "none")}
                onLoad={(e) => ((e.currentTarget as HTMLImageElement).style.display = "")}
              />
            )}
            {subs && <LiveSubtitles cues={subCues} mode={subMode} lift={subLift} style={subStyle} />}
          </div>
          {/* phones: a spinner in the play button's place instead (the controls in the middle) */}
          {(!index || buffering || audioWait) && !phone && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="flex items-center gap-2.5 rounded-full border border-slate-700/80 bg-slate-950/85 px-4 py-2 text-xs text-slate-200 shadow-lg backdrop-blur-sm">
                <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-amber-400 border-t-transparent" />
                <span>{!index ? "Loading live…" : buffering ? "Loading motion…" : "Loading audio…"}</span>
              </div>
            </div>
          )}
          {/* phones: with the status pills, clear of the controls in the middle */}
          {index && !buffering && !phone && (loadingStageModels.length > 0 || loadingVenue) && (
            <div className={`pointer-events-none absolute ${narrowStage ? (fs ? `${SAFE_LEFT} top-[calc(max(0.75rem,env(safe-area-inset-top))+5.25rem)]` : "bottom-12 left-3") : "left-1/2 top-3 -translate-x-1/2"}`}>
              <div className="flex items-center gap-2 rounded-full border border-slate-700/80 bg-slate-950/85 px-3 py-1 text-xs text-slate-200 shadow-lg backdrop-blur-sm">
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-amber-400 border-t-transparent" />
                <span>
                  {[loadingVenue && "Loading stage", loadingStageModels.length > 0 && `Loading 3D models · ${loadingStageModels.join(", ")}`]
                    .filter(Boolean)
                    .join(" · ")}
                  …
                </span>
              </div>
            </div>
          )}
          {split && (
            <>
              <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-slate-700/80" />
              <span className={`pointer-events-none absolute left-3 rounded bg-black/70 px-1.5 py-0.5 text-xs text-slate-200 ${phone ? "bottom-[5.5rem]" : "bottom-3"}`}>
                Front{mirror && <span className="text-sky-300"> (mirrored)</span>}
              </span>
              <span className={`pointer-events-none absolute left-[calc(50%+0.75rem)] rounded bg-black/70 px-1.5 py-0.5 text-xs text-slate-200 ${phone ? "bottom-[5.5rem]" : "bottom-3"}`}>
                Back
              </span>
            </>
          )}
          {/* full screen: clear of the safe area, and on a narrow stage below the camera bar (the bottom-left corner
              the page uses is under the transport there, and on phones under the controls drawn over the stage) */}
          <div className={`pointer-events-none absolute flex flex-wrap gap-1.5 text-xs ${fs ? (narrowStage ? `${SAFE_LEFT} ${SAFE_BELOW_BAR} max-w-[70%]` : SAFE_TOP_LEFT) : narrowStage ? (phone ? "left-3 top-12 max-w-[55%]" : "bottom-3 left-3 max-w-[55%]") : "left-3 top-3"}`}>
            {/* keyboard shortcuts (?), ahead of the status pills; in full screen it hides with the other controls */}
            <button
              onClick={openShortcuts}
              className={`rounded bg-black/60 px-1.5 py-0.5 text-slate-200 transition-opacity duration-300 hover:bg-black/80 touch:hidden ${chromeHidden ? "opacity-0" : "pointer-events-auto"}`}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
            >
              <Keyboard size={14} />
            </button>
            {playRate !== 1 && (
              <span className="rounded bg-black/70 px-1.5 py-0.5 text-amber-300">
                {playRate}×{slowHeld && " (holding Z)"}
              </span>
            )}
            {mirror && <span className="rounded bg-black/70 px-1.5 py-0.5 text-sky-300">Mirrored</span>}
            {loopOn && <span className="rounded bg-black/70 px-1.5 py-0.5 text-emerald-300">Loop</span>}
            {gapLeft !== null && <span className="rounded bg-black/70 px-1.5 py-0.5 text-emerald-300">Again in {gapLeft}…</span>}
            {follow !== null && (
              <span className="rounded bg-black/70 px-1.5 py-0.5" style={{ color: MEMBER_COLORS[follow] }}>
                {fanCam ? "Fan cam" : "Following"} {index?.members.find((m) => m.characterId === follow)?.name}
              </span>
            )}
            {rec && (
              <span className="flex items-center gap-1 rounded bg-rose-600/90 px-1.5 py-0.5 font-medium text-white">
                <Circle size={8} fill="currentColor" />
                {rec.phase === "starting" ? "Getting ready…" : rec.phase === "saving" ? "Saving…" : `REC ${fmt(rec.seconds)}`}
                {rec.phase === "recording" && rec.length !== null && <span className="text-rose-100/80"> / {fmt(rec.length)}</span>}
              </span>
            )}
            {buffering && !phone && <span className="rounded bg-black/70 px-1.5 py-0.5 text-slate-300">Loading motion…</span>}
            {phone && !buffering && (loadingVenue || loadingStageModels.length > 0) && (
              <span className="rounded bg-black/70 px-1.5 py-0.5 text-slate-300">{loadingVenue ? "Loading stage…" : "Loading 3D models…"}</span>
            )}
            {silent && playing && (
              <span className="rounded bg-black/70 px-1.5 py-0.5 text-rose-300" title={silent}>
                No audio (playing silently)
              </span>
            )}
          </div>
          {seekFlash && (
            <div
              className={`pointer-events-none absolute top-1/2 z-10 -translate-y-1/2 ${seekFlash.amount < 0 ? "left-[4%]" : "right-[4%]"}`}
            >
              <div
                key={seekFlash.n} // pops in again on every tap
                className={`flex animate-seek-pop items-center gap-0.5 rounded-full bg-black/40 px-2 py-0.5 text-sm font-semibold text-white drop-shadow-[0_1px_3px_rgba(0,0,0,0.9)] transition-opacity duration-200 ${seekFlash.fading ? "opacity-0" : ""}`}
              >
                {seekFlash.amount < 0 && <ChevronLeft size={16} strokeWidth={2.5} />}
                {seekFlash.amount < 0 ? `−${Math.round(-seekFlash.amount)}` : `+${Math.round(seekFlash.amount)}`}
                {seekFlash.amount > 0 && <ChevronRight size={16} strokeWidth={2.5} />}
              </div>
            </div>
          )}
          {cueMember !== null && (
            <MoveCue
              events={cueEvents}
              cid={cueMember}
              name={index?.members.find((m) => m.characterId === cueMember)?.name ?? ""}
              time={time + offsetMs / 1000}
              lead={leadFor(rate)}
              mirror={mirror}
              split={split}
              stage={stageRef.current}
            />
          )}
          {/* right-aligned, and kept on screen: bounded on both sides, it wraps rather than spilling off the
              left edge (it did on phones under ~380 px wide, taking the Front button with it) */}
          {/* the row spans the stage so it can wrap, but only its buttons take taps: the rest of it is still stage */}
          <div className={`pointer-events-none absolute flex flex-wrap justify-end gap-1 text-xs transition-opacity duration-300 ${fs ? SAFE_TOP_RIGHT : "left-3 right-3 top-3"} ${chromeHidden ? "opacity-0" : "[&>*]:pointer-events-auto"}`}>
            {CAMERAS.map((c, i) => (
              <button
                key={c}
                onClick={() => setCamera(c)}
                className={`rounded px-2 py-0.5 capitalize touch:py-2 ${narrow ? "" : "touch:px-3"} ${camera === c && !cameraMoved && !onAir && !fixedView && !fanCam ? "bg-amber-500 text-black" : "bg-black/60 text-slate-200 hover:bg-black/80"}`}
                title={`Camera: ${c} (${i + 1})`}
              >
                {c}
              </button>
            ))}
            {/* the stream's own camera is the View menu's Dynamic, as in the game (and the 6 key) */}
            {/* phones have it at the play bar's right end, as YouTube does (here while the camera dial hides that) */}
            {(!phone || camMenuOpen) && (
              <button
                onClick={toggleFullscreen}
                className={`rounded bg-black/60 px-2 text-slate-200 hover:bg-black/80 ${narrow ? "" : "touch:px-3"}`}
                title={fs ? "Exit full screen" : "Full screen"}
                aria-label={fs ? "Exit full screen" : "Full screen"}
              >
                {fs ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            )}
          </div>
          {phone && !camMenuOpen && (
            // phones: back, play / pause and forward in the middle of the picture, as in the YouTube app; while
            // motion loads, a spinner in the play button's place, which stays when the controls fade (playback
            // goes on while motion loads, and it's the only sign of it on a phone)
            <div className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-8 ${chromeHidden ? "[&>button]:opacity-0" : "[&>*]:pointer-events-auto"} [&>button]:transition-opacity [&>button]:duration-300`}>
              <SkipButton large seconds={-skipStep} onClick={(e) => seekBy(-skipFor(e.shiftKey || shiftHeld))} />
              {!index || buffering || audioWait ? (
                <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/35" role="status" aria-label={!index ? "Loading live" : buffering ? "Loading motion" : "Loading audio"}>
                  <span className="h-7 w-7 animate-spin rounded-full border-[3px] border-amber-400 border-t-transparent" />
                </span>
              ) : (
                <button
                  onClick={togglePlay}
                  className="flex h-14 w-14 items-center justify-center rounded-full bg-black/35 text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]"
                  aria-label={playing ? "Pause" : "Play"}
                >
                  {playing ? <Pause size={30} fill="currentColor" /> : <Play size={30} fill="currentColor" className="translate-x-0.5" />}
                </button>
              )}
              <SkipButton large seconds={skipStep} onClick={(e) => seekBy(skipFor(e.shiftKey || shiftHeld))} />
            </div>
          )}
          {index && !camMenuOpen && !phone && (
            // the game's View button (CameraSelectMenuButton, in its footer's right group; phones have it in the
            // controls along the bottom)
            <div
              className={`absolute z-20 transition-opacity duration-300 ${fs ? "bottom-[calc(max(1rem,env(safe-area-inset-bottom))+6.5rem)] right-[max(0.75rem,env(safe-area-inset-right))]" : "bottom-2 right-2"} ${chromeHidden ? "pointer-events-none opacity-0" : ""}`}
            >
              <ViewButton uiBase={`${ASSET_BASE}/ui`} onClick={() => setCamMenuOpen(true)} active={onAir || fixedView !== null || fanCam} />
            </div>
          )}
          {index && camMenuOpen && stageBox.w > 0 && (
            <div ref={camMenuRef}>
              <CameraDial
                width={stageBox.w}
                height={stageBox.h}
                uiBase={`${ASSET_BASE}/ui`}
                iconUrl={(cid) => assetUrl(`${ASSET_BASE}/ui/face/icon_face_${cid}_01.webp`)}
                iconSrcSet={(cid) =>
                  [64, 96, 128, 192].map((w) => `${assetUrl(`${ASSET_BASE}/ui/face/icon_face_${cid}_01_${w}.webp`)} ${w}w`).join(", ") +
                  `, ${assetUrl(`${ASSET_BASE}/ui/face/icon_face_${cid}_01.webp`)} 256w`
                }
                allowed={{ dynamic: hasOnAir, arena: fixedViews.includes("arena"), stand: fixedViews.includes("stand"), focus: index.members.length > 0 }}
                current={onAir ? "dynamic" : fixedView ?? (fanCam ? "focus" : null)}
                members={index.members}
                onStage={onStage}
                focused={fanCam ? follow : null}
                onSelect={(v) => {
                  if (v === "dynamic") setOnAir(true);
                  else selectFixedView(v);
                  setCamMenuOpen(false);
                }}
                onFocus={(cid) => {
                  startFanCam(cid);
                  setCamMenuOpen(false);
                }}
                onClose={() => setCamMenuOpen(false)}
              />
            </div>
          )}
          {showDiag && (
            // keyed so it re-reads the stored reports when CrashGuard finds one (after the panel opened)
            <DiagnosticsPanel
              key={crashNote?.report.at ?? 0}
              diag={diag}
              perf={perf}
              autoStep={autoStepRef.current}
              history={history}
              report={() => reportRef.current()}
              onClose={() => setShowDiag(false)}
            />
          )}
          {(autoNote || crashNote || audioWait === "slow" || (homeTip && fs === "fake")) && (
            <div className={`absolute left-1/2 z-10 flex w-max max-w-[90%] -translate-x-1/2 flex-col items-center gap-2 text-xs ${fs ? "top-[calc(env(safe-area-inset-top)+3.5rem)]" : "top-14"}`}>
              {crashNote && (
                <div className="flex items-center gap-2 rounded-lg bg-slate-900/95 py-1 pl-3 pr-1 text-slate-200 shadow-lg ring-1 ring-slate-700">
                  <span>
                    The viewer closed unexpectedly last time (probably out of memory)
                    {crashNote.lightened ? ", so quality is now Light" : ""}.
                  </span>
                  <button
                    onClick={() => setShowDiag(true)}
                    className="rounded px-2 py-1 font-medium text-amber-300 hover:bg-slate-800 touch:py-2"
                  >
                    Details
                  </button>
                  <button onClick={() => setCrashNote(null)} className="p-1.5 text-slate-500 hover:text-slate-200" aria-label="Dismiss">
                    <X size={13} />
                  </button>
                </div>
              )}
              {audioWait === "slow" && (
                // the picture waits for the sound, as a video player does; going on without it is the viewer's choice
                <div className="flex items-center gap-2 rounded-lg bg-slate-900/95 py-1 pl-3 pr-1 text-slate-200 shadow-lg ring-1 ring-slate-700">
                  <span>The audio is taking a while to load</span>
                  <button
                    onClick={() => clockRef.current?.playSilently()}
                    className="rounded px-2 py-1 font-medium text-amber-300 hover:bg-slate-800 touch:py-2"
                  >
                    Play without sound
                  </button>
                </div>
              )}
              {autoNote && (
                <div className="flex items-center gap-2 rounded-lg bg-slate-900/95 py-1 pl-3 pr-1 text-slate-200 shadow-lg ring-1 ring-slate-700">
                  <span>Switched to {QUALITY[autoNote.to].label} quality for smoother playback</span>
                  <button
                    onClick={() => openDiag(true)}
                    className="rounded px-2 py-1 font-medium text-slate-300 hover:bg-slate-800 touch:py-2"
                    title="What made playback slow (the diagnostics panel)"
                  >
                    Why?
                  </button>
                  <button
                    onClick={() => {
                      updateDetail(QUALITY[autoNote.from].detail);
                      setAutoNote(null);
                    }}
                    className="rounded px-2 py-1 font-medium text-amber-300 hover:bg-slate-800 touch:py-2"
                  >
                    Undo
                  </button>
                  <button onClick={() => setAutoNote(null)} className="p-1.5 text-slate-500 hover:text-slate-200" aria-label="Dismiss">
                    <X size={13} />
                  </button>
                </div>
              )}
              {homeTip && fs === "fake" && (
                <div className="flex items-center gap-2 rounded-lg bg-slate-900/95 py-1 pl-3 pr-1 text-slate-200 shadow-lg ring-1 ring-slate-700">
                  <span>For true full screen, add this page to your Home Screen (Share → Add to Home Screen).</span>
                  <button
                    onClick={() => {
                      setHomeTip(false);
                      localStorage.setItem(HOME_TIP_STORAGE_KEY, "1");
                    }}
                    className="p-1.5 text-slate-500 hover:text-slate-200"
                    aria-label="Dismiss"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
            </div>
          )}
          {minimap && (
            <div
              className={`pointer-events-none absolute right-2 scale-50 wide:right-3 wide:scale-100 ${
                overlay ? "top-16 origin-top-right" : "bottom-2 origin-bottom-right wide:bottom-3"
              }`}
            >
              <Minimap stageRef={stageRef} iconBase={`${ASSET_BASE}/icons`} mirror={mirror} onPick={(cid) => setFollowMember(follow === cid ? null : cid)} />
            </div>
          )}
        </div>

        <footer
          className={
            overlay
              // the camera dial rises from the screen's bottom over where the transport is: hidden meanwhile,
              // as the game's modal layer covers its footer
              ? `absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t to-transparent transition-opacity duration-300 ${
                  // phones: the time and buttons, then the scrub bar along the picture's bottom edge (YouTube's order)
                  phone ? "flex flex-col from-black/80 via-black/45 pt-5" : "from-black/90 via-black/60 pt-10"
                } ${fs ? SAFE_BOTTOM : "px-3"} ${chromeHidden || camMenuOpen ? "pointer-events-none opacity-0" : ""}`
              : "border-t border-slate-800 px-3 py-2 wide:px-4 wide:[grid-area:transport]"
          }
        >
          <div
            ref={scrubRef}
            className={`relative cursor-pointer touch-none ${phone ? "order-last h-7" : "h-7 touch:h-10"}`}
            onPointerDown={(e) => {
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              scrubTo(e.clientX);
            }}
            onPointerMove={(e) => {
              if (e.buttons & 1) scrubTo(e.clientX);
            }}
          >
            <div className={`absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded ${phone ? "bg-white/30" : "bg-slate-800"}`} />
            {songs.map((s) => (
              <div
                key={s.start}
                title={s.label}
                className="absolute top-1/2 h-2 -translate-y-1/2 rounded bg-amber-500/35"
                style={{ left: pct(s.start), width: `calc(${pct(s.end)} - ${pct(s.start)})` }}
              />
            ))}
            {index?.gaps?.map(([a, b]) => (
              <div
                key={a}
                title={`No motion recording ${fmt(a)}–${fmt(b)} (missing from the archive)`}
                className="absolute top-1/2 h-4 -translate-y-1/2 rounded-sm bg-red-500/60 ring-1 ring-red-400"
                style={{ left: pct(a), width: `calc(${pct(b)} - ${pct(a)})` }}
              />
            ))}
            {loopA !== null && loopB !== null && (
              <div
                className={`absolute top-1/2 h-3 -translate-y-1/2 rounded ${loopOn ? "bg-emerald-500/50" : "bg-emerald-500/20"}`}
                style={{ left: pct(loopA), width: `calc(${pct(loopB)} - ${pct(loopA)})` }}
              />
            )}
            {moves && movesFile && index && (
              <MoveTicks
                moves={movesFile}
                members={cueMember !== null ? [cueMember] : index.members.map((m) => m.characterId).filter((c) => onStage.has(c) && !hidden.includes(c))}
                names={Object.fromEntries(index.members.map((m) => [m.characterId, m.name]))}
                duration={duration}
              />
            )}
            <div className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow touch:h-5 touch:w-5" style={{ left: pct(time) }} />
          </div>
          {/* phones: one row like YouTube's mobile player (time … gear, subtitles, View, full screen; play and the
              skips are in the middle of the picture, the frame steps behind the gear); elsewhere the row wraps */}
          <div ref={playRowRef} className={`relative flex items-center gap-x-1 gap-y-1 text-sm wide:gap-x-3 wide:gap-y-2 ${phone ? "flex-nowrap" : "mt-1 flex-wrap"}`}>
            {!phone && (
              <>
                {/* ±5 s like a video app (the arrow keys); holding Shift makes them 1 s, and the number says so */}
                <SkipButton seconds={-skipStep} onClick={(e) => seekBy(-skipFor(e.shiftKey || shiftHeld))} />
                <button onClick={() => step(-1)} className="text-slate-300 hover:text-white touch:p-2.5" aria-label="Previous frame">
                  <StepBack size={18} />
                </button>
                <button onClick={togglePlay} className="text-white touch:p-2.5" aria-label={playing ? "Pause" : "Play"}>
                  {playing ? <Pause size={22} /> : <Play size={22} />}
                </button>
                <button onClick={() => step(1)} className="text-slate-300 hover:text-white touch:p-2.5" aria-label="Next frame">
                  <StepForward size={18} />
                </button>
                <SkipButton seconds={skipStep} onClick={(e) => seekBy(skipFor(e.shiftKey || shiftHeld))} />
              </>
            )}
            {phone ? (
              // YouTube's Android player: "1:00:46 / 1:58:35" in whole seconds, in a dark pill on the page and as plain
              // text about 20 px in at full screen (the frame-exact time with tenths is the wide transport's, for
              // stepping through a move)
              <span
                className={`shrink-0 text-[13px] font-medium tabular-nums text-white ${
                  fs ? "pl-2 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]" : "rounded-full bg-black/50 px-2.5 py-1"
                }`}
              >
                {fmtClock(time, duration)}
                <span className="text-white/80"> / {fmtClock(duration, duration)}</span>
              </span>
            ) : (
              <span className="shrink-0 font-mono text-xs text-slate-400">
                {fmt(time)}
                <span className="hidden wide:inline"> / {fmt(duration).replace(/\.\d$/, "")}</span>
              </span>
            )}
            {/* phones: speed, loop, mute and the tools behind a gear, so the row is just playback; its panel
                opens down over the settings on the page and up in full screen. With×MEETS (talk, not dance
                practice) keep speed and loop behind it on wide screens too, at the row's right end after the
                volume, with the panel opening up; the tools and the volume stay in the row there. */}
            <div ref={gearRef} className={`ml-auto ${choreo ? "wide:hidden" : "wide:order-last wide:ml-0"}`}>
              <button
                onClick={() => setGearOpen((v) => !v)}
                aria-label="Speed, loop and tools"
                title={choreo ? undefined : "Speed and loop"}
                aria-expanded={gearOpen}
                className={`flex items-center gap-1 rounded wide:p-1.5 ${phone ? "p-2" : "p-2.5"} ${gearOpen ? "bg-slate-700 text-white" : `${phone ? "text-white" : "text-slate-300"} wide:hover:text-white`}`}
              >
                {/* what the panel has on, so it isn't hidden state: the speed when it isn't 1×, a loop */}
                {/* (phones: the stage's top-left pills show both, and the one-row bar has no room for them) */}
                {!phone && Math.abs(rate - 1) > 1e-6 && <span className="font-mono text-xs text-amber-300">{rate}×</span>}
                {!phone && loopOn && <Repeat size={12} className="text-emerald-400" />}
                {muted && <VolumeX size={12} className="text-slate-400 wide:hidden" />}
                <Settings size={18} />
              </button>
              {gearOpen && (
                <div
                  role="dialog"
                  aria-label="Speed, loop and tools"
                  className={`absolute right-0 z-30 w-[min(20rem,calc(100vw-1.5rem))] space-y-3 ${fs ? "bottom-full mb-2" : phone ? "top-full mt-2 short:top-auto short:bottom-full short:mt-0 short:mb-2" : "top-full mt-2 wide:top-auto wide:bottom-full wide:mt-0 wide:mb-2"} ${phone ? "max-h-[calc(100dvh-4rem)] overflow-y-auto" : ""} rounded-lg bg-slate-900/95 p-3 text-xs text-slate-300 shadow-2xl ring-1 ring-slate-700`}
                >
                  <div>
                    <div className="mb-1.5 font-medium text-slate-400">Speed</div>
                    <SpeedSlider rate={rate} onChange={(r) => update({ rate: r })} />
                  </div>
                  <div>
                    <div className="mb-1.5 font-medium text-slate-400">Loop</div>
                    <div className="flex flex-wrap items-center gap-1">{loopControls(true)}</div>
                  </div>
                  {phone && (
                    // the play bar keeps to one row on phones: the frame steps are here
                    <div>
                      <div className="mb-1.5 font-medium text-slate-400">Frame</div>
                      <div className="flex items-center gap-1">
                        <button onClick={() => step(-1)} className="flex min-h-9 items-center gap-1 rounded bg-slate-800 px-3 py-2 hover:bg-slate-700" aria-label="Previous frame">
                          <StepBack size={13} />
                          Previous
                        </button>
                        <button onClick={() => step(1)} className="flex min-h-9 items-center gap-1 rounded bg-slate-800 px-3 py-2 hover:bg-slate-700" aria-label="Next frame">
                          Next
                          <StepForward size={13} />
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1 wide:hidden">{toolButtons(true)}</div>
                </div>
              )}
            </div>
            {choreo && <div className="hidden items-center gap-1 wide:flex">{speedButtons}</div>}
            {choreo && <div className="hidden items-center gap-1 text-xs wide:flex">{loopControls(false)}</div>}
            <div className="hidden items-center gap-x-2 wide:flex wide:gap-x-3">{toolButtons(false)}</div>
            {recNote && !phone && (
              <span className="flex items-center gap-1 text-xs text-slate-400">
                {recNote}
                <button onClick={() => setRecNote(null)} className="text-slate-600 hover:text-slate-300" aria-label="Dismiss">
                  <X size={12} />
                </button>
              </span>
            )}
            {/* the right end, as on YouTube: subtitles, then the volume (phones: right after the gear, with the
                full-screen toggle) */}
            <div className={`flex items-center ${phone ? "gap-0" : "ml-auto gap-2"}`}>
              <button
                onClick={openShortcuts}
                className="text-slate-400 hover:text-white touch:hidden"
                aria-label="Keyboard shortcuts"
                title="Keyboard shortcuts (?)"
              >
                <Keyboard size={17} />
              </button>
              {subs && (
                // where YouTube has it: the play bar's right end, next to the volume
                <button
                  onClick={toggleSubs}
                  className={`${phone ? "p-2" : "touch:p-2.5"} ${subMode !== "off" ? "text-white" : `${phone ? "text-slate-300" : "text-slate-400"} hover:text-white`}`}
                  title="Subtitles, auto-translated (C). Language and style in View settings"
                  aria-label={subMode !== "off" ? "Hide subtitles" : "Show subtitles"}
                  aria-pressed={subMode !== "off"}
                >
                  <CcIcon on={subMode !== "off"} />
                </button>
              )}
              {/* phones: the hardware buttons set the volume, and the mute button is in the play row */}
              <div className="hidden items-center gap-1.5 wide:flex">
                <button onClick={() => update({ muted: !muted })} className="text-slate-300 hover:text-white touch:p-2.5" aria-label={muted ? "Unmute" : "Mute"}>
                  {muted || volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => update({ volume: Number(e.target.value), muted: false })}
                  className="w-20 accent-amber-500"
                  aria-label="Volume"
                />
              </div>
              {phone && index && (
                // the game's View button, in its footer's right group
                <div className="px-1">
                  <ViewButton uiBase={`${ASSET_BASE}/ui`} onClick={() => setCamMenuOpen(true)} active={onAir || fixedView !== null || fanCam} compact />
                </div>
              )}
              {phone && (
                // YouTube's Android player: in a round bubble on the page, bare at full screen
                <button
                  onClick={toggleFullscreen}
                  className={`ml-0.5 p-2 text-white ${fs ? "" : "rounded-full bg-black/50"}`}
                  title={fs ? "Exit full screen" : "Full screen"}
                  aria-label={fs ? "Exit full screen" : "Full screen"}
                >
                  {fs ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
                </button>
              )}
            </div>
          </div>
          {/* phones: the recording's note on a line of its own, under the one-row bar */}
          {recNote && phone && (
            <div className="mt-1">
              <span className="flex items-center gap-1 text-xs text-slate-400">
                {recNote}
                <button onClick={() => setRecNote(null)} className="text-slate-600 hover:text-slate-300" aria-label="Dismiss">
                  <X size={12} />
                </button>
              </span>
            </div>
          )}
        </footer>
      </div>

      <aside className={`${fs ? "hidden" : "flex"} flex-col border-t border-slate-800 text-sm wide:min-h-0 wide:overflow-y-auto wide:border-l wide:border-t-0 wide:[grid-area:panel]`}>
        <section className="border-b border-slate-800 px-3 py-2">
          <div className="relative mb-1 flex items-center font-medium text-slate-300">
            Members
            <Help>
              <MemberButtonsHelp />
            </Help>
            {cast.size > 0 && (
              <button onClick={() => setCast(new Map())} className="ml-auto text-xs font-normal text-slate-400 hover:text-white" title="Every member back to her recorded costumes and motion">
                Reset cast
              </button>
            )}
          </div>
          {index && index.members.length === 0 && (
            <div className="text-xs text-slate-500">
              {audioOnly
                ? "Nobody was on screen in 3D: this stream showed slides the whole time, so here are its slides and sound."
                : "Nobody was on screen in 3D in this stream. The room and its sound are here."}
            </div>
          )}
          {index?.members.map((m) => {
            const off = hidden.includes(m.characterId);
            const away = !onStage.has(m.characterId);
            const o = cast.get(m.characterId);
            const detail = castDetail(m.characterId, o, catalog);
            const setO = (next: CastOverride) => setCast((c) => setOverride(c, m.characterId, next));
            return (
              // phones: the six buttons keep their height but not their side padding, so the name has room (it ran
              // under the member button), and a long one is cut short; only the row's own buttons (`>`): the member
              // menu and the costume picker render inside it
              <div key={m.characterId} className="flex items-center gap-2 py-0.5 touch:gap-0.5 touch:[&>button]:px-2 touch:[&>div>button]:px-2">
                <span className="mr-1.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: MEMBER_COLORS[m.characterId], opacity: away ? 0.35 : 1 }} />
                <span className={`min-w-0 flex-1 ${off || away ? "text-slate-600" : "text-slate-200"}`}>
                  <span className="block truncate">
                    {castLabel(m.characterId, m.name, o)}
                    {away && <span className="ml-1.5 text-[10px] uppercase tracking-wide text-slate-600">off stage</span>}
                  </span>
                  {detail && <span className="block truncate text-[11px] text-amber-200/70" title={detail}>{detail}</span>}
                </span>
                <MemberMenu slot={m.characterId} override={o} catalog={catalog} liveId={liveId} onOpen={() => setWantCatalog(true)} onChange={setO} />
                <CostumePicker
                  slot={m.characterId}
                  name={m.name}
                  override={o}
                  members={index.members}
                  recorded={[...new Set(m.costumes.map((c) => c.costume))]}
                  liveId={liveId}
                  catalog={catalog}
                  stage={stageRef.current}
                  onOpen={() => setWantCatalog(true)}
                  onChange={setO}
                />
                <button onClick={() => toggleHidden(m.characterId)} className="text-slate-400 hover:text-white touch:p-2.5" title="Show/hide">
                  {off ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button onClick={() => solo(m.characterId)} className="rounded px-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white touch:px-3 touch:py-2.5" title="Solo">
                  S
                </button>
                <button
                  onClick={() => setFollowMember(follow === m.characterId ? null : m.characterId)}
                  className={`touch:p-2.5 ${follow === m.characterId ? "text-amber-300" : "text-slate-400 hover:text-white"}`}
                  title="Follow with the camera"
                >
                  <Crosshair size={14} />
                </button>
                <button
                  onClick={() => startFanCam(fanCam && follow === m.characterId ? null : m.characterId)}
                  className={`touch:p-2.5 ${fanCam && follow === m.characterId ? "text-rose-300" : "text-slate-400 hover:text-white"}`}
                  title="Fan cam: the game's idol camera on her (V). Drag to turn, right-drag to slide, wheel to zoom"
                >
                  <Video size={14} />
                </button>
              </div>
            );
          })}
        </section>
        <section className="space-y-1.5 border-b border-slate-800 px-3 py-2 text-xs text-slate-300 touch:space-y-3 touch:py-3 touch:text-sm">
          <div className="text-sm font-medium text-slate-300">View</div>
          <div className="relative flex items-center gap-2" title="Fade everyone except the member you follow (crosshair or fan cam)">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <span className="w-24 shrink-0">Others' opacity</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={othersOpacity}
                onChange={(e) => update({ othersOpacity: Number(e.target.value) })}
                className="min-w-0 flex-1 accent-amber-500 touch:h-6"
              />
              <span className="w-8 text-right font-mono text-slate-400">{Math.round(othersOpacity * 100)}%</span>
            </label>
            <Help />
          </div>
          {othersOpacity < 1 && follow === null && (
            <div className="text-[11px] text-slate-500">Follow a member to fade the others.</div>
          )}
          {!!index?.covers?.length && (
            <LabeledCheckbox
              label={audioOnly ? "Title cards and slides" : "Title cards and slides (I)"}
              title={
                audioOnly
                  ? "Nobody was on screen in 3D in this stream: it showed these the whole time"
                  : "The waiting screens, title cards and slides the stream showed in place of the 3D view. Off: the room and members stay on screen (I)"
              }
              checked={showCovers}
              disabled={audioOnly}
              onChange={(v) => update({ covers: v })}
            />
          )}
          {subs && (
            <>
              <LabeledSelect
                label="Subtitles (C)"
                title="What the members say, transcribed and translated automatically (C toggles them)"
                value={subMode}
                options={SUB_MODES}
                onChange={setSubMode}
              />
              <LabeledSelect
                label="Subtitle style"
                title="How the lines are drawn; the colour is who is speaking"
                value={subStyle}
                options={SUB_STYLES}
                onChange={setSubStyle}
              />
              <div className="text-[11px] text-slate-500">
                Auto-translated, not checked by a person{subs.source.asr || subs.source.mt ? ` (${[subs.source.asr, subs.source.mt].filter(Boolean).join(", ")})` : ""}: expect mistakes, especially names and who is speaking.
              </div>
            </>
          )}
          <LabeledCheckbox
            label="Plain colours (no costume detail)"
            title="Draw each member in one flat colour, without costume detail (P)"
            checked={plain}
            onChange={(v) => updateDetail({ plain: v })}
          />
          {choreo && (
            <LabeledCheckbox
              label="Split view: front and back (D)"
              title="Front and back side by side: the right half always shows the left half's camera from behind (D)"
              checked={split}
              onChange={(v) => update({ split: v })}
            />
          )}
          {choreo && (
            <LabeledCheckbox
              label="Formation minimap (N)"
              title="Top-down stage map with each member's next 2 s of movement; click a member to follow her (N)"
              checked={minimap}
              onChange={(v) => update({ minimap: v })}
            />
          )}
          {index?.stage && !audioOnly && (
            <LabeledCheckbox
              label="3D stage (T)"
              title="The venue as exported from the game, lit like each song and MC in the game (house lights, colour washes and moving lights). A ~33 MB download the first time (T)"
              checked={showStage}
              onChange={(v) => update({ stage: v })}
            />
          )}
          <LabeledSelect
            label="Quality"
            title="How much of the game's detail to draw. Lighter settings keep scrubbing and playback smooth on slower computers"
            value={quality ?? "custom"}
            options={[
              ...(Object.keys(QUALITY) as Quality[]).map((q) => ({ value: q, label: QUALITY[q].label, title: QUALITY[q].title })),
              ...(quality === null ? [{ value: "custom" as const, label: "Custom" }] : []),
            ]}
            help={[
              "How much of the game's detail to draw. Lighter settings keep scrubbing and playback smooth on slower devices; if playback stays slow it steps down by itself (until you choose one).",
              ...(Object.keys(QUALITY) as Quality[]).map((q) => `${QUALITY[q].label}: ${QUALITY[q].title}.`),
            ].join(" ")}
            onChange={(q) => q !== "custom" && updateDetail(QUALITY[q].detail)}
          />
          <details className="rounded bg-slate-900/50 px-2 py-1">
            <summary className="cursor-pointer select-none text-slate-400 touch:py-2">Advanced</summary>
            <div className="mt-1.5 space-y-1.5">
              <LabeledSelect
                label="Moving lights"
                title="The venue's moving lights (3D stage): beam cones, the light pools they cast on the floor, and string lights. 'Beams only' drops the floor pools, the costliest part"
                value={lights}
                options={[{ value: "full", label: "Full" }, { value: "beams", label: "Beams only" }, { value: "off", label: "Off" }]}
                onChange={(v) => updateDetail({ lights: v })}
              />
              <LabeledCheckbox
                label="Bloom"
                title="The game's glow around bright lights (3D stage)"
                checked={bloom}
                onChange={(v) => updateDetail({ bloom: v })}
              />
              <LabeledSelect
                label="Faces"
                title="Expressions, blinking and lip-sync. 'Readable size' animates only faces big enough on screen to read (close-ups, larger windows)"
                value={faces}
                options={[{ value: "all", label: "Everyone" }, { value: "near", label: "Readable size" }, { value: "off", label: "Off" }]}
                onChange={(v) => updateDetail({ faces: v })}
              />
              <LabeledCheckbox
                label="Skirt &amp; hair motion"
                title="Skirt, hair and accessory sway recorded in the stream"
                checked={secondary}
                onChange={(v) => updateDetail({ secondary: v })}
              />
              <LabeledCheckbox
                label="Skip unseen members"
                title="Don't draw members outside the view (close-ups, fan cam), and drop the outline of members too small on screen to show it"
                checked={cull}
                onChange={(v) => updateDetail({ cull: v })}
              />
              <LabeledSelect
                label="Resolution"
                title="Render at a fraction of the screen's resolution"
                value={resolution}
                options={[{ value: 1, label: "100%" }, { value: 0.75, label: "75%" }, { value: 0.5, label: "50%" }]}
                onChange={(v) => updateDetail({ resolution: v })}
              />
              <LabeledSelect
                label="Frame rate"
                title="Draw at most this many frames per second (saves battery and keeps the rest of the page responsive)"
                value={fpsCap}
                options={[{ value: 0, label: "Max" }, { value: 60, label: "60 fps" }, { value: 30, label: "30 fps" }]}
                onChange={(v) => updateDetail({ fpsCap: v })}
              />
              {ReplayBuffer.supported() && shareSupported() && (
                <LabeledCheckbox
                  label="Instant replay"
                  title={
                    replayOff
                      ? `Turned itself off: ${replayOff}`
                      : "Keeps the last 15 s ready while playing, so Share can send the last few seconds straight away"
                  }
                  checked={settings.replay && !replayOff}
                  onChange={(v) => update({ replay: v })}
                />
              )}
            </div>
          </details>
          {choreo && (
            <LabeledCheckbox
              label="Spin &amp; walk cues"
              title="Spin and walk markers on the timeline, plus a cue and a floor arrow shortly before each of the followed member's moves (W)"
              checked={moves}
              onChange={(v) => update({ moves: v })}
            />
          )}
          {moves && !movesFile && <div className="text-[11px] text-slate-500">No move data (moves.json) for this live.</div>}
          {moves && movesFile && cueMember === null && (
            <div className="text-[11px] text-slate-500">Follow a member to get cues before her spins and walks.</div>
          )}
        </section>
        <section className="border-b border-slate-800 px-3 py-2">
          <div className="mb-1 font-medium text-slate-300">{byChapter ? "Chapters" : "Setlist"}</div>
          {songs.map((s) => (
            <div key={s.start} className={`flex items-center gap-2 py-0.5 touch:py-1.5 ${currentSong?.start === s.start ? "text-amber-200" : "text-slate-300"}`}>
              <button onClick={() => seek(s.start)} className="w-12 shrink-0 text-left font-mono text-xs text-slate-500 hover:text-white touch:py-2">
                {fmt(s.start).replace(/\.\d$/, "")}
              </button>
              <button onClick={() => seek(s.start)} className="min-w-0 flex-1 text-left leading-tight hover:text-white touch:py-2" title={s.sub || s.label}>
                <span className="block truncate">{s.label}</span>
                {s.sub && <span className="block truncate font-jp text-xs text-slate-500">{s.sub}</span>}
              </button>
              <button onClick={() => loopSong(s)} className="text-slate-500 hover:text-emerald-300 touch:p-2.5" title={byChapter ? "Loop this chapter" : "Loop this song"}>
                <Repeat size={13} />
              </button>
            </div>
          ))}
        </section>
        {choreo && (
          <section className="border-b border-slate-800 px-3 py-2 text-xs">
            <div className="mb-1 text-sm font-medium text-slate-300">Practice loops</div>
            {segments.length === 0 && (
              <div className="text-slate-500">Set A and B, then press Save (S) to keep a loop here.</div>
            )}
            {segments.map((s) => (
              <div key={s.id} className="flex items-center gap-1.5 py-0.5">
                <button onClick={() => playSegment(s)} className="text-slate-400 hover:text-emerald-300 touch:p-2.5" title="Loop this segment">
                  <Repeat size={13} />
                </button>
                <input
                  value={s.name}
                  onChange={(e) => renameSegment(s.id, e.target.value)}
                  className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 text-slate-200 hover:bg-slate-900 focus:bg-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-700"
                  title={`${fmt(s.a)} – ${fmt(s.b)}`}
                />
                <button onClick={() => deleteSegment(s.id)} className="text-slate-600 hover:text-rose-300 touch:p-2.5" title="Delete">
                  <X size={13} />
                </button>
              </div>
            ))}
            <label className="mt-1.5 flex items-center gap-2 text-slate-400">
              Pause between repeats
              <select
                value={loopGap}
                onChange={(e) => update({ loopGap: Number(e.target.value) })}
                className="rounded bg-slate-900 px-1 py-0.5 text-slate-200 ring-1 ring-slate-700 touch:py-2"
              >
                {LOOP_GAPS.map((g) => (
                  <option key={g} value={g}>{g === 0 ? "none" : `${g} s`}</option>
                ))}
              </select>
            </label>
          </section>
        )}
        <section className="px-3 py-2 text-xs leading-5 text-slate-500">
          <button
            onClick={openShortcuts}
            className="flex items-center gap-1.5 text-slate-400 hover:text-white touch:hidden"
          >
            <Keyboard size={13} />
            Keyboard shortcuts <kbd>?</kbd>
          </button>
          <div className="hidden touch:block">Drag to orbit, pinch to zoom, drag with two fingers to pan. Fan cam: drag to turn, pinch to zoom, drag with two fingers to slide.</div>
          <label className="mt-2 flex items-center gap-2">
            Audio sync
            <input
              type="number"
              step={10}
              value={offsetMs}
              onChange={(e) => update({ offsetMs: Number(e.target.value) || 0 })}
              className="w-20 rounded bg-slate-900 px-1 py-0.5 text-slate-200 ring-1 ring-slate-700"
            />
            ms
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <ReloadLatestFilesButton
              className="flex items-center gap-1.5 rounded bg-slate-800 px-2 py-1 text-slate-300 hover:bg-slate-700 hover:text-white touch:py-2"
              iconSize={12}
            />
            <button
              onClick={(e) => {
                e.currentTarget.blur(); // Space next is play/pause, not this button
                openDiag(!showDiag);
                // phones: the sidebar sits below the stage, where the panel opens; bring the stage into view
                if (!showDiag) containerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }}
              aria-pressed={showDiag}
              title="Frame rate, GPU, memory and why playback is slow, with a report you can copy (G)"
              className={`flex items-center gap-1.5 rounded px-2 py-1 touch:py-2 ${showDiag ? "bg-amber-500/20 text-amber-200" : "bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white"}`}
            >
              <Gauge size={12} />
              Performance &amp; diagnostics
            </button>
          </div>
        </section>
      </aside>

      <LiveBrowser open={browserOpen} currentLiveId={liveId} onClose={() => setBrowserOpen(false)} />
      {shortcutsOpen && <ShortcutsDialog groups={shortcutGroups()} mouse={mouseHints()} onClose={closeShortcuts} />}

      <audio
        ref={audioRef}
        src={assetUrl(`${base}/audio.m4a`)} // versioned: <audio> skips the fetch wrapper
        // buffered from the start, as a video player does: the first Play doesn't wait for the whole round trip
        preload="auto"
        crossOrigin="anonymous" // so recorder.ts can capture it (the store and signer allow any origin)
      />
    </div>
  );
}

/** A ±seconds skip button: the circular arrow with the step inside it, popping when the step changes. */
function SkipButton({ seconds, onClick, large = false }: { seconds: number; onClick: (e: React.MouseEvent) => void; large?: boolean }) {
  const back = seconds < 0;
  const n = Math.abs(seconds);
  const Icon = back ? RotateCcw : RotateCw;
  // pop only once the step has changed, not when the page first draws the buttons
  const first = useRef(n);
  const changed = useRef(false);
  changed.current ||= n !== first.current;
  return (
    <button
      onClick={onClick}
      className={large ? "rounded-full bg-black/35 p-2 text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]" : "text-slate-300 hover:text-white touch:p-2.5"}
      aria-label={`${back ? "Back" : "Forward"} ${n} second${n === 1 ? "" : "s"}`}
      title={`${back ? "Back" : "Forward"} ${n} s (${back ? "←" : "→"}); hold Shift for 1 s`}
    >
      <span key={n} className={`relative flex items-center justify-center ${changed.current ? "animate-skip-pop" : ""}`}>
        <Icon size={large ? 30 : 24} strokeWidth={1.75} />
        <span className={`absolute pt-px font-bold leading-none ${large ? "text-[11px]" : "text-[9px]"}`}>{n}</span>
      </span>
    </button>
  );
}

/**
 * The diagnostics panel (?debug=1, the sidebar's Performance & diagnostics button, G, the notices' Details /
 * Why?): why playback is slow (perfInfo.ts), the memory and load counters (refreshed twice a second) and
 * the crash reports kept on this device (diagnostics.ts). Safari has no memory API, so these are the
 * app's own counts. While open it re-renders the viewer every 500 ms, a small part of what it measures.
 */
function DiagnosticsPanel({ diag, perf, autoStep, history, report, onClose }: {
  diag: StageDiagnostics | null;
  perf: PerfSnapshot | null;
  autoStep: AutoStep | null;
  history: DiagSample[];
  report: () => object;
  onClose: () => void;
}) {
  const [reports, setReports] = useState(crashReports);
  const [copied, setCopied] = useState(false);
  /** The report as text, shown for manual copying when the browser won't copy (plain http, no permission). */
  const [shown, setShown] = useState<string | null>(null);
  const copy = async () => {
    const text = JSON.stringify(report(), null, 1);
    if (await copyText(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      setShown(text);
    }
  };
  const f = perf?.frames;
  const hasHeap = history.some((s) => s.heapMB !== null);
  const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;
  const store = (name: string, s: StageDiagnostics["motion"]) =>
    `${name}: ${s.ready} ready (${mb(s.bytes)}), ${s.inflight} loading, ${s.aborted} cancelled`;
  const heap = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  return (
    <div className="absolute bottom-2 left-2 z-20 max-h-[70%] w-[min(22rem,calc(100%-1rem))] overflow-y-auto rounded-lg bg-black/85 p-2.5 font-mono text-[11px] leading-snug text-slate-200 ring-1 ring-slate-700">
      <div className="mb-1 flex items-center justify-between font-sans text-xs font-medium text-slate-300">
        Diagnostics
        <button onClick={onClose} className="p-1 text-slate-500 hover:text-slate-200" aria-label="Close diagnostics">
          <X size={13} />
        </button>
      </div>
      {perf?.hints.length ? (
        <div className="mb-1.5 space-y-1 rounded bg-amber-500/10 p-1.5 font-sans text-amber-200">
          {perf.hints.map((h) => (
            <div key={h}>{h}</div>
          ))}
        </div>
      ) : null}
      {autoStep && (
        <div className="mb-1.5 text-slate-300">
          auto quality: {autoStep.from} → {autoStep.to} {Math.max(0, Math.round((Date.now() - autoStep.at) / 1000))} s ago ({autoStep.why})
        </div>
      )}
      {perf?.device && (
        <div className="mb-1 break-words text-slate-300">
          device: {deviceLine(perf.device)}
        </div>
      )}
      <div className="mb-1.5 text-slate-300">
        frames:{" "}
        {f
          ? `${f.fps} fps · frame ${f.intervalP50} ms (95%: ${f.intervalP95}, worst ${f.intervalMax}) · viewer JS ${f.workP50} ms (95%: ${f.workP95}) · ${f.long} over 50 ms`
          : "play for a few seconds to measure"}
      </div>
      <div className="mb-1.5 grid gap-y-1.5 font-sans">
        <Spark label="Texture memory (est.)" history={history} pick={(s) => s.textureMB} format={(v) => `${v.toFixed(0)} MB`} />
        {hasHeap && <Spark label="JS heap" history={history} pick={(s) => s.heapMB ?? 0} format={(v) => `${v.toFixed(0)} MB`} />}
        <Spark label="Motion data held" history={history} pick={(s) => s.dataMB} format={(v) => `${v.toFixed(1)} MB`} />
        <Spark label="Downloads in flight" history={history} pick={(s) => s.downloads} format={(v) => v.toFixed(0)} />
        <Spark label="Costumes loaded" history={history} pick={(s) => s.costumes} format={(v) => v.toFixed(0)} />
        <Spark label="GPU textures" history={history} pick={(s) => s.textures} format={(v) => v.toFixed(0)} />
        <Spark label="Frames drawn / s" history={history} pick={(s) => s.fps} format={(v) => v.toFixed(0)} />
      </div>
      {diag ? (
        <>
          <div>{store("motion", diag.motion)}</div>
          <div>{store("lip", diag.lip)}</div>
          <div>{store("sub-bone", diag.sub)}</div>
          <div>
            costumes: {diag.rigs} loaded{diag.astcRigs ? ` (${diag.astcRigs} ASTC)` : ""} ({diag.textureMB.toFixed(0)} MB of textures, est.
            {diag.textureCap ? `, capped at ${diag.textureCap} px` : ""}), {diag.rigsFreed} freed
            {diag.lowMemory ? " (load as needed)" : ""}
          </div>
          <div>
            GPU: {diag.geometries} geometries, {diag.textures} textures, {diag.drawCalls} draws, canvas {diag.canvas}
            {diag.venueBatched.batches ? ` · venue: ${diag.venueBatched.batched} renderers in ${diag.venueBatched.batches} batches` : ""}
            {diag.culled ? ` · members skipped: ${diag.culled.members} out of view, ${diag.culled.outlines} without outlines` : ""}
          </div>
          {Object.keys(diag.venueHidden).length ? (
            <div>
              venue parts not drawn (shader not ported):{" "}
              {Object.entries(diag.venueHidden).map(([shader, n]) => `${shader.replace(/^Shader Graphs\//, "")} ×${n}`).join(", ")}
            </div>
          ) : null}
          <div>
            JS heap: {heap ? `${mb(heap.usedJSHeapSize)} of ${mb(heap.jsHeapSizeLimit)}` : "not exposed by this browser"}
          </div>
        </>
      ) : (
        <div className="text-slate-500">Waiting for the stage…</div>
      )}
      <div className="mt-2 font-sans text-xs font-medium text-slate-300">Crashes on this device ({reports.length})</div>
      {reports.length === 0 && <div className="text-slate-500">None recorded.</div>}
      {[...reports].reverse().map((r) => (
        <div key={r.at} className="mt-1 border-t border-slate-800 pt-1">
          <div>
            {new Date(r.at).toLocaleString()} · {r.live} · up {r.uptime} s · {r.quality}
          </div>
          {r.stats && (
            <div className="text-slate-400">
              costumes {r.stats.rigs} ({Math.round(r.stats.textureMB ?? 0)} MB textures), motion {mb(r.stats.motion.bytes)} + {r.stats.motion.inflight} loading
            </div>
          )}
          {r.perf?.device && (
            <div className="break-words text-slate-400">
              {deviceLine(r.perf.device)}
              {r.perf.frames ? ` · ${r.perf.frames.fps} fps` : ""}
            </div>
          )}
          {r.actions.length > 0 && <div className="text-slate-400">last: {r.actions.slice(-4).join(", ")}</div>}
        </div>
      ))}
      <div className="mt-1.5 flex gap-1.5 font-sans">
        {/* the report stays on this device until the user pastes it somewhere */}
        <button onClick={copy} className="rounded bg-slate-800 px-2 py-0.5 text-slate-300 hover:bg-slate-700">
          {copied ? "Copied" : "Copy report"}
        </button>
        {reports.length > 0 && (
          <button
            onClick={() => {
              clearCrashReports();
              setReports([]);
            }}
            className="rounded bg-slate-800 px-2 py-0.5 text-slate-300 hover:bg-slate-700"
          >
            Clear crashes
          </button>
        )}
      </div>
      {shown && (
        <textarea
          readOnly
          value={shown}
          onFocus={(e) => e.currentTarget.select()}
          className="mt-1.5 h-32 w-full rounded bg-slate-900 p-1 text-[10px] text-slate-300"
          aria-label="Report (select and copy)"
        />
      )}
    </div>
  );
}

interface AutoStep {
  /** Date.now() */
  at: number;
  from: string;
  to: string;
  /** The frame numbers that made it step ("18 fps; frame 55 ms, viewer work 3 ms"). */
  why: string;
}

interface DiagSample {
  /** performance.now() */
  at: number;
  /** JS heap in MB, where the browser exposes it (Chrome); null on Safari. */
  heapMB: number | null;
  /** Motion, lip and sub-bone chunks held (MB). */
  dataMB: number;
  downloads: number;
  costumes: number;
  /** Estimated GPU texture memory of the loaded costumes (MB): the number that matters on phones. */
  textureMB: number;
  textures: number;
  /** Frames actually drawn per second (render on demand: 0 while nothing changes). */
  fps: number;
}

/** A checkbox row in the View panel, with its title as touch-screen help. */
/**
 * Phones' speed control (the gear panel), like YouTube's and Netflix's: the speed in large type, a slider
 * that snaps to RATES with a notch and label at each, and − / + a notch at a time. The notches are evenly
 * spaced by index, not value, so 0.1× and 0.25× aren't crammed together.
 */
function SpeedSlider({ rate, onChange }: { rate: number; onChange: (rate: number) => void }) {
  const i = Math.max(0, RATES.findIndex((r) => Math.abs(rate - r) < 1e-6));
  const at = (k: number) => onChange(RATES[Math.min(RATES.length - 1, Math.max(0, k))]);
  // the notches sit under the thumb's centre, which travels half a thumb (12 px, h-6) in from each end
  const notch = (k: number) => `calc(12px + (100% - 24px) * ${k / (RATES.length - 1)})`;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <button onClick={() => at(i - 1)} disabled={i === 0} className="rounded-full bg-slate-800 p-2 disabled:opacity-40" aria-label="Slower">
          <Minus size={14} />
        </button>
        <span className="font-mono text-lg font-semibold text-slate-100">{RATES[i]}×</span>
        <button onClick={() => at(i + 1)} disabled={i === RATES.length - 1} className="rounded-full bg-slate-800 p-2 disabled:opacity-40" aria-label="Faster">
          <Plus size={14} />
        </button>
      </div>
      <div className="relative">
        <div className="pointer-events-none absolute inset-x-0 top-1/2 h-0">
          {RATES.map((r, k) => (
            <span
              key={r}
              className={`absolute h-2 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded ${k <= i ? "bg-amber-400" : "bg-slate-500"}`}
              style={{ left: notch(k) }}
            />
          ))}
        </div>
        <input
          type="range"
          min={0}
          max={RATES.length - 1}
          step={1}
          value={i}
          onChange={(e) => at(Number(e.target.value))}
          className="relative h-6 w-full accent-amber-500"
          aria-label="Speed"
          aria-valuetext={`${RATES[i]}×`}
        />
      </div>
      <div className="relative h-4 text-[10px] text-slate-400">
        {RATES.map((r, k) => (
          <button
            key={r}
            onClick={() => at(k)}
            className={`absolute -translate-x-1/2 ${k === i ? "font-semibold text-amber-300" : ""}`}
            style={{ left: notch(k) }}
            tabIndex={-1}
          >
            {r}
          </button>
        ))}
      </div>
    </div>
  );
}

/** YouTube's CC button: "CC" in an outlined box, a red bar under it while subtitles are on. */
function CcIcon({ on }: { on: boolean }) {
  return (
    <svg width="26" height="24" viewBox="0 0 26 24" aria-hidden="true">
      <rect x="2" y="4" width="22" height="14" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
      <text x="13" y="14.8" textAnchor="middle" fontFamily="system-ui, sans-serif" fontWeight="700" fontSize="8.5" fill="currentColor">
        CC
      </text>
      {on && <rect x="6" y="21" width="14" height="2.5" rx="1" fill="#ef4444" />}
    </svg>
  );
}

function LabeledCheckbox({ label, title, checked, onChange, disabled }: {
  label: string;
  title: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="relative flex items-center gap-2" title={title}>
      <label className={`flex min-w-0 flex-1 items-center gap-2 ${disabled ? "opacity-60" : ""}`}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="accent-amber-500 touch:h-6 touch:w-6" />
        {label}
      </label>
      <Help />
    </div>
  );
}

/** A labelled select in the View panel; the value keeps its type (option values are matched by index). */
function LabeledSelect<T extends string | number>({ label, title, help, value, options, onChange }: {
  label: string;
  title: string;
  /** What the (i) button shows on touch screens, if not the title. */
  help?: string;
  value: T;
  options: { value: T; label: string; title?: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="relative flex items-center gap-2" title={title}>
      <label className="flex min-w-0 flex-1 items-center gap-2">
        <span className="w-24 shrink-0">{label}</span>
        <select
          value={options.findIndex((o) => o.value === value)}
          onChange={(e) => onChange(options[Number(e.target.value)].value)}
          className="min-w-0 flex-1 rounded bg-slate-900 px-1 py-0.5 text-slate-200 ring-1 ring-slate-700 touch:py-2"
        >
          {options.map((o, i) => (
            <option key={i} value={i} title={o.title}>{o.label}</option>
          ))}
        </select>
      </label>
      <Help text={help} />
    </div>
  );
}

/**
 * Touch screens can't hover for a title: an (i) button that shows its children, else the text, else the
 * enclosing element's title, in a box under its row, until tapped again or anywhere else. Put it in a
 * `relative` row, outside the row's label (or the label's control would be named after it).
 */
function Help({ text, children }: { text?: string; children?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  /** What the open box shows; null while closed. */
  const [shown, setShown] = useState<ReactNode>(null);
  useEffect(() => {
    if (shown === null) return;
    const close = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setShown(null);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [shown]);
  return (
    <span ref={ref} className="hidden touch:contents">
      <button
        type="button"
        onClick={() => {
          const title = () => (ref.current?.parentElement?.closest("[title]") as HTMLElement | null)?.title ?? "";
          setShown((s: ReactNode) => (s === null ? children ?? text ?? title() : null));
        }}
        className={`-my-1.5 ml-auto shrink-0 p-1.5 ${shown !== null ? "text-amber-300" : "text-slate-500"}`}
        aria-label="What's this?"
        aria-expanded={shown !== null}
      >
        <Info size={15} />
      </button>
      {shown !== null && (
        <span
          role="tooltip"
          className="absolute inset-x-0 top-full z-30 mt-1 rounded bg-slate-800 px-2.5 py-2 text-xs font-normal leading-snug text-slate-200 shadow-lg ring-1 ring-slate-700"
        >
          {shown}
        </span>
      )}
    </span>
  );
}

/** The Members panel's help: each row button's icon beside what it does (touch gestures: Help shows on touch only). */
function MemberButtonsHelp() {
  const rows: [ReactNode, string][] = [
    [<Users size={14} />, "Replace her with another member (her motion on their body)"],
    [<Shirt size={14} />, "Her costume or head & hair, and whose motion she dances"],
    [<Eye size={14} />, "Show or hide her"],
    [<span className="text-xs font-medium">S</span>, "Solo: hide everyone else"],
    [<Crosshair size={14} />, "Follow her with the camera"],
    [<Video size={14} />, "Fan cam: the game's idol camera on her. Drag to turn it, pinch to zoom, drag with two fingers to slide it"],
  ];
  return (
    <span className="grid grid-cols-[1.25rem_1fr] items-start gap-x-2 gap-y-1.5">
      {rows.map(([icon, what]) => (
        <Fragment key={what}>
          <span className="flex h-[1.1rem] items-center justify-center text-slate-300">{icon}</span>
          <span>{what}</span>
        </Fragment>
      ))}
    </span>
  );
}
