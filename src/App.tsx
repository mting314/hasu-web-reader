import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Bookmark as BookmarkIcon,
  BookmarkCheck,
  Camera,
  Captions,
  CaptionsOff,
  ChevronLeft,
  ChevronRight,
  Columns,
  ExternalLink,
  Info,
  Maximize2,
  Menu,
  Minimize2,
  Music,
  Pause,
  Gauge,
  Play,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  User,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  PreloadProgress,
  prewarmEpisodeCast,
  StageCanvas,
  StageLoadProgress,
  startTieredEpisodePreloader,
  type StoryStageDiagnostics,
} from "./components/StageCanvas";
import { StoryDiagnostics } from "./components/StoryDiagnostics";
import { JapaneseLookupText } from "./components/JapaneseLookupText";
import { CreditsPanel } from "./components/CreditsPanel";
import { BookmarksPanel } from "./components/BookmarksPanel";
import { StorySelector } from "./components/StorySelector";
import { episodePartLabel, scriptIdFromSlug, slugForScriptId } from "./storySlug";
import { dataUrl, rewriteAssetUrls } from "./remoteAssets";
import { ReloadLatestFilesButton } from "./components/ReloadLatestFilesButton";
import {
  Bookmark,
  LineRef,
  addBookmark,
  bookmarksByTurn,
  isMidPart,
  lastRead,
  recordProgress,
  removeBookmark,
  resolveLine,
  useReaderLibrary,
} from "./readerLibrary";

/** Story from the URL: `?story=103-ep1-part1`, or a legacy `?script=10300101` link. */
function scriptIdFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  const story = params.get("story");
  if (story) return scriptIdFromSlug(story);
  return params.get("script");
}

/** The part opened when there's no link and nothing to resume. */
const DEFAULT_SCRIPT_ID = "10300101";

/** Script-list filter value (in the speaker select) that shows only bookmarked lines. */
const BOOKMARKED_FILTER = "__bookmarked__";

/** Translation shown until the reader picks one: Riimuda where it exists (103 Ep9 onward), else
 *  Idol Story, else Hasu-KO. */
const DEFAULT_TRANSLATION_ORDER = ["en_riimuda", "en_idolst", "en_hasuko"];
import { AudioMixer } from "./AudioMixerSingleton";
import {
  CatalogData,
  DialogueTurn,
  EpisodeSummary,
  PrefetchMode,
  ReaderSettings,
  ScenarioData,
  StageResolution,
} from "./typesProxy";

const SCENE_LOCATION_EN: Record<string, string> = {
  金沢駅前: "In Front of Kanazawa Station",
  "蓮ノ空女学院（学校）校庭・体育館外観昼": "Hasunosora Schoolyard & Gym Exterior (Day)",
  "学校 屋上": "School Rooftop",
  "市内バス車内（朝）": "Inside City Bus (Morning)",
  "市内バス車内（昼）": "Inside City Bus (Day)",
  "蓮ノ空女学院 正門前": "Hasunosora Main Gate",
  "学校(蓮ノ空女学院)正門前(パン演出用の青空込)": "Hasunosora Main Gate",
  "学生寮 食堂": "Dormitory Dining Hall",
  "学校 教室（朝）": "Classroom (Morning)",
  "学校 教室（昼）": "Classroom (Day)",
  "学校 廊下": "School Corridor",
  "学校 中庭": "School Courtyard",
  "学校 部室（昼）": "School Idol Clubroom (Day)",
  "学校 部室（夕）": "School Idol Clubroom (Evening)",
  "学校 音楽堂": "School Music Hall",
  "学生寮 廊下（夜）": "Dormitory Corridor (Night)",
  "学校 中庭（夜）": "School Courtyard (Night)",
};

function translateSceneComment(commentJp: string | null): string {
  if (!commentJp) return "";
  if (SCENE_LOCATION_EN[commentJp]) return SCENE_LOCATION_EN[commentJp];
  return commentJp
    .replace("蓮ノ空女学院", "Hasunosora")
    .replace("学校", "School")
    .replace("学生寮", "Dormitory")
    .replace("市内バス車内", "Inside City Bus")
    .replace("正門前", "Main Gate")
    .replace("教室", "Classroom")
    .replace("部室", "Clubroom")
    .replace("屋上", "Rooftop")
    .replace("中庭", "Courtyard")
    .replace("廊下", "Corridor")
    .replace("（朝）", " (Morning)")
    .replace("（昼）", " (Day)")
    .replace("（夕）", " (Evening)")
    .replace("（夜）", " (Night)");
}

export default function App() {
  const [catalog, setCatalog] = useState<EpisodeSummary[]>([]);
  const library = useReaderLibrary();
  // Opened without a `?story=` link: go back to the part last left mid-way.
  const [initialResume] = useState(() => (scriptIdFromUrl() ? null : lastRead()));
  const [activeScriptId, setActiveScriptId] = useState<string>(
    () => scriptIdFromUrl() ?? initialResume?.scriptId ?? DEFAULT_SCRIPT_ID
  );
  // A line to open once its part has loaded (a bookmark, a saved position); wins over `?line=`.
  const pendingLineRef = useRef<LineRef | null>(initialResume);
  // a resumed part that fails to load (no longer in the reader) falls back to the first part
  const resumeFallbackRef = useRef(initialResume !== null);
  const [scenario, setScenario] = useState<ScenarioData | null>(null);
  const [currentTurnIndex, setCurrentTurnIndex] = useState<number>(() => {
    const params = new URLSearchParams(window.location.search);
    const ln = parseInt(params.get("line") || "1", 10);
    return Number.isNaN(ln) ? 0 : Math.max(0, ln - 1);
  });

  const [autoPlay, setAutoPlay] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [fakeFullscreen, setFakeFullscreen] = useState(false);
  const isFullscreen = nativeFullscreen || fakeFullscreen;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [perChannelOpen, setPerChannelOpen] = useState(false);
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creditsOpen, setCreditsOpen] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const overlayOpenRef = useRef(false);
  overlayOpenRef.current = sidebarOpen || creditsOpen || bookmarksOpen;
  // The chapter drawer and the header popovers (volume, language) are never open together.
  const toggleSidebar = () => {
    setSidebarOpen((v) => !v);
    setVolumeOpen(false);
    setLangMenuOpen(false);
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [speakerFilter, setSpeakerFilter] = useState("ALL");
  const [twoColTranscript, setTwoColTranscript] = useState(true);
  const [twoColPageLayout, setTwoColPageLayout] = useState(false);
  const [tabHiddenPaused, setTabHiddenPaused] = useState(false);
  // Opened without a click (a shared link, a reload) on a site the browser won't let autoplay:
  // audio waits for a user gesture, so the first line is held behind a start button instead of
  // playing silently. Where autoplay is allowed it starts right away.
  const [awaitingStart, setAwaitingStart] = useState(() => AudioMixer.autoplayBlocked);
  const awaitingStartRef = useRef(awaitingStart);
  awaitingStartRef.current = awaitingStart;
  const [scenarioLoadingSlug, setScenarioLoadingSlug] = useState<string | null>(null);
  const [stageLoadProgress, setStageLoadProgress] = useState<StageLoadProgress | null>(null);
  const [firstTurnReady, setFirstTurnReady] = useState(false);
  const [visibleStatusPill, setVisibleStatusPill] = useState<string | null>(null);

  // Audio volume & BGM mini-player UI state
  const [masterVol, setMasterVol] = useState(0.85);
  const [bgmVol, setBgmVol] = useState(0.45);
  const [seVol, setSeVol] = useState(0.65);
  const [voiceVol, setVoiceVol] = useState(1.0);
  const [muted, setMuted] = useState(false);
  const [bgmTime, setBgmTime] = useState<{ currentTime: number; duration: number }>({
    currentTime: 0,
    duration: 0,
  });
  const [bgmPlaying, setBgmPlaying] = useState(false);

  const [settings, setSettings] = useState<ReaderSettings>({
    primaryTranslationId: DEFAULT_TRANSLATION_ORDER[0],
    showSubtitles: true,
    showSecondaryLanguage: true,
    subtitleLayout: "side-by-side",
    textSpeed: 3,
    enable3DStage: true,
    stageResolution: "auto",
    cameraMode: "adv",
    autoPlayDelaySec: 0.8,
    showFurigana: true,
    hidePrimaryWhenTranslated: false,
    prefetchMode: "next5",
    pauseWhenHidden: true,
    removeRoundedCorners: false,
    showDebugInfo: false,
  });
  // The translation the reader chose (kept across episodes); without one, the default order
  // applies per episode, so a fallback on a part without Idol Story doesn't stick.
  const pickedTranslationRef = useRef<string | null>(null);
  const selectTranslation = (id: string) => {
    pickedTranslationRef.current = id;
    setSettings((s) => ({ ...s, primaryTranslationId: id }));
  };

  // Typewriter text reveal state
  const [revealedChars, setRevealedChars] = useState(9999);
  const [preloadProgress, setPreloadProgress] = useState<PreloadProgress>({
    loaded: 0,
    total: 0,
    tier: "idle",
  });
  const stageContainerRef = useRef<HTMLDivElement>(null);
  // the diagnostics panel (?debug=1, G, Performance & diagnostics in the settings) and the stage's counters
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(() => new URLSearchParams(location.search).get("debug") === "1");
  const stageDiagnosticsRef = useRef<(() => StoryStageDiagnostics) | null>(null);
  const activeRowRef = useRef<HTMLDivElement>(null);
  const scriptListRef = useRef<HTMLDivElement>(null);

  // Playback state: a line is "finished" once its voice (or reading time) is done.
  const [lineFinished, setLineFinished] = useState(false);
  const lineStartRef = useRef(performance.now());
  const navKindRef = useRef<"advance" | "seek">("seek");
  const lastTurnNavKindRef = useRef<"advance" | "seek">("seek");
  const autoPlayRef = useRef(autoPlay);
  autoPlayRef.current = autoPlay;
  const autoJustEnabledRef = useRef(false);
  const pausedByHiddenTabRef = useRef(false);
  // A line whose stage gate settled while the tab was hidden starts when the tab comes back.
  const deferredLineStartRef = useRef<(() => void) | null>(null);
  const runDeferredLineStart = () => {
    if (awaitingStartRef.current) return;
    const start = deferredLineStartRef.current;
    deferredLineStartRef.current = null;
    start?.();
  };
  const hiddenPausedAtRef = useRef<number | null>(null);

  // The first click or key anywhere releases the start hold (the AudioMixer has already created
  // its AudioContext on that gesture's pointerdown/keydown). Released when the gesture ends, so
  // the gesture itself isn't also taken as "advance": the start button is still there to take the
  // click instead of the stage behind it, and the Space/ArrowRight keydown has already been
  // ignored by the hold. Also released if the AudioContext starts running before any gesture
  // (the browser allowed autoplay after all).
  useEffect(() => {
    if (!awaitingStart) return;
    const release = () => {
      awaitingStartRef.current = false;
      setAwaitingStart(false);
      runDeferredLineStart();
    };
    const unsubscribe = AudioMixer.onAudioStarted(() => {
      if (!(navigator.userActivation?.hasBeenActive ?? true)) release();
    });
    // Keys that don't count as a user gesture (Escape) can't unlock audio, so they don't release.
    // Neither do gestures that open, use or close the chapter drawer or the credits: line 1
    // shouldn't start behind them (picking a part starts that part instead). Whether the gesture
    // opened one is only known once its handlers have run, hence the timeout.
    const timers: number[] = [];
    const onGesture = () => {
      if (overlayOpenRef.current) return;
      timers.push(
        window.setTimeout(() => {
          if (!overlayOpenRef.current && (navigator.userActivation?.hasBeenActive ?? true)) release();
        })
      );
    };
    window.addEventListener("click", onGesture, { capture: true });
    window.addEventListener("keyup", onGesture, { capture: true });
    if (!AudioMixer.autoplayBlocked) release();
    return () => {
      unsubscribe();
      timers.forEach((t) => window.clearTimeout(t));
      window.removeEventListener("click", onGesture, { capture: true });
      window.removeEventListener("keyup", onGesture, { capture: true });
    };
  }, [awaitingStart]);
  const readingTimerRef = useRef<{
    id: number | null;
    remainingMs: number;
    armedAt: number | null;
    active: boolean;
  }>({ id: null, remainingMs: 0, armedAt: null, active: false });

  // Load episode catalog
  useEffect(() => {
    fetch(dataUrl("catalog.json"))
      .then((r) => r.json())
      .then((raw: CatalogData) => {
        const d = rewriteAssetUrls(raw);
        setCatalog(d.episodes || []);
      })
      .catch((e) => console.error("Failed to load catalog.json:", e));
  }, []);

  // Load selected scenario JSON
  useEffect(() => {
    let cancelled = false;
    const slug = slugForScriptId(activeScriptId);
    // A pending line, and the resume fallback, only apply to the part they were set for.
    if (pendingLineRef.current?.scriptId !== activeScriptId) pendingLineRef.current = null;
    if (initialResume?.scriptId !== activeScriptId) resumeFallbackRef.current = false;
    AudioMixer.stopAll();
    setAutoPlay(false);
    setFirstTurnReady(false);
    setScenarioLoadingSlug(slug);
    fetch(dataUrl(`scenarios/${slug}.json`))
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((raw: ScenarioData) => {
        if (cancelled) return;
        const data = rewriteAssetUrls(raw); // point /assets/* at GCS when configured
        setScenario(data);
        setScenarioLoadingSlug(null);
        const availableIds = data.translationSources.map((s) => s.id);
        const picked = pickedTranslationRef.current;
        const translationId =
          (picked && availableIds.includes(picked) ? picked : undefined) ??
          DEFAULT_TRANSLATION_ORDER.find((id) => availableIds.includes(id)) ??
          availableIds[0] ??
          DEFAULT_TRANSLATION_ORDER[0];
        setSettings((prev) => ({ ...prev, primaryTranslationId: translationId }));
        resumeFallbackRef.current = false;
        const pending = pendingLineRef.current;
        const params = new URLSearchParams(window.location.search);
        const paramLine = parseInt(params.get("line") || "1", 10);
        if (pending?.scriptId === data.scriptId) {
          pendingLineRef.current = null;
          setCurrentTurnIndex(resolveLine(pending, data.turns));
        } else if (scriptIdFromUrl() === data.scriptId && !Number.isNaN(paramLine)) {
          setCurrentTurnIndex(Math.min(data.turns.length - 1, Math.max(0, paramLine - 1)));
        } else {
          setCurrentTurnIndex(0);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        if (resumeFallbackRef.current && activeScriptId !== DEFAULT_SCRIPT_ID) {
          resumeFallbackRef.current = false;
          pendingLineRef.current = null;
          setActiveScriptId(DEFAULT_SCRIPT_ID);
          return;
        }
        // Lift the loading cover so the previous part stays readable.
        setScenarioLoadingSlug(null);
        setFirstTurnReady(true);
        console.error("Failed to load scenario:", e);
      });
    return () => {
      cancelled = true;
    };
  }, [activeScriptId]);

  const currentTurn: DialogueTurn | null = useMemo(() => {
    if (!scenario || scenario.turns.length === 0) return null;
    const idx = Math.min(Math.max(0, currentTurnIndex), scenario.turns.length - 1);
    return scenario.turns[idx];
  }, [scenario, currentTurnIndex]);

  // Keep URL query params (`?story=103-ep1-part1&line=...`) synced
  useEffect(() => {
    if (!scenario || !currentTurn) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("script"); // legacy numeric id links are rewritten to the slug
    url.searchParams.set("story", scenario.slug ?? slugForScriptId(scenario.scriptId));
    url.searchParams.set("line", String(currentTurn.lineNumber));
    window.history.replaceState({}, "", url.toString());
  }, [scenario, currentTurn]);

  // Remember the line reached in each part (src/readerLibrary.ts), for "continue reading".
  useEffect(() => {
    if (!scenario || !currentTurn || scenarioLoadingSlug) return;
    const id = window.setTimeout(() => recordProgress(scenario.scriptId, currentTurn, scenario.turns.length), 400);
    return () => window.clearTimeout(id);
  }, [scenario, currentTurn, scenarioLoadingSlug]);

  // This part's bookmarks, keyed by turn index
  const turnBookmarks = useMemo(
    () => (scenario ? bookmarksByTurn(library, scenario.scriptId, scenario.turns) : new Map<number, Bookmark[]>()),
    [library, scenario]
  );
  const toggleBookmark = useCallback(
    (turn: DialogueTurn) => {
      if (!scenario) return;
      const existing = turnBookmarks.get(turn.index);
      if (existing) {
        existing.forEach((b) => removeBookmark(b.id));
        return;
      }
      const tl = turn.translations[settings.primaryTranslationId] || Object.values(turn.translations)[0];
      addBookmark(scenario.scriptId, turn, tl?.text ?? "");
    },
    [scenario, turnBookmarks, settings.primaryTranslationId]
  );

  // Sync audio mixer volumes
  useEffect(() => {
    AudioMixer.masterVolume = masterVol;
    AudioMixer.bgmVolume = bgmVol;
    AudioMixer.seVolume = seVol;
    AudioMixer.voiceVolume = voiceVol;
    AudioMixer.muted = muted;
    AudioMixer.applyVolumes();
  }, [masterVol, bgmVol, seVol, voiceVol, muted]);

  // Poll BGM time/play state for the Cleista Volume popover mini-player
  useEffect(() => {
    const id = window.setInterval(() => {
      setBgmTime(AudioMixer.getBgmTime());
      setBgmPlaying(AudioMixer.isBgmPlaying());
    }, 250);
    return () => window.clearInterval(id);
  }, []);

  // Cleista "Pause when tab hidden" behavior: pauses voice, BGM, SEs, auto-advance,
  // typewriter, unvoiced reading timer, and the 3D stage clock / intra-line timers.
  useEffect(() => {
    if (!settings.pauseWhenHidden) {
      if (hiddenPausedAtRef.current !== null) {
        const pausedMs = Math.max(0, performance.now() - hiddenPausedAtRef.current);
        hiddenPausedAtRef.current = null;
        lineStartRef.current += pausedMs;
      }
      setTabHiddenPaused(false);
      runDeferredLineStart();
      return;
    }
    const onVisChange = () => {
      if (document.hidden) {
        if (hiddenPausedAtRef.current === null) {
          hiddenPausedAtRef.current = performance.now();
        }
        setTabHiddenPaused(true);
        AudioMixer.pauseForHiddenTab();
        if (autoPlayRef.current) {
          pausedByHiddenTabRef.current = true;
          setAutoPlay(false);
        }
      } else {
        if (hiddenPausedAtRef.current !== null) {
          const pausedMs = Math.max(0, performance.now() - hiddenPausedAtRef.current);
          hiddenPausedAtRef.current = null;
          lineStartRef.current += pausedMs;
        }
        setTabHiddenPaused(false);
        AudioMixer.resumeFromHiddenTab();
        runDeferredLineStart();
        if (pausedByHiddenTabRef.current) {
          pausedByHiddenTabRef.current = false;
          setAutoPlay(true);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => document.removeEventListener("visibilitychange", onVisChange);
  }, [settings.pauseWhenHidden]);

  // Tiered Priority Preloader driven by compile-time scenario.assetManifest:
  // Tier 1: Episode cast costumes (.glb + toon shaders + expressions), 2D backgrounds (.webp), 3D props (.glb)
  // Tier 2: Immediate sliding lookahead window (N..N+8) for 3D motion clips (mot_*.glb), voices, BGM & SE
  // Tier 3: Low-priority full-episode drain ordered from currentTurnIndex forward
  useEffect(() => {
    if (!scenario) return;
    return startTieredEpisodePreloader(
      scenario,
      currentTurnIndex,
      settings.prefetchMode,
      settings.enable3DStage,
      setPreloadProgress,
      (url) => AudioMixer.prefetchBgm(url)
    );
  }, [scenario, currentTurnIndex, settings.prefetchMode, settings.enable3DStage]);

  const activeTranslation = useMemo(() => {
    if (!currentTurn) return { speaker: "", text: "" };
    return (
      currentTurn.translations[settings.primaryTranslationId] ||
      Object.values(currentTurn.translations)[0] || {
        speaker: currentTurn.speakerEn,
        text: "(Translation unavailable for this line)",
      }
    );
  }, [currentTurn, settings.primaryTranslationId]);

  const targetCharCount = useMemo(() => {
    if (!currentTurn) return 0;
    return Math.max(activeTranslation.text.length, currentTurn.textJp.length);
  }, [currentTurn, activeTranslation]);

  const isTypewriterDone = revealedChars >= targetCharCount;

  /** Jump to a line (transcript click, scrubber): cuts any one-shot sound effects. */
  const goToTurn = useCallback(
    (index: number) => {
      if (!scenario) return;
      navKindRef.current = "seek";
      setCurrentTurnIndex(Math.min(Math.max(0, index), scenario.turns.length - 1));
    },
    [scenario]
  );

  /** Open a stored line (bookmark, continue reading), loading its part first if needed. */
  const openLine = (ref: LineRef) => {
    setBookmarksOpen(false);
    setSidebarOpen(false);
    // Picking it is the gesture that starts it, as in the story selector.
    const wasAwaiting = awaitingStartRef.current;
    if (wasAwaiting) {
      awaitingStartRef.current = false;
      setAwaitingStart(false);
    }
    if (scenario && scenario.scriptId === ref.scriptId && !scenarioLoadingSlug) {
      const index = resolveLine(ref, scenario.turns);
      if (index === currentTurnIndex) {
        if (wasAwaiting) runDeferredLineStart();
        return;
      }
      deferredLineStartRef.current = null;
      goToTurn(index);
    } else {
      deferredLineStartRef.current = null;
      pendingLineRef.current = ref;
      setActiveScriptId(ref.scriptId);
    }
  };

  // The current line's stage (background, cast, motions, props) has loaded: until then advancing,
  // voice, typewriter, and timed events are held (matching Cleista's warmStepAssets -> runBeat).
  // (The turn object, not its index: line 0 of a newly picked episode must not count as ready.)
  const [stageReadyTurn, setStageReadyTurn] = useState<DialogueTurn | null>(null);
  const stageReady = !settings.enable3DStage || (currentTurn !== null && stageReadyTurn === currentTurn);

  useEffect(() => {
    if (stageReady && currentTurn) {
      setFirstTurnReady(true);
    }
  }, [stageReady, currentTurn]);

  // Cleista top-center loading status pill (#stageJpLoading) with 80ms show grace & 200ms hide debounce
  const rawStatusText = useMemo(() => {
    if (scenarioLoadingSlug) {
      return `Loading ${scenarioLoadingSlug}…`;
    }
    if (!stageReady && currentTurn && scenario) {
      if (stageLoadProgress && stageLoadProgress.total > 0) {
        return `Loading line ${stageLoadProgress.done}/${stageLoadProgress.total} · ${stageLoadProgress.assetName}…`;
      }
      return `Loading line ${currentTurn.lineNumber}/${scenario.totalTurns}…`;
    }
    return null;
  }, [scenarioLoadingSlug, stageReady, currentTurn, scenario, stageLoadProgress]);

  useEffect(() => {
    if (rawStatusText) {
      if (visibleStatusPill !== null) {
        setVisibleStatusPill(rawStatusText);
        return;
      }
      const timer = window.setTimeout(() => {
        setVisibleStatusPill(rawStatusText);
      }, 80);
      return () => window.clearTimeout(timer);
    } else if (visibleStatusPill !== null) {
      const timer = window.setTimeout(() => {
        setVisibleStatusPill(null);
      }, 200);
      return () => window.clearTimeout(timer);
    }
  }, [rawStatusText, visibleStatusPill]);

  /** Step to the next line immediately (Next button, auto mode). */
  const handleNext = useCallback(() => {
    if (!scenario || !stageReady) return;
    if (currentTurnIndex < scenario.turns.length - 1) {
      navKindRef.current = "advance";
      setCurrentTurnIndex((i) => Math.min(i + 1, scenario.turns.length - 1));
    } else {
      setAutoPlay(false);
    }
  }, [scenario, currentTurnIndex, stageReady]);

  const toggleSubtitles = useCallback(() => {
    setSettings((s) => ({ ...s, showSubtitles: !s.showSubtitles }));
  }, []);

  /**
   * Two-stage advance (clicking the stage canvas or pressing Space/ArrowRight):
   * Blocked while the current line's stage gate is pending (matching Cleista's navigation.js).
   * 1st click while typewriter is still typing -> completes the current line immediately.
   * Click when text is already complete -> advances to the next line.
   */
  const handleStageOrKeyAdvance = useCallback(() => {
    // (awaitingStart: the click or key that releases the start hold doesn't also skip the text)
    if (!stageReady || !firstTurnReady || awaitingStart) return;
    if (settings.showSubtitles && !isTypewriterDone) {
      setRevealedChars(9999);
      return;
    }
    handleNext();
  }, [isTypewriterDone, handleNext, stageReady, firstTurnReady, awaitingStart, settings.showSubtitles]);

  const handlePrev = useCallback(() => {
    if (currentTurnIndex > 0) {
      navKindRef.current = "seek";
      setCurrentTurnIndex((i) => Math.max(0, i - 1));
    }
  }, [currentTurnIndex]);

  const sharesVoiceWithNext = useCallback(
    (turn: DialogueTurn | null) => {
      if (!scenario || !turn?.voiceId || turn.voiceEndSec === null) return false;
      const next = scenario.turns[turn.index + 1];
      return Boolean(next && next.voiceId === turn.voiceId);
    },
    [scenario]
  );

  // Immediate turn change setup: sync BGM/ambience and stop previous voice / one-shot SEs.
  // Voice playback and reading timers are held until stageReady fires (matching Cleista's runBeat).
  useEffect(() => {
    if (!currentTurn) return;
    const kind = navKindRef.current;
    lastTurnNavKindRef.current = kind;
    navKindRef.current = "seek";
    setLineFinished(false);
    if (readingTimerRef.current.id !== null) {
      window.clearTimeout(readingTimerRef.current.id);
      readingTimerRef.current.id = null;
    }
    readingTimerRef.current.active = false;

    if (kind === "seek") {
      AudioMixer.stopOneShotSes();
      AudioMixer.stopVoice();
    } else if (!sharesVoiceWithNext(scenario?.turns[currentTurn.index - 1] ?? null)) {
      AudioMixer.stopVoice();
    }

    const snap = currentTurn.stateBefore;
    AudioMixer.syncBgm(
      snap.audio.bgmUrl,
      snap.audio.bgmVolume,
      snap.audio.bgmLoop ?? null,
      snap.audio.bgmFallbackUrl ?? null
    );
    // Reading in order, beds the line's opening starts or stops are left to those SE commands
    // (scheduled at offset 0), which carry the script's fade times.
    const openingBeds =
      kind === "advance"
        ? new Set(
            currentTurn.intraEvents
              .filter((e) => e.turnOffsetSec === 0 && (e.type === "se_stop" || (e.type === "se_play" && e.loop)))
              .map((e) => String(e.seId))
          )
        : undefined;
    AudioMixer.syncAmbience(snap.audio.ambience ?? [], undefined, openingBeds);
  }, [currentTurn, scenario, sharesVoiceWithNext]);

  // Start the line's voice (or unvoiced reading timer) once the stage gate settles (stageReady).
  useEffect(() => {
    if (!currentTurn || !stageReady) return;
    lineStartRef.current = performance.now();

    const finish = () => {
      readingTimerRef.current.active = false;
      readingTimerRef.current.id = null;
      setLineFinished(true);
    };
    const finishAfterReading = () => {
      const jpChars = currentTurn.textJp.replace(/\s/g, "").length;
      const readingMs = Math.min(9000, 1400 + jpChars * 90);
      readingTimerRef.current.remainingMs = readingMs;
      readingTimerRef.current.active = true;
      if (!document.hidden || !settings.pauseWhenHidden) {
        readingTimerRef.current.armedAt = performance.now();
        readingTimerRef.current.id = window.setTimeout(finish, readingMs);
      } else {
        readingTimerRef.current.armedAt = null;
        readingTimerRef.current.id = null;
      }
    };

    const startLine = () => {
      if (currentTurn.voiceUrl) {
        AudioMixer.playVoice(currentTurn.voiceUrl, {
          startSec: currentTurn.voiceStartSec || 0,
          endSec: currentTurn.voiceEndSec ?? null,
          autoContinue: autoPlayRef.current && sharesVoiceWithNext(currentTurn),
          onEnded: finish,
          onError: finishAfterReading,
        });
      } else {
        AudioMixer.stopVoice();
        finishAfterReading();
      }
    };
    if (awaitingStartRef.current || (document.hidden && settings.pauseWhenHidden))
      deferredLineStartRef.current = startLine;
    else startLine();

    return () => {
      deferredLineStartRef.current = null;
      if (readingTimerRef.current.id !== null) {
        window.clearTimeout(readingTimerRef.current.id);
        readingTimerRef.current.id = null;
      }
      readingTimerRef.current.active = false;
    };
  }, [currentTurn, stageReady, sharesVoiceWithNext]);

  // Pause / resume the unvoiced reading fallback timer when the tab is hidden / shown
  useEffect(() => {
    const rt = readingTimerRef.current;
    if (!rt.active) return;
    const now = performance.now();
    if (tabHiddenPaused) {
      if (rt.id !== null) {
        window.clearTimeout(rt.id);
        rt.id = null;
        if (rt.armedAt !== null) {
          rt.remainingMs = Math.max(0, rt.remainingMs - (now - rt.armedAt));
        }
        rt.armedAt = null;
      }
    } else if (rt.id === null) {
      rt.armedAt = now;
      rt.id = window.setTimeout(() => {
        rt.active = false;
        rt.id = null;
        setLineFinished(true);
      }, rt.remainingMs);
    }
  }, [tabHiddenPaused]);

  // Auto mode: advance once the line is finished.
  useEffect(() => {
    if (!autoPlay || !lineFinished || !scenario || !currentTurn || !stageReady) return;
    if (currentTurn.index >= scenario.turns.length - 1) {
      setAutoPlay(false);
      return;
    }
    let waitMs: number;
    if (autoJustEnabledRef.current) {
      waitMs = 150;
    } else if (sharesVoiceWithNext(currentTurn) && AudioMixer.isVoicePlaying()) {
      waitMs = 0;
    } else {
      const scriptRemainingMs =
        currentTurn.durationSec * 1000 - (performance.now() - lineStartRef.current);
      waitMs = Math.max(settings.autoPlayDelaySec * 1000, scriptRemainingMs);
    }
    autoJustEnabledRef.current = false;
    const timer = window.setTimeout(() => {
      navKindRef.current = "advance";
      setCurrentTurnIndex((i) => Math.min(i + 1, scenario.turns.length - 1));
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [autoPlay, lineFinished, currentTurn, scenario, settings.autoPlayDelaySec, sharesVoiceWithNext, stageReady]);

  // Keep a shared multi-line recording running past the split point only in auto mode
  useEffect(() => {
    AudioMixer.setAutoContinue(autoPlay && sharesVoiceWithNext(currentTurn));
  }, [autoPlay, currentTurn, sharesVoiceWithNext]);

  const toggleAutoPlay = () => {
    const next = !autoPlay;
    autoJustEnabledRef.current = next && lineFinished;
    setAutoPlay(next);
  };

  // Typewriter text reveal animation: resets to 0 on a new turn (before paint) and holds until
  // stageReady is true, pausing ticks while tabHiddenPaused is true.
  useLayoutEffect(() => {
    if (!currentTurn) return;
    setRevealedChars(0);
  }, [currentTurn]);

  useEffect(() => {
    if (!currentTurn || !stageReady || tabHiddenPaused || awaitingStart) return;
    if (settings.textSpeed >= 5) {
      setRevealedChars(9999);
      return;
    }
    const charsPerTick = settings.textSpeed;
    const interval = window.setInterval(() => {
      setRevealedChars((c) => {
        if (c >= 400) {
          window.clearInterval(interval);
          return 9999;
        }
        return c + charsPerTick;
      });
    }, 26);
    return () => window.clearInterval(interval);
  }, [currentTurn, stageReady, tabHiddenPaused, awaitingStart, settings.textSpeed]);

  // Keep the active line in view in the script panel, scrolling as little as needed (like Cleista's
  // syncLineChrome): a line below the visible area ends up at the panel's bottom, one above at its
  // top, a visible one doesn't move. Only the panel scrolls: scrollIntoView would also scroll the
  // page and pull the stage out of view.
  useEffect(() => {
    const list = scriptListRef.current;
    const row = activeRowRef.current;
    if (!list || !row || !list.clientHeight) return;
    const r = row.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    let delta = 0;
    if (r.top < l.top) delta = r.top - l.top;
    else if (r.bottom > l.bottom) delta = r.bottom - l.bottom;
    if (delta) list.scrollTo({ top: list.scrollTop + delta, behavior: "smooth" });
  }, [currentTurnIndex]);

  // Keyboard navigation (Right/Space = two-stage advance, Left = Prev, C = toggle subtitles,
  // B = bookmark the line)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (sidebarOpen || creditsOpen || bookmarksOpen) return; // an overlay (story selector, credits, bookmarks) has the keys
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName;
      const inputType = tag === "INPUT" ? (activeEl as HTMLInputElement).type : "";
      const isTextEntry =
        tag === "SELECT" ||
        tag === "TEXTAREA" ||
        Boolean(activeEl?.isContentEditable) ||
        (tag === "INPUT" && inputType !== "range" && inputType !== "checkbox");
      if (isTextEntry) return;

      if (e.key === "c" || e.key === "C") {
        e.preventDefault();
        toggleSubtitles();
        return;
      }
      if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        if (currentTurn) toggleBookmark(currentTurn);
        return;
      }
      if (e.key === "g" || e.key === "G") {
        e.preventDefault();
        setDiagnosticsOpen((o) => !o);
        return;
      }
      if (tag === "INPUT") return; // let focused range sliders & checkboxes handle Arrow/Space natively
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        handleStageOrKeyAdvance();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        handlePrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    handleStageOrKeyAdvance,
    handlePrev,
    toggleSubtitles,
    toggleBookmark,
    currentTurn,
    sidebarOpen,
    creditsOpen,
    bookmarksOpen,
  ]);

  // The story selector and the bookmarks panel cover the reader: auto mode pauses while one is
  // open and resumes after.
  const pausedBySelectorRef = useRef(false);
  const selectorCovers = sidebarOpen || bookmarksOpen;
  useEffect(() => {
    if (selectorCovers && autoPlayRef.current) {
      pausedBySelectorRef.current = true;
      setAutoPlay(false);
    } else if (!selectorCovers && pausedBySelectorRef.current) {
      pausedBySelectorRef.current = false;
      setAutoPlay(true);
    }
  }, [selectorCovers]);

  // Sync native fullscreen state when user exits with Esc or browser chrome
  useEffect(() => {
    const syncFs = () => {
      const fsEl =
        document.fullscreenElement ??
        (document as unknown as { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement ??
        null;
      const active = Boolean(fsEl);
      setNativeFullscreen(active);
      if (active) setFakeFullscreen(false);
    };
    document.addEventListener("fullscreenchange", syncFs);
    document.addEventListener("webkitfullscreenchange", syncFs);
    return () => {
      document.removeEventListener("fullscreenchange", syncFs);
      document.removeEventListener("webkitfullscreenchange", syncFs);
    };
  }, []);

  // Lock page scroll and allow Esc to exit when in CSS fake-fullscreen fallback
  useEffect(() => {
    if (!fakeFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFakeFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [fakeFullscreen]);

  const exitFullscreenIfActive = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    setFakeFullscreen(false);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    if (isFullscreen) {
      exitFullscreenIfActive();
      return;
    }
    const checkOrFallback = () => {
      const fsEl =
        document.fullscreenElement ??
        (document as unknown as { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement ??
        null;
      if (!fsEl) {
        setFakeFullscreen(true);
      }
    };
    const req =
      el.requestFullscreen?.bind(el) ??
      (el as unknown as { webkitRequestFullscreen?: () => Promise<void> }).webkitRequestFullscreen?.bind(el);
    if (req) {
      const fallbackTimer = window.setTimeout(checkOrFallback, 150);
      Promise.resolve(req())
        .then(() => {
          window.clearTimeout(fallbackTimer);
          checkOrFallback();
        })
        .catch(() => {
          window.clearTimeout(fallbackTimer);
          setFakeFullscreen(true);
        });
    } else {
      setFakeFullscreen(true);
    }
  }, [isFullscreen, exitFullscreenIfActive]);

  const uniqueSpeakers = useMemo(() => {
    if (!scenario) return [];
    const set = new Set<string>();
    for (const t of scenario.turns) {
      if (t.speakerJp) set.add(t.speakerJp);
    }
    return Array.from(set);
  }, [scenario]);

  const filteredTurns = useMemo(() => {
    if (!scenario) return [];
    const q = searchQuery.trim().toLowerCase();
    return scenario.turns.filter((t) => {
      if (speakerFilter === BOOKMARKED_FILTER) {
        if (!turnBookmarks.has(t.index)) return false;
      } else if (speakerFilter !== "ALL" && t.speakerJp !== speakerFilter) return false;
      if (!q) return true;
      const tlText =
        t.translations[settings.primaryTranslationId]?.text?.toLowerCase() || "";
      return (
        t.textJp.toLowerCase().includes(q) ||
        tlText.includes(q) ||
        t.speakerJp.toLowerCase().includes(q) ||
        t.speakerEn.toLowerCase().includes(q)
      );
    });
  }, [scenario, searchQuery, speakerFilter, settings.primaryTranslationId, turnBookmarks]);

  const formatMmSs = (sec: number) => {
    const clean = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(clean / 60);
    const s = clean % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  if (!scenario || !currentTurn) {
    return (
      <div className="min-h-screen bg-[#080d14] text-slate-100 flex items-center justify-center">
        <div className="flex items-center gap-3 text-sm text-slate-300">
          <span className="h-3 w-3 rounded-full bg-[#7c9ff5] animate-ping" />
          Loading Link! Like! Love Live! Bilingual 3D Scenario Player…
        </div>
      </div>
    );
  }

  const activeTlSource = scenario.translationSources.find(
    (s) => s.id === settings.primaryTranslationId
  );

  const remainingSec = Math.max(0, scenario.totalDurationSec - currentTurn.timestampSec);
  const currentEpisodeIdx = catalog.findIndex((e) => e.scriptId === scenario.scriptId);
  const prevEpisode = currentEpisodeIdx > 0 ? catalog[currentEpisodeIdx - 1] : null;
  const nextEpisode =
    currentEpisodeIdx !== -1 && currentEpisodeIdx + 1 < catalog.length
      ? catalog[currentEpisodeIdx + 1]
      : null;

  const activeCast = Object.values(currentTurn.stateBefore.characters).filter((c) => c.visible);
  const showDualCanvasSubtitles =
    settings.showSecondaryLanguage &&
    settings.subtitleLayout !== "primary-only" &&
    !settings.hidePrimaryWhenTranslated;

  const lineBookmarked = turnBookmarks.has(currentTurn.index);

  return (
    <div className="min-h-screen bg-[#080d14] text-slate-100 flex flex-col">
      {/* Top Header Bar (modeled directly on pjsk.cleista.cc; stays anchored above the slide-down chapter drawer) */}
      <header className="sticky top-0 z-[60] h-14 border-b border-slate-800/70 bg-[#0a1019]/95 backdrop-blur-md px-3 lg:px-6 flex items-center justify-center">
        <div className="max-w-5xl w-full flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            {/* Circular Cleista Volume Button + Audio Visualizer Ring */}
            <div className="relative">
              <button
                type="button"
                aria-label={`Volume (${Math.round(masterVol * 100)}%) — click to adjust`}
                aria-expanded={volumeOpen}
                onClick={() => {
                  setVolumeOpen((v) => !v);
                  setLangMenuOpen(false);
                  setSidebarOpen(false);
                }}
                className={`relative h-9 w-9 rounded-full border flex items-center justify-center transition ${
                  volumeOpen
                    ? "border-[#7c9ff5] bg-[#162235] text-white shadow-[0_0_16px_rgba(124,159,245,0.45)]"
                    : "border-slate-700/80 bg-[#111927] text-slate-200 hover:bg-[#182336]"
                }`}
                title={`Volume (${Math.round(masterVol * 100)}%) — click to adjust`}
              >
                {bgmPlaying && !muted && (
                  <span
                    aria-hidden="true"
                    className="absolute -inset-0.5 rounded-full border border-cyan-400/50 animate-pulse pointer-events-none"
                  />
                )}
                {muted ? (
                  <VolumeX className="w-4 h-4 text-rose-400" />
                ) : (
                  <Volume2 className="w-4 h-4 text-slate-100" />
                )}
              </button>

              {/* Cleista 2-Row Volume + BGM Seek Mini-Player Dialog */}
              {volumeOpen && (
                <div
                  role="dialog"
                  aria-label="Volume"
                  onClick={(e) => e.stopPropagation()}
                  className="absolute left-0 mt-2 w-80 rounded-2xl border border-slate-700/90 bg-[#121b29]/95 p-3.5 shadow-2xl backdrop-blur-xl z-50 space-y-2.5"
                >
                  {/* Row 1: Per-Channel Toggle + Master Slider + % + Mute */}
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      aria-label="Per-channel volume"
                      aria-expanded={perChannelOpen}
                      onClick={() => setPerChannelOpen((v) => !v)}
                      className={`h-8 w-8 rounded-full border flex items-center justify-center shrink-0 transition ${
                        perChannelOpen
                          ? "border-[#7c9ff5] bg-[#7c9ff5]/20 text-[#9db8ff]"
                          : "border-slate-700/80 bg-[#182436] text-slate-300 hover:text-white"
                      }`}
                      title="Per-channel volume"
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                    </button>

                    <input
                      type="range"
                      aria-label="Volume"
                      min={0}
                      max={1}
                      step={0.01}
                      value={masterVol}
                      onChange={(e) => setMasterVol(parseFloat(e.target.value))}
                      className="flex-1 accent-[#58a6ff] cursor-pointer"
                    />

                    <span className="w-9 text-right text-xs font-mono text-slate-300 tabular-nums">
                      {Math.round((muted ? 0 : masterVol) * 100)}%
                    </span>

                    <button
                      type="button"
                      aria-label="Mute"
                      onClick={() => setMuted((m) => !m)}
                      className={`h-8 w-8 rounded-full border flex items-center justify-center shrink-0 transition ${
                        muted
                          ? "border-rose-500/60 bg-rose-500/20 text-rose-300"
                          : "border-slate-700/80 bg-[#182436] text-slate-200 hover:bg-slate-700"
                      }`}
                      title={muted ? "Unmute" : "Mute"}
                    >
                      {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                    </button>
                  </div>

                  {/* Row 2: Integrated BGM Play/Pause + Seek Slider + Timestamp */}
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      aria-label={bgmPlaying ? "Pause" : "Play"}
                      onClick={() => {
                        const playing = AudioMixer.toggleBgmPlayPause();
                        setBgmPlaying(playing);
                      }}
                      className="h-8 w-8 rounded-full border border-slate-700/80 bg-[#182436] text-slate-200 hover:bg-slate-700 flex items-center justify-center shrink-0 transition"
                      title={
                        currentTurn.stateBefore.audio.bgmTitle
                          ? `${bgmPlaying ? "Pause" : "Play"} BGM (${currentTurn.stateBefore.audio.bgmTitle})`
                          : "BGM Play/Pause"
                      }
                    >
                      {bgmPlaying ? (
                        <Pause className="w-3.5 h-3.5" />
                      ) : (
                        <Play className="w-3.5 h-3.5 ml-0.5" />
                      )}
                    </button>

                    <input
                      type="range"
                      aria-label="Seek"
                      min={0}
                      max={Math.max(1, bgmTime.duration)}
                      step={0.1}
                      value={bgmTime.currentTime}
                      onChange={(e) => {
                        const t = parseFloat(e.target.value);
                        AudioMixer.seekBgm(t);
                        setBgmTime((prev) => ({ ...prev, currentTime: t }));
                      }}
                      className="flex-1 accent-[#58a6ff] cursor-pointer"
                    />

                    <span className="text-[11px] font-mono text-slate-400 tabular-nums shrink-0">
                      {formatMmSs(bgmTime.currentTime)} / {formatMmSs(bgmTime.duration)}
                    </span>
                  </div>

                  {currentTurn.stateBefore.audio.bgmTitle && (
                    <div className="px-1 flex items-center gap-1.5 text-[11px] text-slate-400">
                      <Music className="w-3 h-3 text-[#7c9ff5] shrink-0" />
                      <span className="truncate">
                        BGM: <span className="text-slate-200">{currentTurn.stateBefore.audio.bgmTitle}</span>
                      </span>
                    </div>
                  )}

                  {/* Expandable Per-Channel Volume Sliders */}
                  {perChannelOpen && (
                    <div className="pt-2.5 border-t border-slate-800/90 space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400 w-16">Voice</span>
                        <input
                          type="range"
                          aria-label="Voice volume"
                          min={0}
                          max={1}
                          step={0.01}
                          value={voiceVol}
                          onChange={(e) => setVoiceVol(parseFloat(e.target.value))}
                          className="flex-1 accent-[#58a6ff]"
                        />
                        <span className="w-9 text-right font-mono text-slate-300">
                          {Math.round(voiceVol * 100)}%
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400 w-16">BGM</span>
                        <input
                          type="range"
                          aria-label="BGM volume"
                          min={0}
                          max={1}
                          step={0.01}
                          value={bgmVol}
                          onChange={(e) => setBgmVol(parseFloat(e.target.value))}
                          className="flex-1 accent-[#58a6ff]"
                        />
                        <span className="w-9 text-right font-mono text-slate-300">
                          {Math.round(bgmVol * 100)}%
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400 w-16">SE</span>
                        <input
                          type="range"
                          aria-label="SE volume"
                          min={0}
                          max={1}
                          step={0.01}
                          value={seVol}
                          onChange={(e) => setSeVol(parseFloat(e.target.value))}
                          className="flex-1 accent-[#58a6ff]"
                        />
                        <span className="w-9 text-right font-mono text-slate-300">
                          {Math.round(seVol * 100)}%
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Compact Language / Translation Source Pill Button (EN ▾) */}
            <div className="relative">
              <button
                type="button"
                aria-label={`Translation language: ${(activeTlSource?.lang || "en").toUpperCase()}`}
                aria-expanded={langMenuOpen}
                onClick={() => {
                  setLangMenuOpen((v) => !v);
                  setVolumeOpen(false);
                  setSidebarOpen(false);
                }}
                className="h-9 rounded-full border border-slate-700/80 bg-[#111927] hover:bg-[#182336] px-3.5 text-xs font-semibold text-slate-100 inline-flex items-center gap-1.5 transition"
              >
                <BookOpen className="w-3.5 h-3.5 text-[#7c9ff5]" />
                <span>{(activeTlSource?.lang || "en").toUpperCase()}</span>
                <span className="text-slate-400 text-[10px]">▾</span>
              </button>

              {langMenuOpen && (
                <div className="absolute left-0 mt-2 w-72 rounded-2xl border border-slate-700/90 bg-[#121b29]/95 p-3.5 shadow-2xl backdrop-blur-xl z-50 space-y-3 text-xs">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">
                      Translation source
                    </label>
                    <select
                      aria-label="Translation source"
                      value={settings.primaryTranslationId}
                      onChange={(e) => selectTranslation(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-[#0b1018] px-2.5 py-1.5 text-slate-100"
                    >
                      {scenario.translationSources.map((src) => (
                        <option key={src.id} value={src.id}>
                          {src.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">
                      Second language
                    </label>
                    <select
                      aria-label="Second language"
                      value={settings.showSecondaryLanguage ? "jp" : "off"}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          showSecondaryLanguage: e.target.value === "jp",
                        }))
                      }
                      className="w-full rounded-lg border border-slate-700 bg-[#0b1018] px-2.5 py-1.5 text-slate-100"
                    >
                      <option value="jp">日本語 (Official JP)</option>
                      <option value="off">Off (Primary only)</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Unified Pill Search + Speaker Filter Bar (Cleista header style) */}
          <div className="flex-1 max-w-lg flex items-center h-9 rounded-full border border-slate-700/80 bg-[#111927] overflow-hidden">
            <div className="flex-1 flex items-center pl-3 pr-2 min-w-0">
              <Search className="w-3.5 h-3.5 text-slate-400 shrink-0 mr-2" />
              <input
                type="search"
                aria-label="Search"
                placeholder="Search"
                value={searchQuery}
                onFocus={() => {
                  if (sidebarOpen) setSidebarOpen(false);
                }}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-transparent text-xs text-slate-100 placeholder:text-slate-400 focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchQuery("");
                    setSidebarOpen(false);
                  }}
                  className="text-slate-400 hover:text-white p-0.5"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
            <div className="h-5 w-px bg-slate-700/80" />
            <div className="flex items-center px-3 shrink-0">
              <User className="w-3.5 h-3.5 text-slate-400 mr-1.5 shrink-0" />
              <select
                aria-label="Speaker…"
                value={speakerFilter}
                onFocus={() => {
                  if (sidebarOpen) setSidebarOpen(false);
                }}
                onChange={(e) => setSpeakerFilter(e.target.value)}
                className="bg-transparent text-xs text-slate-200 focus:outline-none cursor-pointer max-w-[110px]"
              >
                <option value="ALL" className="bg-slate-900">
                  Speaker…
                </option>
                <option value={BOOKMARKED_FILTER} className="bg-slate-900">
                  Bookmarked ({turnBookmarks.size})
                </option>
                {uniqueSpeakers.map((sp) => (
                  <option key={sp} value={sp} className="bg-slate-900">
                    {sp}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Right Header Buttons: Credits & Menu Drawer */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setBookmarksOpen(true);
                setSidebarOpen(false);
              }}
              className="inline-flex items-center gap-1.5 h-9 rounded-full border border-slate-700/80 bg-[#111927] hover:bg-[#182336] px-3 sm:px-3.5 text-xs font-medium text-slate-200 transition"
              title="Bookmarks & continue reading"
              aria-label="Bookmarks"
            >
              <BookmarkIcon className="w-3.5 h-3.5 text-[#7c9ff5]" />
              <span className="hidden sm:inline">Bookmarks</span>
              {library.bookmarks.length > 0 && (
                <span className="rounded-full bg-[#7c9ff5]/20 px-1.5 text-[10px] font-bold text-[#9db8ff] tabular-nums">
                  {library.bookmarks.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                setCreditsOpen(true);
                setSidebarOpen(false);
              }}
              className="hidden sm:inline-flex items-center gap-1.5 h-9 rounded-full border border-slate-700/80 bg-[#111927] hover:bg-[#182336] px-3.5 text-xs font-medium text-slate-200 transition"
              title="Translation & data credits"
            >
              <Info className="w-3.5 h-3.5 text-[#7c9ff5]" />
              <span>Credits</span>
            </button>

            <button
              type="button"
              aria-label={sidebarOpen ? "Close chapters menu" : "Open chapters menu"}
              aria-expanded={sidebarOpen}
              onClick={toggleSidebar}
              className={`h-9 w-9 rounded-full border flex items-center justify-center transition ${
                sidebarOpen
                  ? "border-[#7c9ff5] bg-[#162235] text-white shadow-[0_0_16px_rgba(124,159,245,0.45)]"
                  : "border-slate-700/80 bg-[#111927] text-slate-200 hover:bg-[#182336]"
              }`}
              title={sidebarOpen ? "Close chapters menu" : "Episodes & Navigation Menu"}
            >
              {sidebarOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Story selector, modelled on the game's 活動記録 screen */}
      <StorySelector
        open={sidebarOpen}
        currentScriptId={activeScriptId}
        catalog={catalog}
        library={library}
        formatDuration={formatMmSs}
        onClose={() => setSidebarOpen(false)}
        onSelect={(scriptId) => {
          // Picking a part is the gesture that starts it: release the start hold, but don't start
          // the held line first when it belongs to the part being left.
          if (awaitingStartRef.current) {
            awaitingStartRef.current = false;
            setAwaitingStart(false);
            if (scriptId === activeScriptId) runDeferredLineStart();
            else deferredLineStartRef.current = null;
          }
          // a part left mid-way opens at its saved line
          const saved = library.progress[scriptId];
          if (scriptId !== activeScriptId) pendingLineRef.current = isMidPart(saved) ? saved : null;
          setActiveScriptId(scriptId);
          setSidebarOpen(false);
        }}
        onHoverPart={(scriptId) => {
          const ep = catalog.find((e) => e.scriptId === scriptId);
          if (ep && settings.prefetchMode === "all") {
            prewarmEpisodeCast(undefined, ep.initialBackgroundUrl);
          }
        }}
        headerExtras={
          <>
            <button
              type="button"
              onClick={() => {
                setCreditsOpen(true);
                setSidebarOpen(false);
              }}
              className="text-xs text-slate-300 hover:text-white underline decoration-dotted"
            >
              Contributors & Credits
            </button>
            <a
              href="https://introtohasu.carrd.co/#watchorder"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs text-sky-400 hover:underline"
            >
              IntroToHasu Watch Order <ExternalLink className="w-3 h-3" />
            </a>
          </>
        }
      />

      {/* Main Reader Container */}
      <main
        className={`flex-1 w-full mx-auto px-3 sm:px-5 py-3 flex flex-col gap-3 ${
          twoColPageLayout ? "max-w-[1440px]" : "max-w-5xl"
        }`}
      >
        {/* Top Breadcrumb Bar + Toggle 1/2 Column Layout Button (Cleista style) */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300 px-0.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              aria-expanded={sidebarOpen}
              onClick={toggleSidebar}
              className="font-semibold text-slate-200 hover:text-white inline-flex items-center gap-1 transition"
            >
              ← Back
            </button>
            <span className="text-slate-600">·</span>
            <span className="font-semibold text-slate-100">
              {scenario.episode.seriesTitleEn}
            </span>
            <span className="text-slate-600">·</span>
            <span className="font-semibold text-slate-200">
              {scenario.episode.partTitleEn}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setTwoColPageLayout((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-[#111927] hover:bg-[#182336] px-3 py-1 text-[11px] font-medium text-slate-200 transition"
          >
            <Columns className="w-3 h-3 text-[#7c9ff5]" />
            <span>Toggle 1/2 column layout</span>
          </button>
        </div>

        {/* Content Grid: 1-column stacked or 2-column side-by-side */}
        <div
          className={
            twoColPageLayout
              ? "grid grid-cols-1 xl:grid-cols-12 gap-5 items-start"
              : "flex flex-col gap-3.5"
          }
        >
          {/* Left / Top Player Column */}
          <div
            className={
              twoColPageLayout
                ? "xl:col-span-7 xl:sticky xl:top-16 flex flex-col gap-3"
                : "flex flex-col gap-3"
            }
          >
            {/* 1. Interactive 16:9 3D Stage Canvas + Overlaid Controls & Bilingual Subtitles */}
            <div
              ref={stageContainerRef}
              className={`cleista-stage mx-auto overflow-hidden bg-slate-950 shadow-2xl ${
                fakeFullscreen
                  ? "fixed inset-0 z-[1000] w-screen h-dvh rounded-none border-0"
                  : isFullscreen
                  ? "relative w-full h-full rounded-none border-0"
                  : `relative w-full aspect-video border border-slate-800/90 ${
                      settings.removeRoundedCorners ? "rounded-none" : "rounded-2xl"
                    }`
              }`}
            >
              {/* Three.js 3D WebGL Stage */}
              <StageCanvas
                turn={currentTurn}
                cameraMode={settings.cameraMode}
                enable3D={settings.enable3DStage}
                resolution={settings.stageResolution}
                paused={tabHiddenPaused || awaitingStart}
                obscured={creditsOpen || bookmarksOpen}
                audioMixer={AudioMixer}
                onAdvance={handleStageOrKeyAdvance}
                onStageReady={setStageReadyTurn}
                onLoadProgress={setStageLoadProgress}
                diagnosticsRef={stageDiagnosticsRef}
              />
              {diagnosticsOpen && (
                <StoryDiagnostics
                  sample={stageDiagnosticsRef}
                  context={() => ({
                    story: scenario.slug ?? slugForScriptId(scenario.scriptId),
                    line: currentTurn.lineNumber,
                    settings: { enable3DStage: settings.enable3DStage, stageResolution: settings.stageResolution, cameraMode: settings.cameraMode },
                  })}
                  onClose={() => setDiagnosticsOpen(false)}
                />
              )}

              {/* Cleista initial episode black cover (#stageFullcolor) + centered spinner (#stageLoader) */}
              <div
                id="stageFullcolor"
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-[18] bg-black transition-opacity duration-1000"
                style={{
                  opacity: !firstTurnReady || Boolean(scenarioLoadingSlug) ? 1 : 0,
                }}
              />
              {(!firstTurnReady || Boolean(scenarioLoadingSlug)) && (
                <div
                  id="stageLoader"
                  aria-label="Loading stage"
                  className="pointer-events-none absolute inset-0 z-[19] flex items-center justify-center"
                >
                  <div className="h-9 w-9 rounded-full border-2 border-white/20 border-t-[#7c9ff5] animate-spin" />
                </div>
              )}

              {/* Start button while the first line waits for a user gesture (the browser blocked
                  autoplay); the window-level gesture listener does the starting, this only swallows
                  the click */}
              {awaitingStart && firstTurnReady && !scenarioLoadingSlug && (
                <button
                  id="stageStart"
                  type="button"
                  aria-label="Start playback"
                  onClick={(e) => e.stopPropagation()}
                  className="group absolute inset-0 z-[25] flex flex-col items-center justify-center gap-3 bg-black/35 cursor-pointer"
                >
                  <span className="flex h-16 w-16 items-center justify-center rounded-full border border-white/30 bg-black/45 text-white/90 backdrop-blur-sm transition-colors group-hover:bg-black/65 group-hover:text-white">
                    <Play className="ml-1 h-7 w-7 fill-current" />
                  </span>
                  <span className="rounded-full bg-black/55 px-3 py-1 text-[13px] font-medium text-white/85">
                    Click to start with sound
                  </span>
                </button>
              )}

              {/* Cleista top-center loading status pill (#stageJpLoading) */}
              {visibleStatusPill && (
                <div
                  id="stageJpLoading"
                  role="status"
                  aria-live="polite"
                  className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-30 rounded-full bg-black/55 border border-white/20 backdrop-blur-md px-3.5 py-1 text-[13px] font-medium text-[#f1f3f4] shadow-lg whitespace-nowrap"
                >
                  {visibleStatusPill}
                </div>
              )}

              {/* Floating White Pill Controls on Stage Canvas (exact pjsk.cleista.cc layout) */}
              <div className="absolute top-3.5 inset-x-4 z-20 flex items-center justify-between gap-2 pointer-events-none">
                {/* Top-Left White Back Pill */}
                <button
                  type="button"
                  aria-label={`Back to ${scenario.episode.seriesTitleEn}`}
                  aria-expanded={sidebarOpen}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isFullscreen) {
                      exitFullscreenIfActive();
                    }
                    toggleSidebar();
                  }}
                  className="pointer-events-auto h-9 px-5 rounded-full bg-white/95 hover:bg-white text-slate-900 shadow-lg flex items-center justify-center transition"
                  title="Episodes list"
                >
                  <ArrowLeft className="w-4 h-4 stroke-[2.2]" />
                </button>

                {/* Top-Right White Floating Controls: Camera Mode, Subtitles, Autoplay, Reader Settings, Fullscreen */}
                <div className="pointer-events-auto flex items-center gap-2">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSettings((s) => ({
                        ...s,
                        cameraMode: s.cameraMode === "adv" ? "orbit" : "adv",
                      }));
                    }}
                    className={`h-9 px-3 rounded-full text-xs font-semibold shadow-lg flex items-center gap-1.5 transition ${
                      settings.cameraMode === "orbit"
                        ? "bg-amber-400 text-slate-950"
                        : "bg-white/95 hover:bg-white text-slate-900"
                    }`}
                    title="Switch between Scripted ADV Camera and Free 3D Orbit Camera"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">
                      {settings.cameraMode === "adv" ? "ADV Cam" : "3D Orbit"}
                    </span>
                  </button>

                  <button
                    type="button"
                    aria-label="Bookmark this line"
                    aria-pressed={lineBookmarked}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleBookmark(currentTurn);
                    }}
                    className={`h-9 w-9 rounded-full shadow-lg flex items-center justify-center transition ${
                      lineBookmarked
                        ? "bg-[#7c9ff5] text-slate-950"
                        : "bg-white/95 hover:bg-white text-slate-900"
                    }`}
                    title={lineBookmarked ? "Remove bookmark (B)" : "Bookmark this line (B)"}
                  >
                    {lineBookmarked ? (
                      <BookmarkCheck className="w-4 h-4" />
                    ) : (
                      <BookmarkIcon className="w-4 h-4" />
                    )}
                  </button>

                  <button
                    type="button"
                    aria-label="Subtitles"
                    aria-pressed={settings.showSubtitles}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleSubtitles();
                    }}
                    className={`h-9 w-9 rounded-full shadow-lg flex items-center justify-center transition ${
                      settings.showSubtitles
                        ? "bg-white/95 hover:bg-white text-slate-900"
                        : "bg-amber-400 text-slate-950"
                    }`}
                    title={
                      settings.showSubtitles
                        ? "Hide subtitles for clean screenshots (C)"
                        : "Show subtitles (C)"
                    }
                  >
                    {settings.showSubtitles ? (
                      <Captions className="w-4 h-4" />
                    ) : (
                      <CaptionsOff className="w-4 h-4" />
                    )}
                  </button>

                  <button
                    type="button"
                    aria-label="Autoplay"
                    aria-pressed={autoPlay}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleAutoPlay();
                    }}
                    className={`h-9 w-9 rounded-full shadow-lg flex items-center justify-center transition ${
                      autoPlay
                        ? "bg-[#7c9ff5] text-slate-950"
                        : "bg-white/95 hover:bg-white text-slate-900"
                    }`}
                    title="Autoplay"
                  >
                    {autoPlay ? (
                      <Pause className="w-4 h-4 fill-current" />
                    ) : (
                      <Play className="w-4 h-4 fill-current ml-0.5" />
                    )}
                  </button>

                  <button
                    id="settingsToggleBtn"
                    type="button"
                    aria-label="Reader settings"
                    aria-expanded={settingsOpen}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSettingsOpen((v) => !v);
                    }}
                    className={`h-9 w-9 rounded-full shadow-lg flex items-center justify-center transition ${
                      settingsOpen
                        ? "bg-[#7c9ff5] text-slate-950"
                        : "bg-white/95 hover:bg-white text-slate-900"
                    }`}
                    title="Reader settings"
                  >
                    <Settings className="w-4 h-4" />
                  </button>

                  <button
                    id="fullscreenBtn"
                    type="button"
                    aria-label="Toggle fullscreen"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFullscreen();
                    }}
                    className="h-9 px-4 rounded-full bg-white/95 hover:bg-white text-slate-900 shadow-lg flex items-center justify-center transition"
                    title="Toggle fullscreen"
                  >
                    {isFullscreen ? (
                      <Minimize2 className="w-4 h-4" />
                    ) : (
                      <Maximize2 className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              {/* Cleista Fullscreen-Only Left/Right Vertical-Center Prev/Next Buttons (#stagePrev / #stageNext) */}
              {isFullscreen && (
                <>
                  <button
                    id="stagePrev"
                    type="button"
                    aria-label="Previous line"
                    disabled={currentTurnIndex === 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      handlePrev();
                    }}
                    className="cleista-stage-nav-btn cleista-stage-nav-prev"
                    title="Previous line"
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                  <button
                    id="stageNext"
                    type="button"
                    aria-label="Next line"
                    disabled={!stageReady || currentTurnIndex >= scenario.turns.length - 1}
                    aria-busy={!stageReady}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleNext();
                    }}
                    className="cleista-stage-nav-btn cleista-stage-nav-next"
                    title={stageReady ? "Next line" : "Loading this line's stage…"}
                  >
                    <ChevronRight className="w-5 h-5" />
                  </button>
                </>
              )}

              {/* Cleista On-Stage Floating Settings Popover in Fullscreen (#stageSettingsPanel) */}
              {isFullscreen && settingsOpen && (
                <div
                  id="stageSettingsPanel"
                  role="dialog"
                  aria-label="Reader settings"
                  onClick={(e) => e.stopPropagation()}
                  className="absolute top-14 right-4 z-30 max-w-[min(540px,calc(100%-2rem))] max-h-[calc(100%-4.5rem)] overflow-y-auto rounded-2xl border border-white/20 bg-black/75 backdrop-blur-xl p-4 text-xs text-slate-200 shadow-2xl space-y-3.5"
                >
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
                    <div className="flex items-center gap-2">
                      <span className="text-slate-300">Text speed:</span>
                      <input
                        type="range"
                        aria-label="Text reveal speed (1x to 5x)"
                        min={1}
                        max={5}
                        step={1}
                        value={settings.textSpeed}
                        onChange={(e) =>
                          setSettings((s) => ({
                            ...s,
                            textSpeed: parseInt(e.target.value, 10),
                          }))
                        }
                        className="w-24 accent-[#58a6ff]"
                      />
                      <span className="font-semibold text-white w-6">{settings.textSpeed}x</span>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-slate-300">Second language:</span>
                      <select
                        aria-label="Second language:"
                        value={settings.showSecondaryLanguage ? "jp" : "off"}
                        onChange={(e) =>
                          setSettings((s) => ({
                            ...s,
                            showSecondaryLanguage: e.target.value === "jp",
                          }))
                        }
                        className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1 text-slate-100"
                      >
                        <option value="off">Off</option>
                        <option value="jp">日本語 (JP)</option>
                      </select>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-slate-300">Translation:</span>
                      <select
                        aria-label="Translation source:"
                        value={settings.primaryTranslationId}
                        onChange={(e) => selectTranslation(e.target.value)}
                        className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1 text-slate-100"
                      >
                        {scenario.translationSources.map((src) => (
                          <option key={src.id} value={src.id}>
                            {src.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settings.showSubtitles}
                        onChange={(e) =>
                          setSettings((s) => ({ ...s, showSubtitles: e.target.checked }))
                        }
                        className="accent-[#58a6ff] h-4 w-4 rounded"
                      />
                      <span>Show subtitles</span>
                    </label>

                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settings.showFurigana}
                        onChange={(e) =>
                          setSettings((s) => ({ ...s, showFurigana: e.target.checked }))
                        }
                        className="accent-[#58a6ff] h-4 w-4 rounded"
                      />
                      <span>Show Furigana</span>
                    </label>

                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={settings.enable3DStage}
                        onChange={(e) =>
                          setSettings((s) => ({ ...s, enable3DStage: e.target.checked }))
                        }
                        className="accent-[#58a6ff] h-4 w-4 rounded"
                      />
                      <span>3D characters</span>
                    </label>

                    <div className="flex items-center gap-2">
                      <span className="text-slate-300">3D resolution:</span>
                      <select
                        aria-label="3D resolution:"
                        value={settings.stageResolution}
                        onChange={(e) =>
                          setSettings((s) => ({
                            ...s,
                            stageResolution: e.target.value as StageResolution,
                          }))
                        }
                        className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1 text-slate-100"
                      >
                        <option value="auto">Auto</option>
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                        <option value="ultra">Ultra</option>
                      </select>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setSettingsOpen(false); // the panel opens where this popover is
                        setDiagnosticsOpen(true);
                      }}
                      className="inline-flex items-center gap-2 text-slate-300 hover:text-white"
                      title="Why playback is slow on this device: frame timings, GPU, memory (G)"
                    >
                      <Gauge className="h-4 w-4" />
                      Performance &amp; diagnostics
                    </button>
                  </div>
                </div>
              )}

              {/* Optional Stage Debug Info Overlay (toggled in Reading Settings) */}
              {settings.showDebugInfo && (
                <div className="absolute top-14 left-4 z-20 rounded-xl bg-slate-950/85 border border-slate-700/80 px-3 py-2 text-[11px] font-mono text-slate-200 backdrop-blur-md pointer-events-none space-y-0.5 max-w-md">
                  <div>
                    Script: <span className="text-amber-300">{scenario.scriptId}</span> · Line{" "}
                    {currentTurn.lineNumber}/{scenario.totalTurns} (script L
                    {currentTurn.scriptLineNum})
                  </div>
                  <div>
                    BG:{" "}
                    <span className="text-sky-300">
                      {currentTurn.stateBefore.background.bgId || "none"}
                    </span>{" "}
                    ({currentTurn.stateBefore.background.comment || "—"})
                  </div>
                  <div>
                    BGM:{" "}
                    <span className="text-emerald-300">
                      {currentTurn.stateBefore.audio.bgmTitle || "none"}
                    </span>{" "}
                    · Cam: [{currentTurn.stateBefore.camera.position.join(", ")}]
                  </div>
                  {currentTurn.voiceId && (
                    <div>
                      Voice: <span className="text-purple-300">{currentTurn.voiceId}</span> (
                      {currentTurn.voiceStartSec.toFixed(2)}s–
                      {currentTurn.voiceEndSec !== null
                        ? `${currentTurn.voiceEndSec.toFixed(2)}s`
                        : "end"}
                      )
                    </div>
                  )}
                  {activeCast.map((c) => (
                    <div key={c.name} className="text-slate-300">
                      {c.nameEn}: {c.costumeId} · {c.emotion} · {c.motionId} ({c.motionDescription})
                    </div>
                  ))}
                </div>
              )}

              {/* Frameless Text-Stroke Bilingual Subtitle Overlay on Stage (exact pjsk.cleista.cc container-query scaling) */}
              {settings.showSubtitles && (
                <div
                  onClick={handleStageOrKeyAdvance}
                  style={{
                    visibility:
                      !firstTurnReady || (!stageReady && lastTurnNavKindRef.current === "seek")
                        ? "hidden"
                        : "visible",
                  }}
                  className="cleista-dialogue-overlay z-20 bg-gradient-to-t from-slate-950/75 via-slate-950/35 to-transparent cursor-pointer"
                >
                  <div
                    className={`cleista-dialogue-grid ${
                      showDualCanvasSubtitles && settings.subtitleLayout === "side-by-side"
                        ? "is-dual"
                        : ""
                    }`}
                  >
                    {/* Left: Primary Language (Translation) with Speaker Underline Accent */}
                    <div>
                      {(activeTranslation.speaker || currentTurn.speakerEn) && (
                        <div>
                          <span className="cleista-speaker-text inline-block font-bold text-white cleista-speaker-stroke">
                            {activeTranslation.speaker || currentTurn.speakerEn}
                          </span>
                          <div
                            className="cleista-speaker-underline shadow-sm"
                            style={{
                              backgroundColor: currentTurn.characterColor || "#94a3b8",
                            }}
                          />
                        </div>
                      )}
                      <p className="cleista-line-text font-semibold text-white whitespace-pre-wrap cleista-stroke">
                        {activeTranslation.text.slice(0, revealedChars)}
                      </p>
                    </div>

                    {/* Right: Second Language (Japanese) with Ruby Furigana & Interactive Word Lookup */}
                    {showDualCanvasSubtitles && (
                      <div className="font-jp">
                        {currentTurn.speakerJp && (
                          <div>
                            <span className="cleista-speaker-text inline-block font-bold text-white cleista-speaker-stroke">
                              {currentTurn.speakerJp}
                            </span>
                            <div
                              className="cleista-speaker-underline shadow-sm"
                              style={{
                                backgroundColor: currentTurn.characterColor || "#94a3b8",
                              }}
                            />
                          </div>
                        )}
                        <JapaneseLookupText
                          tokens={currentTurn.tokensJp}
                          text={currentTurn.textJp}
                          lexicon={scenario.lexicon ?? {}}
                          tags={scenario.lexTags ?? {}}
                          showFurigana={settings.showFurigana}
                          maxChars={revealedChars}
                          className="cleista-line-text block font-semibold text-white cleista-stroke"
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 2. Cleista Middle Transport Bar */}
            <div className="px-1 py-1 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  aria-label="Previous line"
                  onClick={handlePrev}
                  disabled={currentTurnIndex === 0}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] px-5 py-2 text-xs sm:text-sm font-semibold text-slate-200 disabled:opacity-40 transition"
                >
                  <ChevronLeft className="w-4 h-4" /> Prev
                </button>

                <button
                  type="button"
                  aria-label="Next line"
                  onClick={handleNext}
                  disabled={!stageReady || currentTurnIndex >= scenario.turns.length - 1}
                  aria-busy={!stageReady}
                  title={stageReady ? undefined : "Loading this line's stage…"}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#7c9ff5] hover:bg-[#91b0fa] px-6 py-2 text-xs sm:text-sm font-bold text-slate-950 shadow-[0_0_22px_rgba(124,159,245,0.45)] disabled:opacity-40 transition"
                >
                  <ChevronRight className="w-4 h-4 stroke-[2.5]" /> Next
                </button>

                <button
                  type="button"
                  onClick={toggleAutoPlay}
                  aria-pressed={autoPlay}
                  className={`inline-flex items-center gap-2 rounded-full border px-5 py-2 text-xs sm:text-sm font-semibold transition ${
                    autoPlay
                      ? "border-[#7c9ff5] bg-[#7c9ff5]/20 text-[#b8ccff] shadow-[0_0_16px_rgba(124,159,245,0.3)]"
                      : "border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] text-slate-200"
                  }`}
                >
                  {autoPlay ? (
                    <Pause className="w-3.5 h-3.5 fill-current" />
                  ) : (
                    <Play className="w-3.5 h-3.5 fill-current" />
                  )}
                  Auto
                </button>

                <button
                  type="button"
                  onClick={() => AudioMixer.replayVoice()}
                  disabled={!currentTurn.voiceUrl}
                  className="inline-flex items-center gap-2 rounded-full border border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] px-5 py-2 text-xs sm:text-sm font-semibold text-slate-200 disabled:opacity-40 transition"
                  title="Replay current character voice line"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> Voice
                </button>

                <button
                  type="button"
                  aria-pressed={lineBookmarked}
                  onClick={() => toggleBookmark(currentTurn)}
                  className={`inline-flex items-center gap-2 rounded-full border px-4 py-2 text-xs sm:text-sm font-semibold transition ${
                    lineBookmarked
                      ? "border-[#7c9ff5] bg-[#7c9ff5]/20 text-[#b8ccff]"
                      : "border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] text-slate-200"
                  }`}
                  title={lineBookmarked ? "Remove bookmark (B)" : "Bookmark this line (B)"}
                >
                  {lineBookmarked ? (
                    <BookmarkCheck className="w-3.5 h-3.5" />
                  ) : (
                    <BookmarkIcon className="w-3.5 h-3.5" />
                  )}
                  {lineBookmarked ? "Bookmarked" : "Bookmark"}
                </button>

                <button
                  type="button"
                  aria-label="Subtitles"
                  aria-pressed={settings.showSubtitles}
                  onClick={toggleSubtitles}
                  className={`inline-flex items-center gap-2 rounded-full border px-4 py-2 text-xs sm:text-sm font-semibold transition ${
                    settings.showSubtitles
                      ? "border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] text-slate-200"
                      : "border-amber-400/60 bg-amber-400/15 text-amber-200"
                  }`}
                  title={
                    settings.showSubtitles
                      ? "Hide stage subtitles for clean screenshots (C)"
                      : "Show stage subtitles (C)"
                  }
                >
                  {settings.showSubtitles ? (
                    <Captions className="w-3.5 h-3.5" />
                  ) : (
                    <CaptionsOff className="w-3.5 h-3.5" />
                  )}
                  Subtitles
                </button>
              </div>

              {/* Story Progress Slider + Stacked Line Counter & Remaining Time + Reading Settings Toggle */}
              <div className="flex-1 min-w-[200px] flex items-center justify-end gap-3.5">
                <input
                  type="range"
                  aria-label="Story progress (drag to jump to line)"
                  min={0}
                  max={scenario.turns.length - 1}
                  value={currentTurnIndex}
                  onChange={(e) => goToTurn(parseInt(e.target.value, 10))}
                  className="flex-1 max-w-xs accent-[#58a6ff] cursor-pointer"
                />

                <div className="text-right leading-tight shrink-0 tabular-nums">
                  <div className="text-xs sm:text-sm font-bold text-slate-100">
                    {currentTurn.lineNumber} / {scenario.totalTurns}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {formatMmSs(remainingSec)} left
                  </div>
                </div>

                <button
                  type="button"
                  aria-label="Reading settings"
                  aria-expanded={settingsOpen}
                  onClick={() => setSettingsOpen((v) => !v)}
                  className={`h-10 w-10 rounded-xl border flex items-center justify-center shrink-0 transition ${
                    settingsOpen
                      ? "border-[#7c9ff5] bg-[#162338] text-[#9db8ff] shadow-[0_0_16px_rgba(124,159,245,0.4)]"
                      : "border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] text-slate-300"
                  }`}
                  title="Reading settings"
                >
                  <SlidersHorizontal className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* 3. Inline Collapsible Reading Settings Panel (exact pjsk.cleista.cc drawer style) */}
            {settingsOpen && (
              <div className="rounded-2xl border border-slate-800/90 bg-[#0c1420] p-4 sm:p-5 text-xs text-slate-300 shadow-xl space-y-4">
                {/* Row 1: Text speed, Second language, Translation source */}
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                  <div
                    className="flex items-center gap-2.5"
                    title="How fast dialogue text types out. 1x matches the game, higher is faster."
                  >
                    <span className="text-slate-400">Text speed:</span>
                    <input
                      type="range"
                      aria-label="Text reveal speed (1x to 5x)"
                      min={1}
                      max={5}
                      step={1}
                      value={settings.textSpeed}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          textSpeed: parseInt(e.target.value, 10),
                        }))
                      }
                      className="w-28 accent-[#58a6ff]"
                    />
                    <span className="font-semibold text-slate-200 w-6">
                      {settings.textSpeed}x
                    </span>
                  </div>

                  <div
                    className="flex items-center gap-2"
                    title="Show a second language alongside the primary text."
                  >
                    <span className="text-slate-400">Second language:</span>
                    <select
                      aria-label="Second language:"
                      value={settings.showSecondaryLanguage ? "jp" : "off"}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          showSecondaryLanguage: e.target.value === "jp",
                        }))
                      }
                      className="rounded-lg border border-slate-700/80 bg-[#111b2a] px-2.5 py-1.5 text-slate-100 font-medium"
                    >
                      <option value="off">Off</option>
                      <option value="jp">日本語 (JP)</option>
                    </select>
                  </div>

                  <div
                    className="flex items-center gap-2"
                    title="Select which community or curated translation source to display."
                  >
                    <span className="text-slate-400">Translation source:</span>
                    <select
                      aria-label="Translation source:"
                      value={settings.primaryTranslationId}
                      onChange={(e) => selectTranslation(e.target.value)}
                      className="rounded-lg border border-slate-700/80 bg-[#111b2a] px-2.5 py-1.5 text-slate-100 font-medium"
                    >
                      {scenario.translationSources.map((src) => (
                        <option key={src.id} value={src.id}>
                          {src.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Row 2: Subtitles, Furigana, Hide Primary Language, Prefetch, 3D Characters & Resolution */}
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.showSubtitles}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, showSubtitles: e.target.checked }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>Show subtitles on stage</span>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.showFurigana}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, showFurigana: e.target.checked }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>Show Furigana (Ruby)</span>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.hidePrimaryWhenTranslated}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          hidePrimaryWhenTranslated: e.target.checked,
                        }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>Hide Second Language on stage</span>
                  </label>

                  <div
                    className="flex items-center gap-2"
                    title="How far ahead the reader warms upcoming 3D models, motions, backgrounds, and voice/BGM/SE assets from the episode manifest."
                  >
                    <span className="text-slate-400">Prefetch:</span>
                    <select
                      aria-label="Prefetch:"
                      value={settings.prefetchMode}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          prefetchMode: e.target.value as PrefetchMode,
                        }))
                      }
                      className="rounded-lg border border-slate-700/80 bg-[#111b2a] px-2.5 py-1.5 text-slate-100 font-medium"
                    >
                      <option value="off">Off</option>
                      <option value="next1">Next 1</option>
                      <option value="next5">Next 5</option>
                      <option value="all">All scenes</option>
                    </select>
                    {preloadProgress.total > 0 && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium tabular-nums ${
                          preloadProgress.tier === "done"
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                            : "border-sky-500/30 bg-sky-500/10 text-sky-300"
                        }`}
                        title="Background preloader status from episode assetManifest"
                      >
                        {preloadProgress.tier === "done"
                          ? `${preloadProgress.loaded}/${preloadProgress.total} ready`
                          : `Warming ${preloadProgress.loaded}/${preloadProgress.total}`}
                      </span>
                    )}
                  </div>

                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.enable3DStage}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, enable3DStage: e.target.checked }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>3D characters</span>
                  </label>

                  <div className="flex items-center gap-2">
                    <span className="text-slate-400">3D resolution:</span>
                    <select
                      aria-label="3D resolution:"
                      value={settings.stageResolution}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          stageResolution: e.target.value as StageResolution,
                        }))
                      }
                      className="rounded-lg border border-slate-700/80 bg-[#111b2a] px-2.5 py-1.5 text-slate-100 font-medium"
                    >
                      <option value="auto">Auto (match screen)</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="ultra">Ultra</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    onClick={() => setDiagnosticsOpen((o) => !o)}
                    className="inline-flex items-center gap-1.5 text-slate-400 hover:text-white"
                    title="Why playback is slow on this device: frame timings, GPU, memory (G)"
                  >
                    <Gauge className="h-4 w-4" />
                    Performance &amp; diagnostics
                  </button>
                </div>

                {/* Row 3: Pause when tab hidden, Remove rounded corners, Debug info, Auto delay */}
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                  <label
                    className="inline-flex items-center gap-2 cursor-pointer"
                    title="Pause BGM, voice, and auto-advance when this tab is hidden, resume when you come back"
                  >
                    <input
                      type="checkbox"
                      checked={settings.pauseWhenHidden}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, pauseWhenHidden: e.target.checked }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>Pause when tab hidden</span>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.removeRoundedCorners}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          removeRoundedCorners: e.target.checked,
                        }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>Remove rounded corners</span>
                  </label>

                  <label
                    className="inline-flex items-center gap-2 cursor-pointer"
                    title="Show Scenario/BGM/BG/Cast debug badges on the stage"
                  >
                    <input
                      type="checkbox"
                      checked={settings.showDebugInfo}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, showDebugInfo: e.target.checked }))
                      }
                      className="accent-[#58a6ff] h-4 w-4 rounded"
                    />
                    <span>Debug info</span>
                  </label>

                  <div className="flex items-center gap-2">
                    <span className="text-slate-400">Auto pause:</span>
                    <input
                      type="range"
                      min={0.2}
                      max={3}
                      step={0.1}
                      value={settings.autoPlayDelaySec}
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          autoPlayDelaySec: parseFloat(e.target.value),
                        }))
                      }
                      className="w-20 accent-[#58a6ff]"
                    />
                    <span className="font-mono text-slate-200">
                      {settings.autoPlayDelaySec.toFixed(1)}s
                    </span>
                  </div>

                  <ReloadLatestFilesButton
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111b2a] px-2.5 py-1.5 font-medium text-slate-100 hover:bg-[#16233a]"
                    iconSize={14}
                  />
                </div>

                {/* Attribution Footer inside Settings Drawer */}
                <div className="pt-2 border-t border-slate-800/80 text-[11px] italic text-slate-400 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Japanese dictionary data from the{" "}
                    <a
                      href="https://www.edrdg.org/wiki/index.php/Main_Page"
                      target="_blank"
                      rel="noreferrer"
                      className="underline hover:text-slate-200"
                    >
                      EDRDG
                    </a>{" "}
                    JMdict / JMnedict project, used under{" "}
                    <a
                      href="https://creativecommons.org/licenses/by-sa/4.0/"
                      target="_blank"
                      rel="noreferrer"
                      className="underline hover:text-slate-200"
                    >
                      CC BY-SA 4.0
                    </a>
                    .
                  </span>
                  <button
                    type="button"
                    onClick={() => setCreditsOpen(true)}
                    className="not-italic font-medium text-[#9db8ff] hover:underline"
                  >
                    View all translation & asset credits →
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Right / Bottom Script Column */}
          <section
            aria-label="Interactive Bilingual Script"
            className={
              twoColPageLayout
                ? "xl:col-span-5 flex flex-col gap-2.5"
                : "flex flex-col gap-2.5 mt-1"
            }
          >
            {/* Cleista Script Header Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-3">
                <h2 className="text-lg font-bold text-white tracking-tight">Script</h2>
                <button
                  type="button"
                  onClick={() => setCreditsOpen(true)}
                  className="rounded-full border border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] px-4 py-1.5 text-xs font-semibold text-slate-200 transition"
                >
                  Credits & Sources
                </button>
                {activeTlSource && (
                  <span className="hidden sm:inline text-xs text-slate-400">
                    TL:{" "}
                    {activeTlSource.url ? (
                      <a
                        href={activeTlSource.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[#9db8ff] hover:underline inline-flex items-center gap-1"
                      >
                        {activeTlSource.attribution} <ExternalLink className="w-3 h-3" />
                      </a>
                    ) : (
                      <span className="text-slate-300">{activeTlSource.attribution}</span>
                    )}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {(searchQuery || speakerFilter !== "ALL") && (
                  <span className="text-xs text-[#9db8ff]">
                    Showing {filteredTurns.length} of {scenario.totalTurns} lines
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setTwoColTranscript((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-[#0f1724] hover:bg-[#172234] px-3 py-1 text-xs font-medium text-slate-300 transition"
                >
                  <Columns className="w-3.5 h-3.5 text-[#7c9ff5]" />
                  <span>{twoColTranscript ? "2-Col Script" : "1-Col Script"}</span>
                </button>
              </div>
            </div>

            {/* Script Listbox Container */}
            <div
              ref={scriptListRef}
              role="listbox"
              aria-label="Script"
              className={`rounded-2xl border border-slate-800/90 bg-[#0c131f] overflow-y-auto divide-y divide-slate-800/50 shadow-xl ${
                twoColPageLayout ? "max-h-[78vh]" : "max-h-[48vh]"
              }`}
            >
              {filteredTurns.map((t) => {
                const isActive = t.index === currentTurn.index;
                const tl =
                  t.translations[settings.primaryTranslationId] ||
                  Object.values(t.translations)[0] || {
                    speaker: t.speakerEn,
                    text: "",
                  };
                const prevTurn = t.index > 0 ? scenario.turns[t.index - 1] : null;
                const sceneChanged =
                  !prevTurn ||
                  prevTurn.stateBefore.background.bgId !==
                    t.stateBefore.background.bgId ||
                  prevTurn.stateBefore.background.comment !==
                    t.stateBefore.background.comment;
                const sceneCommentJp = t.stateBefore.background.comment;
                const sceneCommentEn = translateSceneComment(sceneCommentJp);

                return (
                  <React.Fragment key={t.index}>
                    {/* Bilingual Scene Change Header (✦ Location EN | ✦ Location JP) */}
                    {sceneChanged && sceneCommentJp && (
                      <div
                        role="option"
                        aria-selected={false}
                        onClick={() => goToTurn(t.index)}
                        className={`bg-[#0e1726]/90 px-4 py-2.5 text-xs text-slate-400 cursor-pointer hover:bg-slate-800/40 grid gap-3 ${
                          twoColTranscript ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1"
                        }`}
                      >
                        <div className="flex items-center gap-2 font-medium text-slate-300">
                          <Sparkles className="w-3.5 h-3.5 text-[#7c9ff5] shrink-0" />
                          <span>{sceneCommentEn}</span>
                        </div>
                        {twoColTranscript && (
                          <div className="flex items-center justify-between gap-2 md:pl-3 font-jp text-slate-300">
                            <span className="inline-flex items-center gap-2">
                              <Sparkles className="w-3.5 h-3.5 text-[#7c9ff5] shrink-0" />
                              {sceneCommentJp}
                            </span>
                            {t.stateBefore.audio.bgmTitle && (
                              <span className="text-[11px] text-slate-400">
                                ♪ {t.stateBefore.audio.bgmTitle}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Dialogue Row */}
                    <div
                      ref={isActive ? activeRowRef : null}
                      role="option"
                      aria-selected={isActive}
                      onClick={() => goToTurn(t.index)}
                      className={`group/row px-4 py-3.5 cursor-pointer transition flex items-start gap-3.5 ${
                        isActive
                          ? "bg-[#7c9ff5]/15 border-l-4 border-l-[#7c9ff5]"
                          : "hover:bg-slate-800/35"
                      }`}
                    >
                      {/* Character Avatar */}
                      <div className="flex items-center gap-2 shrink-0 pt-0.5">
                        {t.iconUrl ? (
                          <img
                            src={t.iconUrl}
                            alt={t.speakerEn}
                            className="w-10 h-10 rounded-full object-cover border border-slate-700/80 bg-slate-800"
                          />
                        ) : (
                          <div className="w-10 h-10 rounded-full bg-slate-800/80 border border-slate-700 flex items-center justify-center text-xs font-bold text-slate-400">
                            #{t.lineNumber}
                          </div>
                        )}
                      </div>

                      {/* Dual-Column or Single-Column Dialogue Text */}
                      <div
                        className={`flex-1 min-w-0 grid gap-3 ${
                          twoColTranscript ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1"
                        }`}
                      >
                        {/* Left: Translated Column */}
                        <div>
                          <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                            <span
                              className="text-xs font-bold"
                              style={{ color: t.characterColor || "#94a3b8" }}
                            >
                              {tl.speaker || t.speakerEn || "Narration"}
                            </span>
                            {t.voiceTotalParts > 1 && (
                              <span
                                className="rounded-full bg-[#7c9ff5]/15 border border-[#7c9ff5]/30 px-2 py-0.2 text-[10px] text-[#9db8ff] font-mono"
                                title={`Shared voice clip ${t.voiceId} (${t.voiceStartSec.toFixed(
                                  2
                                )}s – ${
                                  t.voiceEndSec !== null
                                    ? `${t.voiceEndSec.toFixed(2)}s`
                                    : "end"
                                })`}
                              >
                                Voice {t.voicePart}/{t.voiceTotalParts}
                              </span>
                            )}
                          </div>
                          <p className="text-sm text-slate-200 whitespace-pre-wrap leading-relaxed">
                            {tl.text}
                          </p>
                        </div>

                        {/* Right: Official Japanese Column */}
                        <div className="font-jp border-t md:border-t-0 md:border-l border-slate-800/70 pt-2 md:pt-0 md:pl-3">
                          <div className="flex items-center justify-between gap-2 mb-0.5">
                            <span
                              className="text-xs font-bold"
                              style={{ color: t.characterColor || "#94a3b8" }}
                            >
                              {t.speakerJp || "ナレーション"}
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                                #{t.lineNumber} · {formatMmSs(t.timestampSec)}
                              </span>
                              <button
                                type="button"
                                aria-label={turnBookmarks.has(t.index) ? `Remove bookmark on line ${t.lineNumber}` : `Bookmark line ${t.lineNumber}`}
                                aria-pressed={turnBookmarks.has(t.index)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleBookmark(t);
                                }}
                                className={`rounded p-0.5 transition focus:opacity-100 ${
                                  turnBookmarks.has(t.index)
                                    ? "text-[#9db8ff]"
                                    : // hidden until the row is hovered, and not clickable while hidden (a
                                      // tap on a touch screen goes to the row)
                                      "text-slate-500 opacity-0 pointer-events-none group-hover/row:opacity-100 group-hover/row:pointer-events-auto hover:text-[#9db8ff]"
                                }`}
                                title={turnBookmarks.has(t.index) ? "Remove bookmark" : "Bookmark this line"}
                              >
                                {turnBookmarks.has(t.index) ? (
                                  <BookmarkCheck className="w-3.5 h-3.5" />
                                ) : (
                                  <BookmarkIcon className="w-3.5 h-3.5" />
                                )}
                              </button>
                            </span>
                          </div>
                          <JapaneseLookupText
                            tokens={t.tokensJp}
                            text={t.textJp}
                            lexicon={scenario.lexicon ?? {}}
                            tags={scenario.lexTags ?? {}}
                            showFurigana={settings.showFurigana}
                            hoverDelayMs={220}
                            clickToPin={true}
                            className="text-sm text-slate-200"
                          />
                        </div>
                      </div>
                    </div>
                  </React.Fragment>
                );
              })}

              {/* Episode Navigation Footer inside Script Listbox */}
              {(prevEpisode || nextEpisode) && (
                <div className="bg-[#0e1726] p-4 flex flex-wrap items-center justify-between gap-3">
                  {prevEpisode ? (
                    <button
                      type="button"
                      onClick={() => setActiveScriptId(prevEpisode.scriptId)}
                      className="rounded-xl border border-slate-700/80 bg-[#131f33] hover:bg-[#1a2942] px-4 py-2.5 text-left text-xs transition"
                    >
                      <div className="text-slate-400">← Previous Part</div>
                      <div className="font-semibold text-slate-100 mt-0.5">
                        {prevEpisode.seriesTitleEn} · {prevEpisode.partTitleEn}
                      </div>
                    </button>
                  ) : (
                    <div />
                  )}
                  {nextEpisode && (
                    <button
                      type="button"
                      onClick={() => setActiveScriptId(nextEpisode.scriptId)}
                      className="rounded-xl border border-[#7c9ff5]/50 bg-[#7c9ff5]/15 hover:bg-[#7c9ff5]/25 px-4 py-2.5 text-right text-xs transition ml-auto"
                    >
                      <div className="text-[#9db8ff]">Next Part →</div>
                      <div className="font-semibold text-white mt-0.5">
                        {nextEpisode.seriesTitleEn} · {nextEpisode.partTitleEn}
                      </div>
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </main>

      {bookmarksOpen && (
        <BookmarksPanel
          library={library}
          catalog={catalog}
          onOpen={openLine}
          onClose={() => setBookmarksOpen(false)}
        />
      )}

      {creditsOpen && (
        <CreditsPanel
          translationSources={scenario.translationSources}
          episodeTitle={`${scenario.episode.seriesTitleEn} · ${scenario.episode.partTitleJp}`}
          onClose={() => setCreditsOpen(false)}
        />
      )}
    </div>
  );
}
