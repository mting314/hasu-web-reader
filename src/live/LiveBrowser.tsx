import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Activity, ArrowDownWideNarrow, ArrowUpNarrowWide, CircleHelp, Clock, Film, Filter, Lock, Play, X } from "lucide-react";
import { assetUrl, dataUrl } from "../remoteAssets";
import { MEMBER_COLORS, MEMBER_NAMES_EN } from "./memberColors";

/**
 * Fes×LIVE browser modelled on the game's archive list (スクールアイドルコネクト → アーカイブ;
 * `Tecotec.SchoolConnectArchiveListPresenter` / `View` / `ViewModel` in the 5.1.0 dump):
 *  - a header row at the top of the scrolling list (`archiveHeaderNode`, row 0 of the LoopListView2)
 *    with the filter button (its icon shows whether a filter is set), the sort button (labelled with
 *    the sort field) and the ascending/descending toggle
 *  - the archives two to a row (`LiveArchiveRowItem`: left + right `LiveArchiveItem`); each cell shows
 *    the server's thumbnail (the date is part of the image: `SetRecordDay` blanks the day text), the
 *    name, which scrolls when too long (`TextAutoScroll`), and the playing time as hh:mm:ss / mm:ss
 *    (`SchoolText.ToTimeSpanString`). Tapping a cell enters the live.
 *  - the filter popup (`ArchiveFilterPopup`): live type, the With×MEETS AFTER (only selectable with
 *    With×MEETS chosen, as `UpdateAfterFilterInteractables` does) and, per member,
 *    unspecified / appearing / not appearing, with cancel / reset / OK, kept (`SaveDataStorage`).
 *    Ours on top: data rows (3D viewer, motion recording, video: 指定なし / あり / なし). The look follows
 *    the prefab: a gradient header, pill section labels, radio rings with a gradient dot.
 *    The game's sort popup (`ArchiveSortPopup`) isn't reproduced: of the server's two fields only
 *    the date applies here (the other is the player's own With Stars), so the button just shows it.
 *  - type tabs above the list (ours): the game shows Fes×LIVE and With×MEETS together under its
 *    ARCHIVES tab, with nothing on a cell to tell them apart, and splits them only in the popup's
 *    LIVE種類 row. The tabs set that same value.
 * The UI isn't in the asset bundles; it ships in the APK's data.unity3d: the screen is scene level28
 * (`SchoolIdolMeetUI`, sprites in sharedassets28), the popups are prefabs in resources.assets.
 * Data: public/data/live_index.json (scripts/build_live_index.py). Archives without an export in
 * the viewer are listed locked, the way the story selector shows parts the reader doesn't have.
 */

type Casting = 0 | 1 | 2; // FilterCharacterCasting: None, Casting, NotCasting
type LiveType = 0 | 1 | 2; // FilterLiveType: None, FesLive, WithMeets
type AfterExist = 0 | 1 | 2; // FilterAfterExist: None, AfterExist, AfterNothing
type Have = 0 | 1 | 2; // the data filters, laid out like FilterAfterExist: any, has it, lacks it

export interface LiveIndexEntry {
  archiveId: string | null;
  name: string;
  liveStart: string | null;
  playingTime: number;
  /** path under /assets/ */
  thumbnail: string | null;
  characters: number[];
  recording: "alst" | "mrs" | null;
  /** 1 Fes×LIVE, 2 With×MEETS (indexes built before With×MEETS were listed have Fes×LIVE only) */
  liveType?: 1 | 2;
  /** a With×MEETS with an AFTER (has_extra) */
  hasAfter?: boolean;
  /** the stream video is in our bucket's archive/hls/ (absent when the build couldn't list it) */
  video?: boolean;
  stage?: number;
  venue?: string;
  viewer?: { id: string; songs: number; members: number };
}

interface LiveIndexFile {
  filterableCharacters: { characterId: number; label: string }[];
  sortableFields: { key: string; label: string }[];
  lives: LiveIndexEntry[];
}

interface FilterState {
  liveType: LiveType;
  /** With×MEETS only (the game's other AFTER row, admission, is per player) */
  after: AfterExist;
  characters: Record<number, Casting>;
  /** ours (not in the game): what survives of an archive, each 指定なし / あり / なし like the AFTER row */
  viewer: Have;
  motion: Have;
  video: Have;
}

const STORAGE_KEY = "live-browser:list";

/** UI language, flipped with the header's EN / 日本語 button (archive names stay as the game wrote them). */
type Lang = "ja" | "en";
const LANG_KEY = "live-browser:lang";

const STRINGS = {
  ja: {
    archive: "アーカイブ",
    viewerCount: (n: number, total: number) => `${total}件中${n}件が3Dビューア対応`,
    count: (n: number) => `${n}件`,
    filter: "絞り込み",
    byDate: "日付順",
    sortTip: "日付順（もう一つの並び替え「With Star」はプレイヤーごとの値です）",
    newestFirst: "降順（新しい順）",
    oldestFirst: "昇順（古い順）",
    empty: "該当するアーカイブはありません。",
    loading: "読み込み中…",
    loadError: (e: string) => `アーカイブ一覧を読み込めませんでした: ${e}`,
    close: "閉じる",
    closeTip: "閉じる (Esc)",
    nowViewing: "視聴中",
    reset: "リセット",
    cancel: "キャンセル",
    ok: "OK",
    liveType: "LIVE種類",
    type: "種類",
    tabAll: "すべて",
    any: "指定なし",
    afterRow: "AFTER",
    afterYes: "あり",
    afterNo: "なし",
    afterTip: "With×MEETSを選ぶと絞り込めます",
    afterBadgeTip: "With×MEETS AFTERあり（3Dビューアでは録画に含まれています）",
    members: "出演メンバー",
    appears: "出演",
    absent: "非出演",
    dataSection: "データ",
    have: "あり",
    haveNot: "なし",
    dataViewer: "3Dビューア",
    dataMotion: "モーション",
    dataVideo: "映像",
    dataViewerTip: "3Dビューアで見られるか",
    dataMotionTip: "モーション記録（ALST・MRS）が残っているか。3Dビューア対応のものはすべてあり",
    dataVideoTip: "配信の映像が残っているか（不明なものはどちらにも入りません）",
    stage: (venue: string) => `ステージ: ${venue}`,
    badge: { viewer: "3D", motion: "モーションあり", video: "映像のみ", none: "視聴不可", unknown: "状況不明" },
    tipViewer: (songs: number, members: number) =>
      members === 0 ? "3Dビューア対応（3Dの出演なし・部屋と音声のみ）" : songs ? `3Dビューア対応（${songs}曲・${members}人）` : `3Dビューア対応（${members}人）`,
    tipMotion: (kind: string, video?: boolean) =>
      `3Dビューア未対応（${kind}のモーション記録あり${video ? "・映像あり" : ""}）`,
    tipVideo: "映像のみ（モーション記録なし）",
    tipNone: "視聴不可（モーション記録・映像なし）",
    tipUnknown: "3Dビューア未対応（モーション記録なし・映像の有無は不明）",
    dialog: "アーカイブ",
    switchLang: "EN",
    switchLangTip: "Switch to English",
    memberName: (_id: number, label: string) => label,
  },
  en: {
    archive: "Archive",
    viewerCount: (n: number, total: number) => `${n} of ${total} in the 3D choreo viewer`,
    count: (n: number) => `${n} ${n === 1 ? "live" : "lives"}`,
    filter: "Filter",
    byDate: "By date",
    sortTip: "By date (the game's other sort, With Stars, is each player's own)",
    newestFirst: "Newest first",
    oldestFirst: "Oldest first",
    empty: "No archives match.",
    loading: "Loading…",
    loadError: (e: string) => `Couldn't load the live list: ${e}`,
    close: "Close",
    closeTip: "Close (Esc)",
    nowViewing: "Now viewing",
    reset: "Reset",
    cancel: "Cancel",
    ok: "OK",
    liveType: "Live type",
    type: "Type",
    tabAll: "All",
    any: "Any",
    afterRow: "AFTER",
    afterYes: "Has one",
    afterNo: "None",
    afterTip: "Choose With×MEETS to filter by its AFTER",
    afterBadgeTip: "Has a With×MEETS AFTER (in the 3D viewer it's part of the recording)",
    members: "Members",
    appears: "Appears",
    absent: "Doesn't",
    dataSection: "Data",
    have: "Yes",
    haveNot: "No",
    dataViewer: "3D viewer",
    dataMotion: "Motion",
    dataVideo: "Video",
    dataViewerTip: "Whether it's in the 3D viewer",
    dataMotionTip: "Whether a motion recording (ALST or MRS) survives; everything in the 3D viewer has one",
    dataVideoTip: "Whether the stream video survives (lives where that isn't known match neither)",
    stage: (venue: string) => `Stage: ${venue}`,
    badge: { viewer: "3D", motion: "Motion", video: "Video only", none: "Not available", unknown: "Status unknown" },
    tipViewer: (songs: number, members: number) =>
      members === 0 ? "In the 3D viewer: nobody on screen in 3D, the room and sound only"
        : songs ? `${songs} songs · ${members} members in the 3D viewer` : `${members} members in the 3D viewer`,
    tipMotion: (kind: string, video?: boolean) =>
      `Not in the viewer yet (there's an ${kind} motion recording to export${video ? "; the stream video survives too" : ""})`,
    tipVideo: "Video only: the stream video survives, but no motion recording",
    tipNone: "Not available: no motion recording or video",
    tipUnknown: "Not in the viewer (no motion recording; whether the video survives isn't known)",
    dialog: "Live archive",
    switchLang: "日本語",
    switchLangTip: "日本語に切り替え",
    memberName: (id: number, label: string) => MEMBER_NAMES_EN[id] ?? label,
  },
};
type Strings = (typeof STRINGS)["ja"];

function loadLang(): Lang {
  try {
    return localStorage.getItem(LANG_KEY) === "en" ? "en" : "ja";
  } catch {
    return "ja";
  }
}
const EMPTY_FILTER: FilterState = { liveType: 0, after: 0, characters: {}, viewer: 0, motion: 0, video: 0 };

/** The list's type tabs, in the popup's order (LiveTypeFilterItem: 指定なし, With×MEETS, Fes×LIVE). */
const LIVE_TYPE_TABS: LiveType[] = [0, 2, 1];
const LIVE_TYPE_NAMES = ["", "Fes×LIVE", "With×MEETS"];

/** The AFTER row only applies to With×MEETS (UpdateAfterFilterInteractables), so other types clear it. */
function withLiveType(f: FilterState, liveType: LiveType): FilterState {
  return { ...f, liveType, after: liveType === 2 ? f.after : 0 };
}

type Stored = { filter: FilterState; descending: boolean };
/** The saved choice, field by field over the defaults, so an older or hand-edited value can't break the page. */
function loadStored(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
    const f = typeof s.filter === "object" && s.filter ? s.filter : {};
    const characters = typeof f.characters === "object" && f.characters ? f.characters : {};
    const tri = (v: unknown) => ([0, 1, 2].includes(v as number) ? (v as 0 | 1 | 2) : 0);
    return {
      filter: {
        liveType: tri(f.liveType),
        after: tri(f.after),
        characters,
        // `viewerOnly: true` is how the 3D viewer filter was saved before the data rows
        viewer: f.viewerOnly === true ? 1 : tri(f.viewer),
        motion: tri(f.motion),
        video: tri(f.video),
      },
      descending: s.descending !== false,
    };
  } catch {
    return { filter: EMPTY_FILTER, descending: true };
  }
}

let indexPromise: Promise<LiveIndexFile> | null = null;
function loadLiveIndex(): Promise<LiveIndexFile> {
  if (!indexPromise) {
    indexPromise = fetch(dataUrl("live_index.json")).then((r) => {
      if (!r.ok) throw new Error(`live_index.json: HTTP ${r.status}`);
      return r.json() as Promise<LiveIndexFile>;
    });
    indexPromise.catch(() => {
      indexPromise = null;
    });
  }
  return indexPromise;
}

/** SchoolText.ToTimeSpanString: "hh:mm:ss" from an hour on, else "mm:ss". */
function timeSpan(seconds: number): string {
  const s = Math.floor(seconds);
  const p = (n: number) => String(n).padStart(2, "0");
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return hh >= 1 ? `${p(hh)}:${p(mm)}:${p(s % 60)}` : `${p(mm)}:${p(s % 60)}`;
}

function jstDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${String(d.getUTCDate()).padStart(2, "0")}`;
}

function isFiltering(f: FilterState): boolean {
  return f.liveType !== 0 || f.viewer !== 0 || f.motion !== 0 || f.video !== 0 || Object.values(f.characters).some((c) => c !== 0);
}

/** 1 = must have it, 2 = must lack it; `has` undefined (not known) fails both. */
function haveMatches(want: Have, has: boolean | undefined): boolean {
  return want === 0 || (has !== undefined && has === (want === 1));
}

function matches(live: LiveIndexEntry, f: FilterState): boolean {
  if (!haveMatches(f.viewer, !!live.viewer)) return false;
  if (!haveMatches(f.motion, !!live.recording || !!live.viewer)) return false;
  if (!haveMatches(f.video, live.video)) return false;
  if (f.liveType !== 0 && (live.liveType ?? 1) !== f.liveType) return false;
  if (f.liveType === 2 && !haveMatches(f.after, !!live.hasAfter)) return false;
  for (const [cid, casting] of Object.entries(f.characters)) {
    const appears = live.characters.includes(Number(cid));
    if ((casting === 1 && !appears) || (casting === 2 && appears)) return false;
  }
  return true;
}

/** One observer for every scrolling name in the list (there are hundreds), each entry in order (the last one wins). */
let marqueeObserver: IntersectionObserver | null = null;
const marqueeWatchers = new Map<Element, (visible: boolean) => void>();
function watchVisible(el: Element, onChange: (visible: boolean) => void): () => void {
  marqueeObserver ??= new IntersectionObserver((entries) => {
    for (const e of entries) marqueeWatchers.get(e.target)?.(e.isIntersecting);
  });
  marqueeWatchers.set(el, onChange);
  marqueeObserver.observe(el);
  return () => {
    marqueeWatchers.delete(el);
    marqueeObserver?.unobserve(el);
  };
}

/**
 * The game's TextAutoScroll: when the name is wider than its box, hold for initWaitTime (3 s), then
 * scroll it left by its width plus `space` (50 px) over scrollSeconds (10 s) and loop, with a
 * second copy following so the text wraps round. (The prefab may override those defaults.)
 */
function MarqueeText({ text, className }: { text: string; className?: string }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const span = textRef.current;
    if (!box || !span) return;
    const measure = () => setOverflow(span.scrollWidth > box.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    // the JP web font changes the width once it arrives
    let live = true;
    document.fonts?.ready.then(() => live && measure());
    return () => {
      live = false;
      ro.disconnect();
    };
  }, [text]);
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    let live = true;
    document.fonts?.ready.then(() => live && setFontsReady(true));
    return () => {
      live = false;
    };
  }, []);
  // only names on screen scroll: hundreds of With×MEETS titles are too long for their cells, and that many
  // endless animations made scrolling the list stutter on phones
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !overflow) return;
    return watchVisible(box, setVisible);
  }, [overflow]);
  useEffect(() => {
    const track = trackRef.current;
    const span = textRef.current;
    if (!overflow || !visible || !track || !span || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const SPACE = 50;
    const WAIT = 3;
    const SCROLL = 10;
    const width = span.scrollWidth + SPACE;
    const anim = track.animate(
      [
        { transform: "translateX(0)", offset: 0 },
        { transform: "translateX(0)", offset: WAIT / (WAIT + SCROLL) },
        { transform: `translateX(${-width}px)`, offset: 1 },
      ],
      { duration: (WAIT + SCROLL) * 1000, iterations: Infinity, easing: "linear" },
    );
    return () => anim.cancel();
  }, [overflow, visible, text, fontsReady]);
  return (
    <div ref={boxRef} className={`overflow-hidden whitespace-nowrap ${className ?? ""}`} title={text}>
      <div ref={trackRef} className="inline-flex">
        <span ref={textRef}>{text}</span>
        {overflow && (
          <span aria-hidden="true" style={{ paddingLeft: 50 }}>
            {text}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * What we have of an archive, best first: exported to the 3D viewer; a motion recording (ALST/MRS)
 * not exported yet; only the stream video; nothing. "unknown" when the index has no `video` field
 * (the build couldn't list the bucket), so no claim is made about the video either way.
 */
type LiveStatus = "viewer" | "motion" | "video" | "none" | "unknown";

function liveStatus(live: LiveIndexEntry): LiveStatus {
  if (live.viewer) return "viewer";
  if (live.recording) return "motion";
  if (live.video === undefined) return "unknown";
  return live.video ? "video" : "none";
}

const STATUS_BADGE: Record<LiveStatus, { className: string; Icon: typeof Play }> = {
  viewer: { className: "bg-amber-500/90 text-black", Icon: Play },
  motion: { className: "bg-sky-500/85 text-black", Icon: Activity },
  video: { className: "bg-black/70 text-slate-200", Icon: Film },
  none: { className: "bg-black/70 text-slate-400", Icon: Lock },
  unknown: { className: "bg-black/70 text-slate-300 ring-1 ring-inset ring-slate-500/70", Icon: CircleHelp },
};

function StatusBadge({ status, t }: { status: LiveStatus; t: Strings }) {
  const { className, Icon } = STATUS_BADGE[status];
  return (
    <span
      className={`absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-jp text-[10px] font-bold leading-none ${className}`}
    >
      <Icon className="h-2.5 w-2.5" />
      {t.badge[status]}
    </span>
  );
}

function statusTip(live: LiveIndexEntry, status: LiveStatus, t: Strings): string {
  switch (status) {
    case "viewer":
      return t.tipViewer(live.viewer!.songs, live.viewer!.members);
    case "motion":
      return t.tipMotion(live.recording === "alst" ? "ALST" : "MRS", live.video);
    case "video":
      return t.tipVideo;
    case "none":
      return t.tipNone;
    case "unknown":
      return t.tipUnknown;
  }
}

/** onReturn: clicking the live already on screen just closes the browser instead of reloading it. */
function ArchiveCell({ live, current, onReturn, t }: { live: LiveIndexEntry; current: boolean; onReturn?: () => void; t: Strings }) {
  const status = liveStatus(live);
  const available = status === "viewer";
  const tip = [
    live.name,
    jstDate(live.liveStart),
    live.venue && t.stage(live.venue),
    live.hasAfter && t.afterBadgeTip,
    statusTip(live, status, t),
  ]
    .filter(Boolean)
    .join("\n");
  // cells off screen skip layout and paint (369 of them, most With×MEETS); the size is a phone's cell until measured
  const lazy = "[contain-intrinsic-size:auto_9rem] [content-visibility:auto]";
  const body = (
    <>
      <div
        className={`relative overflow-hidden rounded-lg border bg-slate-900 ${
          current ? "border-amber-400 shadow-[0_0_0_2px_rgba(251,191,36,0.35)]" : "border-slate-700/70"
        }`}
        style={{ aspectRatio: "480 / 270" }}
      >
        {live.thumbnail ? (
          <img
            src={assetUrl(`/assets/${live.thumbnail}`)}
            alt=""
            loading="lazy"
            decoding="async"
            className={`absolute inset-0 h-full w-full object-cover transition ${available ? "" : "opacity-45 grayscale-[60%]"}`}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-500">{jstDate(live.liveStart)}</div>
        )}
        {current && (
          <span className="absolute left-1.5 top-1.5 rounded bg-amber-400 px-1.5 py-0.5 font-jp text-[10px] font-bold text-black">
            {t.nowViewing}
          </span>
        )}
        <StatusBadge status={status} t={t} />
      </div>
      <MarqueeText
        text={live.name}
        className={`mt-1.5 font-jp text-xs font-semibold sm:text-sm ${available ? "text-slate-100" : "text-slate-500"}`}
      />
      <div className={`mt-0.5 flex items-center gap-1 font-mono text-[11px] ${available ? "text-slate-400" : "text-slate-600"}`}>
        <Clock className="h-3 w-3" />
        {timeSpan(live.playingTime)}
        {live.hasAfter && (
          // the cell's アフター icon (LiveArchiveItemModel.GetAfterType; the game's watch/no-watch split is
          // the player's own admission, so only "has one" is shown)
          <span
            title={t.afterBadgeTip}
            className={`ml-auto rounded-sm border px-1 font-sans text-[9px] font-bold leading-[14px] tracking-wide ${
              available ? "border-pink-400/70 text-pink-300" : "border-slate-700 text-slate-600"
            }`}
          >
            AFTER
          </span>
        )}
      </div>
    </>
  );
  if (!available) {
    return (
      <div aria-disabled="true" title={tip} className={`cursor-not-allowed rounded-lg p-1 ${lazy}`}>
        {body}
      </div>
    );
  }
  return (
    <a
      href={`?live=${encodeURIComponent(live.viewer!.id)}`}
      title={tip}
      aria-current={current ? "page" : undefined}
      data-live={live.viewer!.id}
      onClick={
        current && onReturn
          ? (e) => {
              e.preventDefault();
              onReturn();
            }
          : undefined
      }
      className={`group block rounded-lg p-1 outline-none transition hover:bg-slate-800/60 focus-visible:ring-2 focus-visible:ring-amber-400 ${lazy}`}
    >
      {body}
    </a>
  );
}

/**
 * The game's accent: every GradientColor in the archive list and its popups runs left #65defc to
 * right #938aff (filter button when set, popup header, OK button, the radio buttons' dot).
 */
const GAME_GRADIENT = "bg-gradient-to-r from-[#65defc] to-[#938aff]";

/** The popup's section labels (スクコネ, 出演者): a #73a1ff pill with white text. */
function SectionLabel({ children }: { children: ReactNode }) {
  return <div className="mb-1.5 mt-3 inline-block rounded-full bg-[#73a1ff] px-3 py-0.5 font-jp text-[11px] font-bold text-white first:mt-1">{children}</div>;
}

/**
 * CommonRadioButton row: label + options, each a ring holding a gradient dot when on (the game's ring is
 * #e7e9ea on white; slate here on the dark theme). Equal columns from sm up; on narrow phones an option
 * that doesn't fit (With×MEETS) wraps to a second line rather than squeezing its neighbours.
 */
function RadioRow<T extends string | number>({
  label,
  value,
  options,
  onChange,
  labelStyle,
}: {
  label: ReactNode;
  value: T;
  options: { value: T; label: string; disabled?: boolean; title?: string }[];
  onChange: (v: T) => void;
  labelStyle?: CSSProperties;
}) {
  return (
    <div className="flex items-center gap-2 py-1">
      <div className="w-16 shrink-0 font-jp text-xs text-slate-300 sm:w-20" style={labelStyle}>
        {label}
      </div>
      <div className="flex flex-1 flex-wrap gap-x-1" role="radiogroup">
        {options.map((o) => {
          const on = value === o.value;
          return (
            <button
              key={String(o.value)}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={o.disabled}
              title={o.title}
              onClick={() => onChange(o.value)}
              className={`group/radio flex flex-1 basis-auto items-center gap-1.5 whitespace-nowrap rounded-full px-1 py-1 text-left font-jp text-[11px] transition sm:basis-0 disabled:cursor-not-allowed disabled:opacity-35 ${
                on ? "text-white" : "text-slate-300 enabled:hover:text-white"
              }`}
            >
              <span
                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 transition ${
                  on ? "border-slate-200" : "border-slate-600 group-enabled/radio:group-hover/radio:border-slate-400"
                }`}
              >
                {on && <span className={`h-2 w-2 rounded-full ${GAME_GRADIENT}`} />}
              </span>
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Popup({
  title,
  children,
  onOk,
  onReset,
  onCancel,
  t,
}: {
  title: string;
  children: ReactNode;
  onOk: () => void;
  onReset: () => void;
  onCancel: () => void;
  t: Strings;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/60 p-3" onClick={onCancel}>
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-700 bg-[#111723] shadow-2xl outline-none"
      >
        {/* HeaderArea: the gradient, with title_deco_01's faint white diamonds on the left */}
        <div className={`relative flex items-center justify-center overflow-hidden py-2.5 ${GAME_GRADIENT}`}>
          <span aria-hidden className="absolute -left-4 top-1/2 h-12 w-12 -translate-y-1/2 rotate-45 bg-white/10" />
          <span aria-hidden className="absolute left-5 top-1/2 h-12 w-12 -translate-y-1/2 rotate-45 bg-white/10" />
          <span aria-hidden className="absolute left-14 -top-7 h-12 w-12 rotate-45 bg-white/[0.07]" />
          <span className="relative font-jp text-sm font-bold text-white drop-shadow-sm">{title}</span>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-2">{children}</div>
        <div className="grid grid-cols-3 gap-2 border-t border-slate-800 px-4 py-2.5 font-jp text-xs">
          {/* ButtonArea, in the game's order */}
          <button type="button" onClick={onCancel} className="rounded-full border border-slate-600 py-1.5 text-slate-200 hover:bg-slate-800">
            {t.cancel}
          </button>
          <button type="button" onClick={onReset} className="rounded-full border border-slate-600 py-1.5 text-slate-200 hover:bg-slate-800">
            {t.reset}
          </button>
          <button type="button" onClick={onOk} className={`rounded-full py-1.5 font-bold text-white shadow hover:brightness-110 ${GAME_GRADIENT}`}>
            {t.ok}
          </button>
        </div>
      </div>
    </div>
  );
}

interface LiveBrowserProps {
  open: boolean;
  /** the live on screen, marked and scrolled to */
  currentLiveId: string | null;
  /** omitted when the browser is the whole page (no live chosen yet) */
  onClose?: () => void;
}

export default function LiveBrowser({ open, currentLiveId, onClose }: LiveBrowserProps) {
  const [index, setIndex] = useState<LiveIndexFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stored, setStored] = useState<Stored>(loadStored);
  const [popup, setPopup] = useState<"filter" | null>(null);
  const [draftFilter, setDraftFilter] = useState<FilterState>(EMPTY_FILTER);
  const { filter, descending } = stored;
  const [lang, setLang] = useState<Lang>(loadLang);
  const t = STRINGS[lang];
  const toggleLang = useCallback(() => {
    const next: Lang = lang === "ja" ? "en" : "ja";
    try {
      localStorage.setItem(LANG_KEY, next);
    } catch {
      // storage blocked or full: the choice just lasts for this page
    }
    setLang(next);
  }, [lang]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // storage blocked or full: the filter and sort just last for this page
    }
  }, [stored]);

  useEffect(() => {
    if (!open || index) return;
    setError(null);
    loadLiveIndex().then(setIndex, (e) => setError(String(e)));
  }, [open, index]);

  // Japanese: the server's own label for the field; English: ours
  const sortLabel =
    lang === "ja" ? (index?.sortableFields.find((f) => f.key === "live_start_time")?.label ?? t.byDate) : t.byDate;
  const shown = useMemo(() => {
    if (!index) return [];
    const list = index.lives.filter((l) => matches(l, filter));
    // the only usable sort field is live_start_time (star_count is the player's own With Stars)
    const startMs = (l: LiveIndexEntry) => (l.liveStart ? Date.parse(l.liveStart) : 0);
    list.sort((a, b) => (descending ? startMs(b) - startMs(a) : startMs(a) - startMs(b)));
    return list;
  }, [index, filter, descending]);
  // each type tab's count under the rest of the filter
  const typeCounts = useMemo(
    () =>
      LIVE_TYPE_TABS.map((liveType) => (index ? index.lives.filter((l) => matches(l, { ...filter, liveType })).length : 0)),
    [index, filter],
  );
  const viewerCount = index?.lives.filter((l) => l.viewer).length ?? 0;

  // Focus moves into the browser while it's open and goes back to the opener when it closes.
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) {
      openerRef.current = document.activeElement as HTMLElement | null;
      dialogRef.current?.focus({ preventScroll: true });
      return;
    }
    setPopup(null);
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
  }, [open]);

  // Scroll the live on screen into view once the list is there.
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !index || !currentLiveId) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-live="${CSS.escape(currentLiveId)}"]`);
    el?.scrollIntoView({ block: "center" });
  }, [open, index, currentLiveId]);

  // Esc closes the popup, then the browser; Tab stays inside the dialog. (The viewer behind it turns
  // its own shortcuts off while the browser is open.)
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const popupRef = useRef(popup);
  popupRef.current = popup;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (popupRef.current) setPopup(null);
        else onCloseRef.current?.();
        e.preventDefault();
      } else if (e.key === "Tab" && dialogRef.current) {
        const root = dialogRef.current.querySelector<HTMLElement>('[role="dialog"]') ?? dialogRef.current; // the popup, if open
        const items = [...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')];
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const inside = root.contains(document.activeElement);
        if (e.shiftKey && (!inside || document.activeElement === first || document.activeElement === root)) {
          last.focus();
          e.preventDefault();
        } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
          first.focus();
          e.preventDefault();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // A new filter is a different list: start it from the top, not at the old scroll offset.
  const applyFilter = useCallback((f: FilterState) => {
    setStored((s) => ({ ...s, filter: f }));
    listRef.current?.scrollTo({ top: 0 });
  }, []);

  const openFilter = useCallback(() => {
    setDraftFilter(filter);
    setPopup("filter");
  }, [filter]);

  if (!open) return null;

  const filtering = isFiltering(filter);
  const standalone = !onClose;

  return (
    // the blur only where the list leaves the page beside it visible (md and up): under a phone's full-width list it
    // was redrawn on every scrolled frame for nothing
    <div className={`fixed inset-0 z-50 flex justify-center ${standalone ? "bg-[#0b0e14]" : "bg-black/70 md:backdrop-blur-[2px]"}`} onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t.dialog}
        lang={lang}
        onClick={(e) => e.stopPropagation()}
        className={`relative flex h-full w-full max-w-3xl flex-col bg-[#0b0e14] outline-none ${standalone ? "" : "border-x border-slate-800 shadow-2xl"}`}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-800 px-4 py-2.5">
          <div className="flex items-baseline gap-2">
            <span className="font-jp text-sm font-bold text-white">{t.archive}</span>
            <span className="text-[10px] uppercase tracking-wider text-slate-400">Fes×LIVE · With×MEETS</span>
          </div>
          <span className="hidden font-jp text-[11px] text-slate-500 sm:inline">
            {index && t.viewerCount(viewerCount, index.lives.length)}
          </span>
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={toggleLang}
              className="rounded-full border border-slate-700 px-2.5 py-0.5 font-jp text-[11px] text-slate-300 transition hover:border-slate-500 hover:text-white"
              lang={lang === "ja" ? "en" : "ja"}
              title={t.switchLangTip}
              aria-label={t.switchLangTip}
            >
              {t.switchLang}
            </button>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                aria-label={t.close}
                title={t.closeTip}
              >
                <X size={18} />
              </button>
            )}
          </div>
        </header>

        {/* scroll-pt: focus and scrollIntoView keep cells clear of the pinned type tabs */}
        <div ref={listRef} className="flex-1 scroll-pt-14 overflow-y-auto overscroll-contain px-3 pb-6 sm:px-4">
          {/* The viewer's own: the game lists both types together and splits them only in the filter
              popup's LIVE種類. These tabs set that same value, styled after its CommonTabButtons. */}
          <div role="radiogroup" aria-label={t.liveType} className="sticky top-0 z-10 -mx-3 flex bg-[#0b0e14] px-3 sm:-mx-4 sm:px-4">
            {LIVE_TYPE_TABS.map((liveType, i) => {
              const active = filter.liveType === liveType;
              return (
                <button
                  key={liveType}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => applyFilter(withLiveType(filter, liveType))}
                  className={`relative flex flex-1 items-baseline justify-center gap-1.5 border-b px-2 pb-2 pt-2.5 font-jp text-sm transition sm:flex-none sm:px-4 ${
                    active ? "border-transparent font-bold text-white" : "border-slate-800 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {LIVE_TYPE_NAMES[liveType] || t.tabAll}
                  {index && <span className={`text-[11px] font-normal ${active ? "text-slate-300" : "text-slate-500"}`}>{typeCounts[i]}</span>}
                  {active && <span className={`absolute inset-x-0 bottom-[-1px] h-0.5 rounded-full ${GAME_GRADIENT}`} />}
                </button>
              );
            })}
            <div className="hidden flex-1 border-b border-slate-800 sm:block" />
          </div>
          {/* archiveHeaderNode: the list's first row */}
          <div className="flex items-center gap-2 py-2.5">
            <span className="font-jp text-xs text-slate-400">{index ? t.count(shown.length) : ""}</span>
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={openFilter}
                disabled={!index}
                className={`flex items-center gap-1 rounded-full border px-2.5 py-1 font-jp text-xs transition ${
                  // FilterBackgroundImage (gradient) while a filter is set, NoneFilterBackgroundImage (grey) otherwise
                  filtering ? `border-transparent font-bold text-white shadow ${GAME_GRADIENT}` : "border-slate-700 text-slate-300 hover:border-slate-500 hover:text-white"
                }`}
                title={t.filter}
              >
                <Filter size={13} fill={filtering ? "currentColor" : "none"} />
                {t.filter}
              </button>
              <span className="rounded-full border border-slate-700 px-2.5 py-1 font-jp text-xs text-slate-400" title={t.sortTip}>
                {sortLabel}
              </span>
              <button
                type="button"
                onClick={() => setStored((s) => ({ ...s, descending: !s.descending }))}
                aria-pressed={descending}
                className="rounded-full border border-slate-700 p-1.5 text-slate-300 transition hover:border-slate-500 hover:text-white"
                title={descending ? t.newestFirst : t.oldestFirst}
                aria-label={t.newestFirst}
              >
                {descending ? <ArrowDownWideNarrow size={14} /> : <ArrowUpNarrowWide size={14} />}
              </button>
            </div>
          </div>

          {error && <div className="py-6 font-jp text-sm text-rose-300">{t.loadError(error)}</div>}
          {!index && !error && <div className="py-6 font-jp text-sm text-slate-400">{t.loading}</div>}
          {index && shown.length === 0 && <div className="py-10 text-center font-jp text-sm text-slate-400">{t.empty}</div>}
          <div className="grid grid-cols-2 gap-x-2 gap-y-3 sm:gap-x-3">
            {shown.map((l) => (
              <ArchiveCell
                key={l.archiveId ?? l.viewer?.id ?? l.name}
                live={l}
                current={!!currentLiveId && l.viewer?.id === currentLiveId}
                onReturn={onClose}
                t={t}
              />
            ))}
          </div>
        </div>

        {popup === "filter" && index && (
          <Popup
            title={t.filter}
            t={t}
            onCancel={() => setPopup(null)}
            onReset={() => setDraftFilter(EMPTY_FILTER)}
            onOk={() => {
              applyFilter(draftFilter);
              setPopup(null);
            }}
          >
            <SectionLabel>{t.liveType}</SectionLabel>
            <RadioRow
              label={t.type}
              value={draftFilter.liveType}
              onChange={(v) => setDraftFilter((f) => withLiveType(f, v))}
              options={LIVE_TYPE_TABS.map((value) => ({ value, label: LIVE_TYPE_NAMES[value] || t.any }))}
            />
            <RadioRow
              label={t.afterRow}
              value={draftFilter.after}
              onChange={(v) => setDraftFilter((f) => ({ ...f, after: v }))}
              options={([[0, t.any], [1, t.afterYes], [2, t.afterNo]] as [AfterExist, string][]).map(([value, label]) => ({
                value, label, disabled: draftFilter.liveType !== 2, title: draftFilter.liveType !== 2 ? t.afterTip : undefined,
              }))}
            />
            <SectionLabel>{t.dataSection}</SectionLabel>
            {(
              [
                ["viewer", t.dataViewer, t.dataViewerTip],
                ["motion", t.dataMotion, t.dataMotionTip],
                ["video", t.dataVideo, t.dataVideoTip],
              ] as const
            ).map(([key, label, tip]) => (
              <RadioRow
                key={key}
                label={<span title={tip}>{label}</span>}
                value={draftFilter[key]}
                onChange={(v) => setDraftFilter((f) => ({ ...f, [key]: v }))}
                options={([[0, t.any], [1, t.have], [2, t.haveNot]] as [Have, string][]).map(([value, label]) => ({ value, label, title: tip }))}
              />
            ))}
            <SectionLabel>{t.members}</SectionLabel>
            {index.filterableCharacters.map((c) => (
              <RadioRow
                key={c.characterId}
                label={
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full" style={{ background: MEMBER_COLORS[c.characterId] ?? "#94a3b8" }} />
                    {t.memberName(c.characterId, c.label)}
                  </span>
                }
                value={draftFilter.characters[c.characterId] ?? 0}
                onChange={(v) => setDraftFilter((f) => ({ ...f, characters: { ...f.characters, [c.characterId]: v } }))}
                options={[
                  { value: 0 as Casting, label: t.any },
                  { value: 1 as Casting, label: t.appears },
                  { value: 2 as Casting, label: t.absent },
                ]}
              />
            ))}
          </Popup>
        )}

      </div>
    </div>
  );
}
