import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Clock, Filter, Lock, Play, X } from "lucide-react";
import { assetUrl, dataUrl } from "../remoteAssets";
import { MEMBER_COLORS } from "./memberColors";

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
 *  - the filter popup (`ArchiveFilterPopup`): live type (here always Fes×LIVE) and, per member,
 *    unspecified / appearing / not appearing, with OK / reset / cancel, kept (`SaveDataStorage`).
 *    The game's sort popup (`ArchiveSortPopup`) isn't reproduced: of the server's two fields only
 *    the date applies here (the other is the player's own With Stars), so the button just shows it.
 * Data: public/data/live_index.json (scripts/build_live_index.py). Archives without an export in
 * the viewer are listed locked, the way the story selector shows parts the reader doesn't have.
 */

type Casting = 0 | 1 | 2; // FilterCharacterCasting: None, Casting, NotCasting

export interface LiveIndexEntry {
  archiveId: string | null;
  name: string;
  liveStart: string | null;
  playingTime: number;
  /** path under /assets/ */
  thumbnail: string | null;
  characters: number[];
  recording: "alst" | "mrs" | null;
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
  characters: Record<number, Casting>;
  /** reader-only: hide archives the viewer doesn't have */
  viewerOnly: boolean;
}

const STORAGE_KEY = "live-browser:list";
const EMPTY_FILTER: FilterState = { characters: {}, viewerOnly: false };

type Stored = { filter: FilterState; descending: boolean };
/** The saved choice, field by field over the defaults, so an older or hand-edited value can't break the page. */
function loadStored(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") ?? {};
    const f = typeof s.filter === "object" && s.filter ? s.filter : {};
    const characters = typeof f.characters === "object" && f.characters ? f.characters : {};
    return {
      filter: { characters, viewerOnly: f.viewerOnly === true },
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
  return f.viewerOnly || Object.values(f.characters).some((c) => c !== 0);
}

function matches(live: LiveIndexEntry, f: FilterState): boolean {
  if (f.viewerOnly && !live.viewer) return false;
  for (const [cid, casting] of Object.entries(f.characters)) {
    const appears = live.characters.includes(Number(cid));
    if ((casting === 1 && !appears) || (casting === 2 && appears)) return false;
  }
  return true;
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
  useEffect(() => {
    const track = trackRef.current;
    const span = textRef.current;
    if (!overflow || !track || !span || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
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
  }, [overflow, text, fontsReady]);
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

/** onReturn: clicking the live already on screen just closes the browser instead of reloading it. */
function ArchiveCell({ live, current, onReturn }: { live: LiveIndexEntry; current: boolean; onReturn?: () => void }) {
  const available = Boolean(live.viewer);
  const tip = [
    live.name,
    jstDate(live.liveStart),
    live.venue && `Stage: ${live.venue}`,
    available
      ? `${live.viewer!.songs} songs · ${live.viewer!.members} members in the 3D viewer`
      : live.recording
        ? `Not in the viewer yet (the game kept its ${live.recording === "alst" ? "ALST" : "MRS"} motion recording)`
        : "Not in the viewer (no motion recording)",
  ]
    .filter(Boolean)
    .join("\n");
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
            className={`absolute inset-0 h-full w-full object-cover transition ${available ? "" : "opacity-45 grayscale-[60%]"}`}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-500">{jstDate(live.liveStart)}</div>
        )}
        {current && (
          <span className="absolute left-1.5 top-1.5 rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-black">視聴中</span>
        )}
        <span
          className={`absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
            available ? "bg-amber-500/90 text-black" : "bg-black/65 text-slate-300"
          }`}
        >
          {available ? <Play className="h-2.5 w-2.5" /> : <Lock className="h-2.5 w-2.5" />}
          {available ? "3D" : ""}
        </span>
      </div>
      <MarqueeText
        text={live.name}
        className={`mt-1.5 font-jp text-xs font-semibold sm:text-sm ${available ? "text-slate-100" : "text-slate-500"}`}
      />
      <div className={`mt-0.5 flex items-center gap-1 font-mono text-[11px] ${available ? "text-slate-400" : "text-slate-600"}`}>
        <Clock className="h-3 w-3" />
        {timeSpan(live.playingTime)}
      </div>
    </>
  );
  if (!available) {
    return (
      <div aria-disabled="true" title={tip} className="cursor-not-allowed rounded-lg p-1">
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
      className="group block rounded-lg p-1 outline-none transition hover:bg-slate-800/60 focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      {body}
    </a>
  );
}

/** CommonRadioButton row: label + options. */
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
      <div className="w-20 shrink-0 font-jp text-xs text-slate-300" style={labelStyle}>
        {label}
      </div>
      <div className="flex flex-1 gap-1" role="radiogroup">
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={value === o.value}
            disabled={o.disabled}
            title={o.title}
            onClick={() => onChange(o.value)}
            className={`flex-1 rounded-full border px-2 py-1 font-jp text-[11px] transition disabled:cursor-not-allowed disabled:opacity-35 ${
              value === o.value
                ? "border-amber-400 bg-amber-500 font-bold text-black"
                : "border-slate-700 text-slate-300 enabled:hover:border-slate-500 enabled:hover:text-white"
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Popup({
  title,
  sub,
  children,
  onOk,
  onReset,
  onCancel,
}: {
  title: string;
  sub: string;
  children: ReactNode;
  onOk: () => void;
  onReset: () => void;
  onCancel: () => void;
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
        <div className="flex items-baseline gap-2 border-b border-slate-800 px-4 py-2.5">
          <span className="font-jp text-sm font-bold text-white">{title}</span>
          <span className="text-[10px] uppercase tracking-wider text-slate-500">{sub}</span>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-2">{children}</div>
        <div className="grid grid-cols-3 gap-2 border-t border-slate-800 px-4 py-2.5 font-jp text-xs">
          <button type="button" onClick={onReset} className="rounded-full border border-slate-600 py-1.5 text-slate-200 hover:bg-slate-800">
            リセット
          </button>
          <button type="button" onClick={onCancel} className="rounded-full border border-slate-600 py-1.5 text-slate-200 hover:bg-slate-800">
            キャンセル
          </button>
          <button type="button" onClick={onOk} className="rounded-full bg-amber-500 py-1.5 font-bold text-black hover:bg-amber-400">
            OK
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

  useEffect(() => localStorage.setItem(STORAGE_KEY, JSON.stringify(stored)), [stored]);

  useEffect(() => {
    if (!open || index) return;
    setError(null);
    loadLiveIndex().then(setIndex, (e) => setError(String(e)));
  }, [open, index]);

  const sortLabel = index?.sortableFields.find((f) => f.key === "live_start_time")?.label ?? "日付順";
  const shown = useMemo(() => {
    if (!index) return [];
    const list = index.lives.filter((l) => matches(l, filter));
    // the only usable sort field is live_start_time (star_count is the player's own With Stars)
    const t = (l: LiveIndexEntry) => (l.liveStart ? Date.parse(l.liveStart) : 0);
    list.sort((a, b) => (descending ? t(b) - t(a) : t(a) - t(b)));
    return list;
  }, [index, filter, descending]);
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

  const openFilter = useCallback(() => {
    setDraftFilter(filter);
    setPopup("filter");
  }, [filter]);

  if (!open) return null;

  const filtering = isFiltering(filter);
  const standalone = !onClose;

  return (
    <div className={`fixed inset-0 z-50 flex justify-center ${standalone ? "bg-[#0b0e14]" : "bg-black/70 backdrop-blur-[2px]"}`} onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Fes×LIVE archive"
        onClick={(e) => e.stopPropagation()}
        className={`relative flex h-full w-full max-w-3xl flex-col bg-[#0b0e14] outline-none ${standalone ? "" : "border-x border-slate-800 shadow-2xl"}`}
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-800 px-4 py-2.5">
          <div className="flex items-baseline gap-2">
            <span className="font-jp text-sm font-bold text-white">アーカイブ</span>
            <span className="text-[10px] uppercase tracking-wider text-slate-400">Fes×LIVE archive</span>
          </div>
          <span className="hidden text-[11px] text-slate-500 sm:inline">
            {index && `${viewerCount} of ${index.lives.length} in the 3D choreo viewer`}
          </span>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="ml-auto rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              aria-label="Close"
              title="Close (Esc)"
            >
              <X size={18} />
            </button>
          )}
        </header>

        <div ref={listRef} className="flex-1 overflow-y-auto overscroll-contain px-3 pb-6 sm:px-4">
          {/* archiveHeaderNode: the list's first row */}
          <div className="flex items-center gap-2 py-2.5">
            <span className="font-jp text-xs text-slate-400">
              Fes×LIVE <span className="text-slate-600">·</span> {index ? `${shown.length}件` : ""}
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={openFilter}
                disabled={!index}
                className={`flex items-center gap-1 rounded-full border px-2.5 py-1 font-jp text-xs transition ${
                  filtering ? "border-amber-400 bg-amber-500/15 text-amber-200" : "border-slate-700 text-slate-300 hover:border-slate-500 hover:text-white"
                }`}
                title="絞り込み (filter)"
              >
                <Filter size={13} fill={filtering ? "currentColor" : "none"} />
                絞り込み
              </button>
              <span
                className="rounded-full border border-slate-700 px-2.5 py-1 font-jp text-xs text-slate-400"
                title="並び替え: by date (the game's other sort, With Stars, is each player's own)"
              >
                {sortLabel}
              </span>
              <button
                type="button"
                onClick={() => setStored((s) => ({ ...s, descending: !s.descending }))}
                aria-pressed={descending}
                className="rounded-full border border-slate-700 p-1.5 text-slate-300 transition hover:border-slate-500 hover:text-white"
                title={descending ? "降順 (newest first)" : "昇順 (oldest first)"}
              >
                {descending ? <ArrowDownWideNarrow size={14} /> : <ArrowUpNarrowWide size={14} />}
              </button>
            </div>
          </div>

          {error && <div className="py-6 text-sm text-rose-300">Couldn't load the live list: {error}</div>}
          {!index && !error && <div className="py-6 text-sm text-slate-400">Loading…</div>}
          {index && shown.length === 0 && (
            <div className="py-10 text-center font-jp text-sm text-slate-400">該当するアーカイブはありません。</div>
          )}
          <div className="grid grid-cols-2 gap-x-2 gap-y-3 sm:gap-x-3">
            {shown.map((l) => (
              <ArchiveCell
                key={l.archiveId ?? l.viewer?.id ?? l.name}
                live={l}
                current={!!currentLiveId && l.viewer?.id === currentLiveId}
                onReturn={onClose}
              />
            ))}
          </div>
        </div>

        {popup === "filter" && index && (
          <Popup
            title="絞り込み"
            sub="Filter"
            onCancel={() => setPopup(null)}
            onReset={() => setDraftFilter(EMPTY_FILTER)}
            onOk={() => {
              setStored((s) => ({ ...s, filter: draftFilter }));
              setPopup(null);
            }}
          >
            <div className="mb-1 mt-1 text-[11px] font-semibold text-slate-400">ライブ種別 · Live type</div>
            <RadioRow
              label="種別"
              value={1}
              onChange={() => {}}
              options={[
                { value: 0, label: "指定なし", disabled: true, title: "The viewer has Fes×LIVE only" },
                { value: 1, label: "Fes×LIVE" },
                { value: 2, label: "With×MEETS", disabled: true, title: "The viewer has Fes×LIVE only" },
              ]}
            />
            <div className="mb-1 mt-3 text-[11px] font-semibold text-slate-400">出演メンバー · Members</div>
            {index.filterableCharacters.map((c) => (
              <RadioRow
                key={c.characterId}
                label={
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full" style={{ background: MEMBER_COLORS[c.characterId] ?? "#94a3b8" }} />
                    {c.label}
                  </span>
                }
                value={draftFilter.characters[c.characterId] ?? 0}
                onChange={(v) => setDraftFilter((f) => ({ ...f, characters: { ...f.characters, [c.characterId]: v } }))}
                options={[
                  { value: 0 as Casting, label: "指定なし" },
                  { value: 1 as Casting, label: "出演" },
                  { value: 2 as Casting, label: "非出演" },
                ]}
              />
            ))}
            <div className="mb-1 mt-3 text-[11px] font-semibold text-slate-400">3Dビューア · Choreo viewer</div>
            <label className="flex items-center gap-2 py-1 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={draftFilter.viewerOnly}
                onChange={(e) => setDraftFilter((f) => ({ ...f, viewerOnly: e.target.checked }))}
                className="accent-amber-500"
              />
              Only lives in the 3D viewer
            </label>
          </Popup>
        )}

      </div>
    </div>
  );
}
