import { useEffect, useRef, useState } from "react";
import { Check, Copy, Share2, X } from "lucide-react";

/**
 * YouTube-style sharing for the choreo viewer: a link to this live, optionally starting at the time
 * on screen when the popover opened ("Start at m:ss", on by default). The viewer already reads
 * `?live=<id>&t=<seconds>` (LiveViewer's start-time effect), so the link needs nothing else.
 */

const pad = (n: number) => String(n).padStart(2, "0");

/** "m:ss", or "h:mm:ss" from an hour on, like YouTube's "Start at". */
export function clockTime(t: number): string {
  const s = Math.max(0, Math.floor(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** This page's address with only `live` (and `t`, whole seconds) in the query. */
export function shareUrl(liveId: string, t: number | null): string {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("live", liveId);
  if (t !== null) url.searchParams.set("t", String(Math.floor(Math.max(0, t))));
  return url.toString();
}

export default function ShareButton({ liveId, title, getTime }: { liveId: string; title?: string; getTime: () => number }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const [withTime, setWithTime] = useState(true);
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const url = shareUrl(liveId, withTime ? at : null);
  const canNativeShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  // a click anywhere outside closes it
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);

  const toggle = () => {
    if (!open) {
      setAt(getTime());
      setCopied(false);
    }
    setOpen((o) => !o);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // no clipboard permission (e.g. an insecure origin): fall back to the selected text
      inputRef.current?.select();
      document.execCommand("copy");
    }
    setCopied(true);
  };

  const nativeShare = () => {
    navigator.share({ title: title ?? "Fes×LIVE Choreo Viewer", url }).catch(() => undefined); // cancelled
  };

  return (
    <div
      ref={rootRef}
      className="relative shrink-0"
      // keep the viewer's single-key shortcuts (Space, S, …) from firing while the popover has focus
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
        e.stopPropagation();
      }}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 text-xs text-slate-200 hover:bg-slate-700 touch:px-3 touch:py-2"
        title="Share a link to this live, starting at the current time"
      >
        <Share2 size={12} /> Share
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Share"
          className="absolute right-0 top-full z-40 mt-2 w-[min(20rem,calc(100vw-1.5rem))] rounded-lg border border-slate-700 bg-[#111723] p-3 text-xs text-slate-200 shadow-2xl"
        >
          <div className="mb-2 flex items-center">
            <span className="font-semibold text-white">Share</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="ml-auto rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              aria-label="Close"
            >
              <X size={14} />
            </button>
          </div>
          <div className="flex gap-1.5">
            <input
              ref={inputRef}
              readOnly
              value={url}
              onFocus={(e) => e.currentTarget.select()}
              aria-label="Link"
              className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-300 outline-none focus:border-amber-400"
            />
            <button
              type="button"
              onClick={copy}
              className="flex shrink-0 items-center gap-1 rounded bg-amber-500 px-2.5 py-1 font-semibold text-black hover:bg-amber-400"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <label className="mt-2 flex items-center gap-2 text-slate-300">
            <input
              type="checkbox"
              checked={withTime}
              onChange={(e) => setWithTime(e.target.checked)}
              className="accent-amber-500"
            />
            Start at <span className="font-mono text-slate-100">{clockTime(at)}</span>
          </label>
          {canNativeShare && (
            <button
              type="button"
              onClick={nativeShare}
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded border border-slate-600 py-1.5 text-slate-200 hover:bg-slate-800"
            >
              <Share2 size={12} /> Share via…
            </button>
          )}
        </div>
      )}
    </div>
  );
}
