import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { deviceLine, perfHints, type PerfAdvice } from "../engine/perfInfo";
import type { StoryStageDiagnostics } from "./StageCanvas";
import { Spark } from "./Spark";
import { copyText } from "./copyText";

/** What to try in the story reader when frames are slow (perfInfo.perfHints). */
const STORY_ADVICE: PerfAdvice = {
  gpu: "A lower 3D resolution (settings) helps most.",
  work: "turning 3D characters off (settings) helps most.",
};

interface Sample {
  /** performance.now() */
  at: number;
  textureMB: number;
  /** JS heap in MB, where the browser exposes it (Chrome); null on Safari. */
  heapMB: number | null;
  /** Frames drawn per second over the last sample interval. */
  fps: number;
  /** Median frame interval (ms) of the recent frames, 0 until measured. */
  frameMs: number;
  characters: number;
  textures: number;
  downloads: number;
}

const SAMPLE_MS = 500;
const HISTORY = 240; // two minutes

type Heap = { usedJSHeapSize: number; jsHeapSizeLimit: number };
const heap = () => (performance as Performance & { memory?: Heap }).memory ?? null;

/**
 * The story reader's diagnostics panel (?debug=1, the G key, or Performance & diagnostics in the settings),
 * like the choreo viewer's: why playback is slow (perfInfo.ts: the GPU, frame timings split into the reader's
 * own work and the rest, hints), graphs of the last two minutes, the stage's counters, and a report to copy.
 * It samples the stage (StageCanvas's diagnosticsRef) every 500 ms while open.
 */
export function StoryDiagnostics({ sample, context, onClose }: {
  sample: React.MutableRefObject<(() => StoryStageDiagnostics) | null>;
  /** What the report says about where in the story this was (slug, line, settings). */
  context: () => object;
  onClose: () => void;
}) {
  const [diag, setDiag] = useState<StoryStageDiagnostics | null>(null);
  const [history, setHistory] = useState<Sample[]>([]);
  const [copied, setCopied] = useState(false);
  /** The report as text, shown for manual copying when the browser won't copy (plain http, no permission). */
  const [shown, setShown] = useState<string | null>(null);
  const last = useRef<{ at: number; drawn: number } | null>(null);

  useEffect(() => {
    const tick = () => {
      const d = sample.current?.();
      if (!d) return;
      const now = performance.now();
      const prev = last.current;
      last.current = { at: now, drawn: d.drawn };
      setDiag(d);
      if (!prev) return; // the first sample only starts the frame count (a 0 fps point would look like a stall)
      const fps = ((d.drawn - prev.drawn) * 1000) / Math.max(1, now - prev.at);
      const h = heap();
      setHistory((xs) =>
        [...xs, {
          at: now,
          textureMB: d.textureMB,
          heapMB: h ? h.usedJSHeapSize / 1e6 : null,
          fps,
          frameMs: d.frames?.intervalP50 ?? 0,
          characters: d.characters,
          textures: d.textures,
          downloads: d.downloads,
        }].slice(-HISTORY),
      );
    };
    tick();
    const id = window.setInterval(tick, SAMPLE_MS);
    return () => window.clearInterval(id);
  }, [sample]);

  const hints = diag
    ? perfHints(diag.device, diag.frames, diag.canvas, { textureMB: diag.textureMB, rigs: diag.characters, astcRigs: diag.astcCharacters }, 0, STORY_ADVICE)
    : [];
  const report = () => {
    const h = heap(); // MemoryInfo's fields are getters: copy them, a spread copies nothing
    return { ...context(), at: new Date().toISOString(), stage: diag, hints, heap: h && { used: h.usedJSHeapSize, limit: h.jsHeapSizeLimit } };
  };
  const copy = async () => {
    const text = JSON.stringify(report(), null, 1);
    if (await copyText(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      setShown(text);
    }
  };

  const f = diag?.frames;
  const hasHeap = history.some((s) => s.heapMB !== null);
  const h = heap();
  const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;
  const panel = (
    // the stage advances on a click: keep the panel's clicks to itself
    <div
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      // touch screens: the sheet (the 16:9 stage is only ~200 px tall on a phone in portrait)
      className="absolute right-2 top-14 z-[40] max-h-[calc(100%-4.5rem)] w-[min(22rem,calc(100%-1rem))] cursor-default overflow-y-auto rounded-lg bg-black/85 p-2.5 font-mono text-[11px] leading-snug text-slate-200 ring-1 ring-slate-700 touch:fixed touch:inset-x-2 touch:bottom-2 touch:top-auto touch:z-[1100] touch:max-h-[55dvh] touch:w-auto touch:bg-black/90"
    >
      <div className="mb-1 flex items-center justify-between font-sans text-xs font-medium text-slate-300">
        Diagnostics
        <button onClick={onClose} className="p-1 text-slate-500 hover:text-slate-200" aria-label="Close diagnostics">
          <X size={13} />
        </button>
      </div>
      {hints.length > 0 && (
        <div className="mb-1.5 space-y-1 rounded bg-amber-500/10 p-1.5 font-sans text-amber-200">
          {hints.map((t) => (
            <div key={t}>{t}</div>
          ))}
        </div>
      )}
      {diag ? (
        <>
          <div className="mb-1 break-words text-slate-300">device: {deviceLine(diag.device)}</div>
          <div className="mb-1.5 text-slate-300">
            frames:{" "}
            {f
              ? `${f.fps} fps · frame ${f.intervalP50} ms (95%: ${f.intervalP95}, worst ${f.intervalMax}) · reader JS ${f.workP50} ms (95%: ${f.workP95}) · ${f.long} over 50 ms`
              : "play for a few seconds to measure"}
          </div>
        </>
      ) : (
        <div className="mb-1.5 text-slate-500">Waiting for the stage…</div>
      )}
      <div className="mb-1.5 grid gap-y-1.5 font-sans">
        <Spark label="Frames drawn / s" history={history} pick={(s) => s.fps} format={(v) => v.toFixed(0)} />
        <Spark label="Frame time (median)" history={history} pick={(s) => s.frameMs} format={(v) => `${v.toFixed(1)} ms`} />
        <Spark label="Texture memory (est.)" history={history} pick={(s) => s.textureMB} format={(v) => `${v.toFixed(0)} MB`} />
        {hasHeap && <Spark label="JS heap" history={history} pick={(s) => s.heapMB ?? 0} format={(v) => `${v.toFixed(0)} MB`} />}
        <Spark label="Characters on stage" history={history} pick={(s) => s.characters} format={(v) => v.toFixed(0)} />
        <Spark label="GPU textures" history={history} pick={(s) => s.textures} format={(v) => v.toFixed(0)} />
        <Spark label="Model downloads in flight" history={history} pick={(s) => s.downloads} format={(v) => v.toFixed(0)} />
      </div>
      {diag && (
        <>
          <div>
            characters: {diag.characters}
            {diag.astcCharacters ? ` (${diag.astcCharacters} ASTC)` : ""}, props: {diag.props}, textures {diag.textureMB.toFixed(0)} MB (est.)
          </div>
          <div>
            GPU: {diag.geometries} geometries, {diag.textures} textures, {diag.drawCalls} draws, canvas {diag.canvas.width}×{diag.canvas.height} (pixel
            ratio {diag.canvas.pixelRatio})
          </div>
          <div>JS heap: {h ? `${mb(h.usedJSHeapSize)} of ${mb(h.jsHeapSizeLimit)}` : "not exposed by this browser"}</div>
        </>
      )}
      <div className="mt-1.5 flex gap-1.5 font-sans">
        {/* the report stays on this device until the user pastes it somewhere */}
        <button onClick={copy} className="rounded bg-slate-800 px-2 py-0.5 text-slate-300 hover:bg-slate-700">
          {copied ? "Copied" : "Copy report"}
        </button>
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
  // On touch screens it's a sheet along the bottom of the screen, rendered outside the stage so the stage's
  // containment and overflow can't clip it (into the fullscreen element when the stage is fullscreen).
  return matchMedia("(pointer: coarse)").matches ? createPortal(panel, document.fullscreenElement ?? document.body) : panel;
}
