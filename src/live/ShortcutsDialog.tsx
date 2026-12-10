import { Fragment, useEffect, useRef } from "react";
import { X } from "lucide-react";

/** One shortcut: what it does and its keys (each alternative a combination, e.g. [["Shift", "←"], ["Shift", "→"]]). */
export interface Shortcut {
  what: string;
  keys: string[][];
  /** The alternatives are a range ("1–5"), not a choice ("← / →"). */
  range?: boolean;
}

export interface ShortcutGroup {
  title: string;
  rows: Shortcut[];
}

/** Mouse gestures: what a gesture does, per view. */
export interface MouseHint {
  view: string;
  gestures: string;
}

const Key = ({ k }: { k: string }) => (
  <kbd className="inline-block min-w-[1.6rem] rounded-md border border-slate-600 bg-slate-800 px-1.5 py-0.5 text-center font-mono text-[11px] leading-4 text-slate-100 shadow-[0_1px_0_#475569]">
    {k}
  </kbd>
);

/**
 * The choreo viewer's keyboard shortcuts (? or the keyboard button), laid out like YouTube's: a card of
 * sections, each row what it does and its keys as key caps. The keyboard handler in LiveViewer is the source
 * of truth; LiveViewer builds the rows, leaving out keys this live doesn't have (mirror on a talk stream, …).
 * Escape, the backdrop or the close button closes it, and so does leaving full screen (in native full screen
 * the browser takes Escape for that itself). It renders inside LiveViewer's root, the full-screen element.
 */
export function ShortcutsDialog({ groups, mouse, onClose }: {
  groups: ShortcutGroup[];
  mouse: MouseHint[];
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    // capture, and stop it there: in the viewer's own (fake) full screen Escape would leave that too
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      } else if (e.key === "Tab") {
        e.preventDefault(); // focus stays in the dialog (its one control) rather than reaching the viewer behind it
        closeRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onClose);
    document.addEventListener("webkitfullscreenchange", onClose);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("fullscreenchange", onClose);
      document.removeEventListener("webkitfullscreenchange", onClose);
      before?.focus?.();
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onClick={(e) => e.stopPropagation()}
        className="max-h-[85vh] w-[min(52rem,100%)] overflow-y-auto rounded-xl bg-slate-900 p-5 text-sm text-slate-200 shadow-2xl ring-1 ring-slate-700"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Keyboard shortcuts</h2>
          <button ref={closeRef} onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white" aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="gap-8 sm:columns-2">
          {groups.map((g) => (
            <section key={g.title} className="mb-5 break-inside-avoid">
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-400">{g.title}</h3>
              {g.rows.map((r) => (
                <div key={r.what} className="flex items-center justify-between gap-4 border-b border-slate-800 py-1.5 last:border-b-0">
                  <span className="text-slate-300">{r.what}</span>
                  <span className="flex shrink-0 items-center gap-1 text-xs text-slate-500">
                    {r.keys.map((combo, i) => (
                      <Fragment key={i}>
                        {i > 0 && <span className="px-0.5">{r.range ? "–" : "/"}</span>}
                        {combo.map((k, j) => (
                          <Fragment key={k}>
                            {j > 0 && <span>+</span>}
                            <Key k={k} />
                          </Fragment>
                        ))}
                      </Fragment>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
          <section className="mb-5 break-inside-avoid">
            <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-slate-400">Mouse</h3>
            {mouse.map((m) => (
              <div key={m.view} className="border-b border-slate-800 py-1.5 last:border-b-0">
                <div className="text-slate-300">{m.view}</div>
                <div className="text-xs text-slate-500">{m.gestures}</div>
              </div>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}
