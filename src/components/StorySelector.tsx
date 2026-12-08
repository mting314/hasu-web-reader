import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpen, ChevronUp, ChevronsLeft, ChevronsRight, Lock, Play } from "lucide-react";
import { assetUrl, dataUrl } from "../remoteAssets";
import { StoryIndex, StoryIndexSeries } from "../types/storyIndex";
import type { EpisodeSummary } from "../types/scenario";
import type { LibraryV1 } from "../readerLibrary";
import { EpisodeTimeline, PartTimeline } from "./EpisodeTimeline";

/**
 * Story selector modelled on the game's 活動記録 (activity record) screen, presented as a top
 * slide-down drawer beneath the reader's header bar so the stage and script remain anchored below:
 *  - segment tabs: SEGMENT_1 = the main story, SEGMENT_2 = special chapters
 *  - main story: a year carousel (102期 … 105期, with oldest / latest buttons), a carousel of
 *    monthly series cards (year + month, state mark, title, synopsis, part count), and the
 *    selected series' parts as a horizontal timeline (PartTimeline: thumbnail above each node,
 *    PART n below, locked overlay)
 *  - chapters: a grid of wide chapter cards, then their parts
 * Data: public/data/story_index.json (scripts/build_story_index.py). A part is readable when the
 * reader's catalog has it; the others are shown locked, the way the game shows parts that aren't
 * released yet. If the index can't be loaded, the catalog's episodes are listed instead.
 */

let cachedIndex: StoryIndex | null = null;
let indexPromise: Promise<StoryIndex> | null = null;
function loadStoryIndex(): Promise<StoryIndex> {
  if (cachedIndex) return Promise.resolve(cachedIndex);
  if (!indexPromise) {
    indexPromise = fetch(dataUrl("story_index.json"))
      .then((r) => {
        if (!r.ok) throw new Error(`story_index.json: HTTP ${r.status}`);
        return r.json() as Promise<StoryIndex>;
      })
      .then((d) => {
        cachedIndex = d;
        return d;
      });
    indexPromise.catch(() => {
      indexPromise = null;
    });
  }
  return indexPromise;
}

interface StorySelectorProps {
  open: boolean;
  /** the story being read, focused when the selector opens */
  currentScriptId: string | null;
  onSelect: (scriptId: string) => void;
  onClose: () => void;
  /** e.g. prewarm a readable part's assets on hover */
  onHoverPart?: (scriptId: string) => void;
  /** the reader's compiled episodes: what's readable, and each part's length */
  catalog: EpisodeSummary[];
  /** bookmarks and reading progress, marked on each part */
  library: LibraryV1;
  formatDuration: (sec: number) => string;
  /** extra links for the top bar (credits, watch order) */
  headerExtras?: React.ReactNode;
}

const readableCount = (s: StoryIndexSeries, readable: Set<string>) =>
  s.parts.filter((p) => readable.has(p.scriptId)).length;

function StateMark({ series, readable }: { series: StoryIndexSeries; readable: Set<string> }) {
  // The game marks each series normal / new / complete; here the state is how much the reader has.
  // Nearly every series is fully readable now, so only partial and locked series are marked.
  const n = readableCount(series, readable);
  if (n === series.parts.length && n > 0) return null;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
        n > 0 ? "bg-[#9db8ff]/90 text-[#0b111c]" : "bg-black/55 text-slate-300"
      }`}
      title={`${n} of ${series.parts.length} parts readable`}
    >
      {n > 0 ? <Play className="w-2.5 h-2.5" /> : <Lock className="w-2.5 h-2.5" />}
      {n > 0 ? `${n}/${series.parts.length}` : ""}
    </span>
  );
}

export const StorySelector: React.FC<StorySelectorProps> = ({
  open,
  currentScriptId,
  onSelect,
  onClose,
  onHoverPart,
  catalog,
  library,
  formatDuration,
  headerExtras,
}) => {
  const byScript = useMemo(() => new Map(catalog.map((ep) => [ep.scriptId, ep])), [catalog]);
  const readable = useMemo(() => new Set(byScript.keys()), [byScript]);
  const [index, setIndex] = useState<StoryIndex | null>(() => cachedIndex);
  const [error, setError] = useState<string | null>(null);
  const [segment, setSegment] = useState(0);
  const [year, setYear] = useState<number | null>(null);
  const [seriesId, setSeriesId] = useState<number | null>(null);
  const cardRefs = useRef(new Map<number, HTMLButtonElement>());
  const carouselRef = useRef<HTMLDivElement>(null);

  // Keep mounted through the slide-up exit transition so closing animates smoothly instead of snapping out.
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(false);
  if (open && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    if (open) {
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setEntered(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }
    setEntered(false);
    const timer = window.setTimeout(() => setMounted(false), 280);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Warm story_index.json in the background so the first slide-down already has its full height.
  useEffect(() => {
    if (index) return;
    const timer = window.setTimeout(() => {
      loadStoryIndex().then(
        (d) => setIndex(d),
        () => {}
      );
    }, 300);
    return () => window.clearTimeout(timer);
  }, [index]);

  useEffect(() => {
    if (!open || index) return;
    setError(null); // a retry (reopening after a failed load) starts clean
    loadStoryIndex().then(
      (d) => {
        setIndex(d);
        setError(null);
      },
      (e) => setError(String(e))
    );
  }, [open, index]);

  const currentSeries = useMemo(
    () => index?.series.find((s) => s.parts.some((p) => p.scriptId === currentScriptId)) ?? null,
    [index, currentScriptId]
  );
  const focusSeries = (s: StoryIndexSeries | null | undefined) => {
    if (!s) return;
    setSegment(s.segment);
    setYear(s.fiscalYear);
    setSeriesId(s.id);
  };

  // On open, jump to the story being read before paint so the drawer slides down with it ready.
  useLayoutEffect(() => {
    if (!open || !index) return;
    focusSeries(currentSeries ?? index.series.find((s) => readableCount(s, readable) > 0) ?? index.series[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, index]);

  const shown = useMemo(
    () => (index ? index.series.filter((s) => s.segment === segment && (segment !== 0 || s.fiscalYear === year)) : []),
    [index, segment, year]
  );
  const selected = shown.find((s) => s.id === seriesId) ?? shown[0] ?? null;

  // Center the selected monthly card inside the horizontal carousel only (never scrolling the page).
  // While the drawer is still sliding in, jump there; once it's in view, scroll smoothly. The
  // cards' widths animate when the selection changes, so centre again once they've settled.
  const enteredRef = useRef(entered);
  enteredRef.current = entered;
  useLayoutEffect(() => {
    if (!open || !selected) return;
    const carousel = carouselRef.current;
    const card = cardRefs.current.get(selected.id);
    if (!carousel || !card) return;
    const smooth = enteredRef.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const center = () => {
      const left = Math.max(0, card.offsetLeft - (carousel.clientWidth - card.clientWidth) / 2);
      carousel.scrollTo({ left, behavior: smooth ? "smooth" : "auto" });
    };
    center();
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.target === card && e.propertyName === "width") center();
    };
    card.addEventListener("transitionend", onTransitionEnd);
    return () => card.removeEventListener("transitionend", onTransitionEnd);
  }, [open, selected?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Move focus into the drawer while open. On close, give it back to the opener (unless the user
  // clicked directly into another header control such as the transcript search input, or another
  // dialog such as the credits opened over it), then make the sliding-out drawer inert: no focus,
  // clicks or screen-reader access. Both in a layout effect's setup, which runs after React has
  // restored the focus it saw before the commit (a cleanup's focus change would be undone).
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const dialogEl = dialogRef.current;
    if (open) {
      openerRef.current = document.activeElement as HTMLElement | null;
      if (wrapperRef.current) wrapperRef.current.inert = false;
      dialogEl?.focus({ preventScroll: true });
      // In native fullscreen the drawer can't take focus until fullscreen has exited.
      const onFullscreenChange = () => {
        if (dialogEl && !dialogEl.contains(document.activeElement)) dialogEl.focus({ preventScroll: true });
      };
      document.addEventListener("fullscreenchange", onFullscreenChange);
      return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
    }
    const opener = openerRef.current;
    openerRef.current = null;
    if (!dialogEl) return;
    const active = document.activeElement;
    if (!active || active === document.body || dialogEl.contains(active)) {
      const otherDialog = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).some(
        (d) => d !== dialogEl
      );
      if (!otherDialog && opener && opener !== document.body && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
      // Safari doesn't focus a clicked button, so there may be nothing to go back to
      if (dialogEl.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    }
    if (wrapperRef.current) wrapperRef.current.inert = true;
  }, [open]);

  // The page behind the drawer doesn't scroll while it's open. Where scrollbars take up space,
  // pad for the hidden one so the reader (and the stage) don't shift sideways.
  useEffect(() => {
    if (!open) return;
    const { overflow, paddingRight } = document.body.style;
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = "hidden";
    if (scrollbar > 0) document.body.style.paddingRight = `${scrollbar}px`;
    return () => {
      document.body.style.overflow = overflow;
      document.body.style.paddingRight = paddingRight;
    };
  }, [open]);

  // Esc closes; ←/→ move between series; Tab cycles within the drawer. Handled in capture phase so
  // the reader behind the sheet doesn't also advance its lines.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusables.length > 0) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = document.activeElement as HTMLElement | null;
          if (e.shiftKey) {
            if (!active || active === first || active === dialogRef.current || !dialogRef.current.contains(active)) {
              e.preventDefault();
              last.focus({ preventScroll: true });
            }
          } else if (!active || active === last || !dialogRef.current.contains(active)) {
            e.preventDefault();
            first.focus({ preventScroll: true });
          }
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return; // browser shortcuts (Cmd/Alt+← = back)

      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      if (e.key === "Escape") {
        onCloseRef.current();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const i = shown.findIndex((s) => s.id === selected?.id);
        const next = shown[i + (e.key === "ArrowRight" ? 1 : -1)];
        if (next) setSeriesId(next.id);
      } else if (e.key === " ") {
        // keep Space for pressing a focused button (in the drawer or the header above it); never
        // let the reader advance a line
        e.stopImmediatePropagation();
        if (t && /^(BUTTON|A)$/.test(t.tagName)) return;
      } else {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [open, shown, selected]);

  if (!mounted) return null;

  const years = index?.years ?? [];
  const yearIdx = years.findIndex((y) => y.fiscalYear === year);
  const selectYear = (fy: number) => {
    setYear(fy);
    setSeriesId(index?.series.find((s) => s.segment === 0 && s.fiscalYear === fy)?.id ?? null);
  };
  const totalParts = index?.series.reduce((n, s) => n + s.parts.length, 0) ?? 0;
  // English title: Hasu-KO's (in the index), else the catalog's for a readable part
  const selectedTitleEn =
    selected?.titleEn ?? selected?.parts.map((p) => byScript.get(p.scriptId)?.seriesTitleEn).find(Boolean) ?? null;
  const readableParts = index?.series.reduce((n, s) => n + readableCount(s, readable), 0) ?? 0;

  return (
    <div
      ref={wrapperRef}
      className={`fixed inset-x-0 top-14 bottom-0 z-50 overflow-hidden ${
        open ? "pointer-events-auto" : "pointer-events-none"
      }`}
    >
      {/* Dimmed backdrop over the reader below the header — keeps spatial context & clicks to dismiss */}
      <div
        aria-hidden="true"
        onClick={onClose}
        className={`absolute inset-0 bg-black/55 backdrop-blur-[2px] transition-opacity motion-reduce:transition-none ${
          entered ? "opacity-100 duration-300 ease-out" : "opacity-0 duration-200 ease-in"
        }`}
      />

      {/* Top slide-down chapter drawer */}
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Activity records"
        className={`relative z-10 flex max-h-[84%] sm:max-h-[82%] [@media(max-height:560px)]:max-h-full w-full flex-col overflow-hidden rounded-b-2xl border-b border-slate-700/80 bg-[#0a1019]/[0.97] shadow-[0_24px_64px_rgba(0,0,0,0.85)] outline-none transition-transform will-change-transform motion-reduce:transition-none ${
          entered
            ? "translate-y-0 duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]"
            : "-translate-y-full duration-[240ms] ease-[cubic-bezier(0.4,0,0.2,1)]"
        }`}
      >
        {/* Drawer header */}
        <div className="shrink-0 border-b border-slate-800/80 bg-[#0c1422]/90 px-3 py-2.5 lg:px-6">
          <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <BookOpen className="h-4 w-4 text-[#9db8ff]" />
              <div className="flex items-baseline gap-2">
                <span className="text-sm font-bold text-white">活動記録</span>
                <span className="text-[10px] uppercase tracking-wider text-slate-400">Activity Records</span>
              </div>
              <div className="inline-flex rounded-full border border-slate-700 p-0.5" role="tablist">
                {(index?.segments ?? []).map((seg) => (
                  <button
                    key={seg.id}
                    type="button"
                    role="tab"
                    aria-selected={segment === seg.id}
                    onClick={() => {
                      setSegment(seg.id);
                      const first = index?.series.find(
                        (s) => s.segment === seg.id && (seg.id !== 0 || s.fiscalYear === year)
                      );
                      setSeriesId(first?.id ?? null);
                    }}
                    className={`rounded-full px-3 py-1 text-xs font-semibold transition ${
                      segment === seg.id ? "bg-[#9db8ff] text-[#0b111c]" : "text-slate-300 hover:text-white"
                    }`}
                  >
                    {seg.label}
                  </button>
                ))}
              </div>
              {index && (
                <span className="hidden md:inline text-[11px] text-slate-500">
                  {readableParts} of {totalParts} parts in the reader
                </span>
              )}
            </div>
            {headerExtras && <div className="flex items-center gap-3.5">{headerExtras}</div>}
          </div>
        </div>

        {/* Scrollable drawer body */}
        <div className="flex-1 overflow-y-auto overscroll-contain">
          {error && (
            <div className="mx-auto w-full max-w-5xl px-4 py-3.5 sm:px-6">
              <div className="mb-3 text-sm text-rose-300">
                Couldn't load the story list ({error}); showing the episodes in the reader.
              </div>
              <EpisodeTimeline
                series={[]}
                catalog={catalog}
                activeScriptId={currentScriptId}
                library={library}
                onSelect={(ep) => onSelect(ep.scriptId)}
                onPrewarm={(ep) => onHoverPart?.(ep.scriptId)}
                formatDuration={formatDuration}
              />
            </div>
          )}
          {!index && !error && (
            <div className="mx-auto w-full max-w-5xl px-4 py-6 text-sm text-slate-400 sm:px-6">Loading chapters…</div>
          )}

          {index && (
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-3.5 px-4 py-3.5 sm:px-6">
              {segment === 0 && (
                <>
                  {/* year carousel */}
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      aria-label="Oldest year"
                      disabled={yearIdx <= 0}
                      onClick={() => selectYear(years[0].fiscalYear)}
                      className="rounded-full p-1 text-slate-400 transition hover:text-white disabled:opacity-30"
                    >
                      <ChevronsLeft className="h-4 w-4" />
                    </button>
                    <div className="flex items-center">
                      {years.map((y, i) => (
                        <React.Fragment key={y.fiscalYear}>
                          {i > 0 && <span aria-hidden="true" className="h-px w-3 sm:w-6 bg-slate-700" />}
                          <button
                            type="button"
                            onClick={() => selectYear(y.fiscalYear)}
                            className={`rounded-full px-3 py-1 text-xs sm:text-sm font-bold transition ${
                              y.fiscalYear === year
                                ? "bg-[#9db8ff] text-[#0b111c] shadow-[0_0_12px_rgba(157,184,255,0.35)]"
                                : "border border-slate-700 text-slate-300 hover:border-slate-500 hover:text-white"
                            }`}
                          >
                            {y.yearText}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                    <button
                      type="button"
                      aria-label="Latest year"
                      disabled={yearIdx === years.length - 1}
                      onClick={() => selectYear(years[years.length - 1].fiscalYear)}
                      className="rounded-full p-1 text-slate-400 transition hover:text-white disabled:opacity-30"
                    >
                      <ChevronsRight className="h-4 w-4" />
                    </button>
                    {currentSeries && (
                      <button
                        type="button"
                        onClick={() => focusSeries(currentSeries)}
                        className="ml-1 rounded-full border border-slate-700 px-2.5 py-1 text-[11px] font-semibold text-slate-300 transition hover:border-[#9db8ff] hover:text-white"
                      >
                        Now reading
                      </button>
                    )}
                  </div>

                  {/* monthly series carousel */}
                  <div
                    ref={carouselRef}
                    className="relative -mx-4 flex snap-x snap-mandatory items-end gap-2.5 overflow-x-auto px-4 pb-1.5 sm:-mx-6 sm:px-6"
                  >
                    {shown.map((s) => {
                      const isSel = s.id === selected?.id;
                      return (
                        <button
                          key={s.id}
                          ref={(el) => {
                            if (el) cardRefs.current.set(s.id, el);
                            else cardRefs.current.delete(s.id);
                          }}
                          type="button"
                          onClick={() => setSeriesId(s.id)}
                          aria-pressed={isSel}
                          className={`relative shrink-0 snap-center overflow-hidden rounded-2xl border text-left transition-all duration-300 ${
                            isSel
                              ? "w-32 sm:w-36 border-[#9db8ff] shadow-[0_0_0_2px_rgba(157,184,255,0.3)]"
                              : "w-24 sm:w-28 border-slate-700/70 opacity-70 hover:opacity-100"
                          }`}
                          style={{ aspectRatio: "657 / 1115" }}
                        >
                          {s.card && (
                            <img
                              src={assetUrl(s.card)}
                              alt=""
                              loading="lazy"
                              className="absolute inset-0 h-full w-full object-cover"
                            />
                          )}
                          <div className="absolute inset-x-0 top-0 flex items-start justify-between bg-gradient-to-b from-black/65 to-transparent p-1.5 sm:p-2">
                            <div className="leading-tight">
                              <div className="text-[10px] font-semibold tracking-wider text-white/80">{s.yearText}</div>
                              <div className="text-xs sm:text-sm font-black text-white">{s.monthText}</div>
                            </div>
                            <StateMark series={s} readable={readable} />
                          </div>
                          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent p-1.5 pt-5 sm:p-2 sm:pt-6">
                            <div
                              className={`font-bold leading-snug text-white line-clamp-2 ${
                                isSel ? "text-xs" : "text-[10px] sm:text-[11px]"
                              }`}
                            >
                              {s.title}
                            </div>
                            <div className="mt-0.5 text-[10px] text-slate-300">{s.parts.length} parts</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {segment !== 0 && (
                /* chapter list (the game's second segment): wide chapter cards */
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3">
                  {shown.map((s) => {
                    const isSel = s.id === selected?.id;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => setSeriesId(s.id)}
                        aria-pressed={isSel}
                        className={`relative overflow-hidden rounded-2xl border text-left transition ${
                          isSel
                            ? "border-[#9db8ff] shadow-[0_0_0_2px_rgba(157,184,255,0.3)]"
                            : "border-slate-700/70 opacity-80 hover:opacity-100"
                        }`}
                        style={{ aspectRatio: "1000 / 380" }}
                      >
                        {s.card && (
                          <img
                            src={assetUrl(s.card)}
                            alt=""
                            loading="lazy"
                            className="absolute inset-0 h-full w-full object-cover"
                          />
                        )}
                        <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/85 to-transparent p-2.5 pt-7">
                          <div className="leading-tight">
                            <div className="text-[10px] font-semibold tracking-wider text-white/80">{s.monthText}</div>
                            <div className="text-xs sm:text-sm font-bold text-white">{s.title}</div>
                          </div>
                          <StateMark series={s} readable={readable} />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* selected series: synopsis, then its parts as a timeline */}
              {selected && (
                <section className="flex flex-col gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      <span className="text-xs font-semibold text-[#9db8ff]">
                        {[selected.yearText, selected.monthText].filter(Boolean).join(" · ")}
                      </span>
                      <span className="text-[11px] text-slate-500">
                        {readableCount(selected, readable)} of {selected.parts.length} parts in the reader
                      </span>
                    </div>
                    <h3 className="mt-0.5 text-base sm:text-lg font-bold text-white">
                      {selected.title}
                      {selectedTitleEn && (
                        <span className="ml-2 text-xs sm:text-sm font-semibold text-slate-300">{selectedTitleEn}</span>
                      )}
                    </h3>
                    <p className="mt-1 text-xs sm:text-[13px] leading-relaxed text-slate-300">{selected.description}</p>
                    {selected.descriptionEn && (
                      <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{selected.descriptionEn}</p>
                    )}
                  </div>
                  <PartTimeline
                    series={selected}
                    catalogByScript={byScript}
                    activeScriptId={currentScriptId}
                    library={library}
                    onSelect={(ep) => onSelect(ep.scriptId)}
                    onPrewarm={(ep) => onHoverPart?.(ep.scriptId)}
                    formatDuration={formatDuration}
                  />
                </section>
              )}
            </div>
          )}
        </div>

        {/* Bottom drawer collapse handle */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Collapse chapters"
          title="Collapse chapters (Esc)"
          className="group flex w-full shrink-0 items-center justify-center gap-1.5 border-t border-slate-800/70 bg-[#080d15]/90 py-1.5 text-[11px] font-medium text-slate-400 transition hover:bg-slate-800/60 hover:text-slate-200"
        >
          <span className="h-1 w-8 rounded-full bg-slate-600 transition group-hover:bg-slate-400" />
          <ChevronUp className="h-3.5 w-3.5 opacity-70 transition group-hover:opacity-100" />
        </button>
      </div>
    </div>
  );
};
