import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bookmark as BookmarkIcon, Download, Play, Trash2, Upload, X } from "lucide-react";
import type { EpisodeSummary } from "../types/scenario";
import { episodePartLabel } from "../storySlug";
import {
  Bookmark,
  LibraryV1,
  LineRef,
  exportLibrary,
  importLibrary,
  lastRead,
  removeBookmark,
  updateBookmarkNote,
} from "../readerLibrary";

interface BookmarksPanelProps {
  library: LibraryV1;
  catalog: EpisodeSummary[];
  onOpen: (ref: LineRef) => void;
  onClose: () => void;
}

const partTitle = (scriptId: string, ep: EpisodeSummary | undefined) =>
  ep ? `${ep.seriesTitleEn || ep.seriesTitleJp} · ${ep.partTitleEn || ep.partTitleJp}` : episodePartLabel(scriptId);

const BookmarkRow: React.FC<{ bookmark: Bookmark; readable: boolean; onOpen: () => void }> = ({
  bookmark: b,
  readable,
  onOpen,
}) => {
  // Saved as it's typed: closing the panel (Escape) unmounts the field without a blur.
  const [note, setNote] = useState(b.note);
  useEffect(() => setNote(b.note), [b.note]);
  return (
    <li className="group rounded-xl border border-slate-800 bg-[#0c131f] p-3">
      <div className="flex items-start gap-2">
        <button
          type="button"
          disabled={!readable}
          onClick={onOpen}
          title={readable ? `Go to line ${b.lineNumber}` : "This part isn't in the reader any more"}
          className="min-w-0 flex-1 text-left disabled:cursor-not-allowed disabled:opacity-50"
        >
          <div className="flex items-baseline gap-2 text-xs">
            <span className="font-bold text-slate-200">{b.speakerEn || b.speakerJp || "Narration"}</span>
            <span className="font-mono text-[11px] text-slate-500">#{b.lineNumber}</span>
          </div>
          <p className="mt-0.5 text-sm text-slate-300 group-hover:text-white">{b.excerptEn || b.textJp}</p>
          {b.excerptEn && b.textJp && <p className="mt-0.5 font-jp text-xs text-slate-500 line-clamp-1">{b.textJp}</p>}
        </button>
        <button
          type="button"
          onClick={() => removeBookmark(b.id)}
          aria-label="Remove bookmark"
          title="Remove bookmark"
          className="rounded-lg p-1 text-slate-500 hover:bg-slate-800 hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
      <textarea
        value={note}
        onChange={(e) => {
          setNote(e.target.value);
          updateBookmarkNote(b.id, e.target.value);
        }}
        placeholder="Add a note…"
        rows={note ? 2 : 1}
        aria-label={`Note for line ${b.lineNumber}`}
        className="mt-2 w-full resize-y rounded-lg border border-slate-800 bg-[#0f1724] px-2 py-1 text-xs text-slate-200 placeholder:text-slate-500 focus:border-[#7c9ff5]/70 focus:outline-none"
      />
    </li>
  );
};

/** Bookmarked lines grouped by part, the part to continue, and export / import. */
export const BookmarksPanel: React.FC<BookmarksPanelProps> = ({ library, catalog, onOpen, onClose }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const fileRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<string | null>(null);

  const byScript = new Map(catalog.map((ep) => [ep.scriptId, ep]));
  const order = new Map(catalog.map((ep, i) => [ep.scriptId, i]));
  const groups = new Map<string, Bookmark[]>();
  for (const b of library.bookmarks) {
    const list = groups.get(b.scriptId) ?? [];
    list.push(b);
    groups.set(b.scriptId, list);
  }
  // story order; parts the catalog no longer has go last
  const groupIds = [...groups.keys()].sort(
    (a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || a.localeCompare(b)
  );
  const resume = lastRead(library);
  const resumeEp = resume ? byScript.get(resume.scriptId) : undefined;

  const doExport = () => {
    const blob = new Blob([exportLibrary()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `hasu-reader-bookmarks-${new Date().toISOString().slice(0, 10)}.json`;
    // attached and revoked later: Firefox and older Safari drop a detached / revoked download
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const doImport = async (file: File) => {
    try {
      const n = importLibrary(await file.text());
      setStatus(`Imported ${n.bookmarks} bookmark${n.bookmarks === 1 ? "" : "s"} and ${n.progress} part position${n.progress === 1 ? "" : "s"}.`);
    } catch (e) {
      setStatus(`Couldn't import: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[900] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Bookmarks"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-[#0f131c] text-sm text-slate-200 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3 p-5 pb-3">
          <div>
            <h2 className="text-base font-semibold text-white">Bookmarks</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Saved in this browser. Press <kbd className="rounded bg-slate-800 px-1 font-mono">B</kbd> to bookmark
              the current line; use Export to move them to another device.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close bookmarks"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">
          {resume && resumeEp && (
            <section>
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#9db8ff]">Continue reading</h3>
              <button
                type="button"
                onClick={() => onOpen(resume)}
                className="mt-2 flex w-full items-center gap-3 rounded-xl border border-[#7c9ff5]/40 bg-[#7c9ff5]/10 p-3 text-left transition hover:bg-[#7c9ff5]/20"
              >
                <Play className="h-4 w-4 shrink-0 text-[#9db8ff]" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold text-white">{partTitle(resume.scriptId, resumeEp)}</div>
                  <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                    <span className="h-1 flex-1 overflow-hidden rounded-full bg-slate-800">
                      <span
                        className="block h-full rounded-full bg-[#7c9ff5]"
                        style={{ width: `${(100 * resume.lineNumber) / Math.max(1, resume.totalTurns)}%` }}
                      />
                    </span>
                    <span className="shrink-0 tabular-nums">
                      line {resume.lineNumber} / {resume.totalTurns}
                    </span>
                  </div>
                </div>
              </button>
            </section>
          )}

          {groupIds.length === 0 ? (
            <p className="mt-5 flex items-center gap-2 text-slate-400">
              <BookmarkIcon className="h-4 w-4" />
              No bookmarks yet. Use the bookmark button on a line or in the player.
            </p>
          ) : (
            groupIds.map((scriptId) => {
              const ep = byScript.get(scriptId);
              const list = [...groups.get(scriptId)!].sort((a, b) => a.lineNumber - b.lineNumber);
              return (
                <section key={scriptId} className="mt-5">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#9db8ff]">
                    {episodePartLabel(scriptId)}
                    {ep && <span className="ml-2 normal-case tracking-normal text-slate-400">{partTitle(scriptId, ep)}</span>}
                  </h3>
                  <ul className="mt-2 space-y-2">
                    {list.map((b) => (
                      <BookmarkRow key={b.id} bookmark={b} readable={Boolean(ep)} onOpen={() => onOpen(b)} />
                    ))}
                  </ul>
                </section>
              );
            })
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 px-5 py-3">
          <button
            type="button"
            onClick={doExport}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-[#111927] px-3 py-1.5 text-xs text-slate-200 hover:bg-[#182336]"
          >
            <Download className="h-3.5 w-3.5 text-[#7c9ff5]" />
            Export
          </button>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-[#111927] px-3 py-1.5 text-xs text-slate-200 hover:bg-[#182336]"
          >
            <Upload className="h-3.5 w-3.5 text-[#7c9ff5]" />
            Import
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void doImport(file);
            }}
          />
          {status && <span className="text-xs text-slate-400">{status}</span>}
        </div>
      </div>
    </div>,
    document.fullscreenElement ?? document.body
  );
};
