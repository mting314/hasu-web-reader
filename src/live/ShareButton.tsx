import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Film, History, Loader2, Share2, X } from "lucide-react";
import { fmtSec } from "./format";
import { PREVIEW_LENGTHS, botCheckEnabled, reportShareFailure } from "./shareClip";

/**
 * YouTube-style sharing for the choreo viewer: a link to this live, optionally starting at the time
 * on screen when the popover opened ("Start at m:ss", on by default). The viewer already reads
 * `?live=<id>&t=<seconds>` (LiveViewer's start-time effect), so the link needs nothing else. It keeps
 * the page's other parameters, so the cast (`cast`, which wardrobe.writeCast keeps in the address
 * bar) is shared too.
 *
 * "Video preview" (where recording and the share service are available) records a few seconds from
 * that time and swaps the link for one whose chat embed (Discord, ...) plays the clip: see shareClip.ts.
 * Those links carry the cast as well (the signer keeps it with the clip).
 */

/** This page's address with `t` (whole seconds, or none) and without a dev key, hash or shared clip. */
function shareUrl(liveId: string, t: number | null): string {
  const url = new URL(window.location.href);
  url.hash = "";
  url.searchParams.delete("devKey");
  url.searchParams.delete("clip"); // arrived from a preview link: a plain link isn't that clip
  url.searchParams.set("live", liveId);
  if (t !== null) url.searchParams.set("t", String(Math.round(Math.max(0, t))));
  else url.searchParams.delete("t");
  return url.toString();
}

export default function ShareButton({
  liveId,
  title,
  getTime,
  makePreviewLink,
  replayStatus,
  makeReplayLink,
}: {
  liveId: string;
  title?: string;
  getTime: () => number;
  /** Record `seconds` from `from` and upload it; resolves to the preview link (LiveViewer). */
  makePreviewLink?: (from: number, seconds: number, onStage: (stage: string) => void) => Promise<string>;
  /**
   * The instant-replay buffer (replayBuffer.ts): seconds it holds, or why it can't be used here. The
   * button is always shown, greyed out with the reason, so people know it exists.
   */
  replayStatus?: () => { seconds: number; unavailable?: string };
  /** A link whose preview is the last `seconds` played, from the replay buffer (no rendering). */
  makeReplayLink?: (seconds: number, onStage: (stage: string) => void) => Promise<string>;
}) {
  const [open, setOpen] = useState(false);
  const [previewSeconds, setPreviewSeconds] = useState<number>(8);
  /** The preview link once made (for the time it was made at), the stage while it's being made, or why it failed. */
  const [preview, setPreview] = useState<{ at: number; url: string; which: "replay" | "preview" } | null>(null);
  const [previewStage, setPreviewStage] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  /** Which preview button is working (it shows the progress), and which just finished: "Link copied!". */
  const [busy, setBusy] = useState<"replay" | "preview" | null>(null);
  const [done, setDone] = useState<{ which: "replay" | "preview"; copied: boolean } | null>(null);
  /** The replay buffer's state, refreshed while the popover is open (it grows while the live plays). */
  const [replay, setReplay] = useState<{ seconds: number; unavailable?: string }>({ seconds: 0 });
  const [at, setAt] = useState(0);
  const [withTime, setWithTime] = useState(true);
  const [copied, setCopied] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  // only while open: the viewer re-renders this ~20 times a second during playback
  const plainUrl = useMemo(() => (open ? shareUrl(liveId, withTime ? at : null) : ""), [open, liveId, withTime, at]);
  const url = preview && preview.at === at ? preview.url : plainUrl;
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
      // a preview being made keeps its time; otherwise a new time drops the last preview link
      if (!previewStage) {
        setAt(getTime());
        setPreviewError(null);
        if (replayStatus) setReplay(replayStatus());
      }
      setCopied(false);
      setCopyFailed(false);
    }
    setOpen((o) => !o);
  };

  // "Link copied!" stays on the button for a few seconds, then it's back to its usual label
  useEffect(() => {
    if (!done) return;
    const id = setTimeout(() => setDone(null), 4000);
    return () => clearTimeout(id);
  }, [done]);

  /** Run one of the preview buttons: progress on that button, then the link, copied where allowed. */
  const runPreview = async (which: "replay" | "preview", at: number, make: (onStage: (stage: string) => void) => Promise<string>) => {
    // busy, or just done (a second click on "Link copied!" would make another clip)
    if (previewStage || done?.which === which) return;
    setPreviewError(null);
    setCopied(false);
    setDone(null);
    setBusy(which);
    let stage = which === "replay" ? "Preparing…" : "Getting ready…";
    setPreviewStage(stage);
    const onStage = (s: string) => {
      stage = s;
      setPreviewStage(s);
    };
    try {
      const link = await make(onStage);
      setPreview({ at, url: link, which });
      setWithTime(true);
      setOpen(true); // closed while it worked: show the link
      // copied straight away where the browser still allows it this long after the click; else Copy does
      const copiedNow = await (navigator.clipboard?.writeText(link).then(() => true, () => false) ?? false);
      setCopied(copiedNow);
      setDone({ which, copied: copiedNow });
    } catch (e) {
      setPreviewError(e instanceof Error ? e.message : String(e));
      setOpen(true);
      reportShareFailure({ which, stage, error: e, live: liveId, t: at, seconds: which === "replay" ? replaySecondsToShare : previewSeconds });
    } finally {
      setPreviewStage(null);
      setBusy(null);
    }
  };

  const makePreview = () => {
    if (!makePreviewLink) return;
    const from = at;
    return runPreview("preview", from, (onStage) => makePreviewLink(from, previewSeconds, onStage));
  };

  useEffect(() => {
    if (!open || !replayStatus) return;
    const id = setInterval(() => setReplay(replayStatus()), 500);
    return () => clearInterval(id);
  }, [open, replayStatus]);

  /** The last few seconds played, straight from the replay buffer. */
  const replaySecondsToShare = Math.min(previewSeconds, Math.floor(replay.seconds));
  const canReplay = !!makeReplayLink && !replay.unavailable && replaySecondsToShare >= 3;
  const showReplay = !!makeReplayLink && !!replayStatus;
  const makeReplay = () => {
    if (!makeReplayLink || !canReplay) return;
    const seconds = replaySecondsToShare;
    return runPreview("replay", at, (onStage) => makeReplayLink(seconds, onStage));
  };

  /** A preview button's icon and label: its progress while working, "Link copied!" just after. */
  const buttonFace = (which: "replay" | "preview", icon: JSX.Element, label: string) =>
    busy === which ? (
      <>
        <Loader2 size={12} className="animate-spin" /> {previewStage}
      </>
    ) : done?.which === which ? (
      <>
        <Check size={12} /> {done.copied ? "Link copied!" : "Link ready: press Copy"}
      </>
    ) : (
      <>
        {icon} {label}
      </>
    );

  const copy = async () => {
    let ok = true;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // no clipboard permission (e.g. an insecure origin): fall back to the selected text
      inputRef.current?.select();
      ok = document.execCommand("copy");
    }
    // if both failed the link stays selected for the user to copy by hand
    setCopied(ok);
    setCopyFailed(!ok);
    if (!ok) inputRef.current?.select();
  };

  const nativeShare = () => {
    navigator.share({ title: title ?? "Fes×LIVE Choreo Viewer", url }).catch((e: unknown) => {
      if (!(e instanceof DOMException && e.name === "AbortError")) console.warn("share failed", e); // AbortError = cancelled
    });
  };

  return (
    <div
      ref={rootRef}
      className="relative shrink-0"
      // keep the viewer's single-key shortcuts (Space, S, …) from firing while the popover is open
      onKeyDown={(e) => {
        if (!open) return;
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
              onClick={() => void copy()}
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
            Start at <span className="font-mono text-slate-100">{fmtSec(at)}</span>
          </label>
          {(makePreviewLink || showReplay) && (
            <div className="mt-3 border-t border-slate-700/70 pt-2.5">
              {showReplay && (
                <>
                  <button
                    type="button"
                    onClick={() => void makeReplay()}
                    disabled={(!canReplay && done?.which !== "replay") || previewStage !== null}
                    className="flex w-full items-center justify-center gap-1.5 rounded bg-amber-500/90 py-1.5 font-semibold text-black hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
                    title="Link with a video preview of what you just watched: the last seconds played, ready at once (instant replay)"
                  >
                    {buttonFace(
                      "replay",
                      <History size={12} />,
                      `Link with the last ${canReplay ? replaySecondsToShare : previewSeconds} s you watched`,
                    )}
                  </button>
                  {!canReplay && busy !== "replay" && done?.which !== "replay" && (
                    <div className="mt-1 text-[11px] leading-snug text-slate-400">
                      {replay.unavailable ??
                        "Play the live for a few seconds, and what you just watched can be linked here at once."}
                    </div>
                  )}
                  <div className="mb-1.5" />
                </>
              )}
              {makePreviewLink && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void makePreview()}
                  disabled={previewStage !== null}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded border border-slate-600 py-1.5 text-slate-200 hover:bg-slate-800 disabled:opacity-60"
                  title="Record a few seconds from this time and make a link whose Discord (and other chat) embed plays it"
                >
                  {buttonFace(
                    "preview",
                    <Film size={12} />,
                    preview?.which === "preview" && preview.at === at ? "Make the preview again" : `Link with a preview from ${fmtSec(at)}`,
                  )}
                </button>
                <select
                  value={previewSeconds}
                  onChange={(e) => setPreviewSeconds(Number(e.target.value))}
                  disabled={previewStage !== null}
                  aria-label="Preview length"
                  className="rounded border border-slate-700 bg-slate-950 px-1 py-1 text-slate-200"
                >
                  {PREVIEW_LENGTHS.map((s) => (
                    <option key={s} value={s}>{s} s</option>
                  ))}
                </select>
              </div>
              )}
              <div className="mt-1.5 text-[11px] leading-snug text-slate-400">
                {previewStage
                  ? "Records what's on screen from " + fmtSec(at) + " at 1× (camera, follow and fan cam included). Keep this tab in front."
                  : preview && preview.at === at
                    ? "Link with a video preview above. Anyone with the link can watch the clip."
                    : "For Discord and other chats: records what's on screen and plays it in the link's embed."}
              </div>
              {previewError && <div className="mt-1 text-rose-300">Couldn't make the preview: {previewError}</div>}
              {botCheckEnabled() && (
                // the notice reCAPTCHA requires when its badge is hidden (shareClip.ts botCheckToken)
                <div className="mt-1.5 text-[10px] leading-snug text-slate-500">
                  Protected by reCAPTCHA: the Google{" "}
                  <a href="https://policies.google.com/privacy" target="_blank" rel="noreferrer" className="underline hover:text-slate-300">Privacy Policy</a>{" "}
                  and{" "}
                  <a href="https://policies.google.com/terms" target="_blank" rel="noreferrer" className="underline hover:text-slate-300">Terms of Service</a>{" "}
                  apply.
                </div>
              )}
            </div>
          )}
          {copyFailed && <div className="mt-1 text-amber-300">Couldn't copy: the link is selected, press Ctrl/⌘+C.</div>}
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
