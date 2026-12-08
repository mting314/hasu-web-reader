import { useSyncExternalStore } from "react";
import type { DialogueTurn } from "./types/scenario";

/**
 * The reader's personal library: line bookmarks (with an optional note) and the last line read in
 * each part. Device-local, in `localStorage["hasu-reader.library.v1"]`, with a JSON export/import
 * to move it between browsers (the site is static: no accounts). Cleista has neither; its only
 * "bookmark" is the URL (`?line=N`), which this reader also keeps (`?story=…&line=N`).
 *
 * Lines are stored by `lineNumber` plus `textJp`: a rebuild of the scenarios can shift line
 * numbers, so `resolveLine` looks for the stored Japanese text near the stored number.
 */

export interface LineRef {
  scriptId: string;
  lineNumber: number;
  scriptLineNum: number;
  textJp: string;
}

export interface Bookmark extends LineRef {
  /** unique per bookmark (`${scriptId}:${lineNumber}:<time>`); not used to find its line */
  id: string;
  /** snapshot for the bookmarks list, so it can be shown without loading the part */
  speakerEn: string;
  speakerJp: string;
  excerptEn: string;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export interface PartProgress extends LineRef {
  totalTurns: number;
  /** reached the last line at least once (stays set when the part is read again) */
  finished: boolean;
  updatedAt: number;
}

export interface LibraryV1 {
  v: 1;
  bookmarks: Bookmark[];
  progress: Record<string, PartProgress>;
}

const STORAGE_KEY = "hasu-reader.library.v1";
const EXCERPT_MAX = 120;
const EMPTY: LibraryV1 = { v: 1, bookmarks: [], progress: {} };

function load(): LibraryV1 {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY;
    return sanitize(JSON.parse(raw)) ?? EMPTY;
  } catch {
    return EMPTY;
  }
}

let library: LibraryV1 = load();
const listeners = new Set<() => void>();

function commit(next: LibraryV1) {
  library = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // storage full or unavailable (private mode): keep it for this session only
  }
  listeners.forEach((l) => l());
}

if (typeof window !== "undefined") {
  // another tab changed it
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    library = load();
    listeners.forEach((l) => l());
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useReaderLibrary(): LibraryV1 {
  return useSyncExternalStore(subscribe, () => library);
}

export function getLibrary(): LibraryV1 {
  return library;
}

// (declarations, not arrow consts: `load()` runs at module init, above them)
function isStr(v: unknown): v is string {
  return typeof v === "string";
}
function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function sanitizeLineRef(o: Record<string, unknown>): LineRef | null {
  if (!isStr(o.scriptId) || !isNum(o.lineNumber)) return null;
  return {
    scriptId: o.scriptId,
    lineNumber: o.lineNumber,
    scriptLineNum: isNum(o.scriptLineNum) ? o.scriptLineNum : 0,
    textJp: isStr(o.textJp) ? o.textJp : "",
  };
}

/** A well-formed library from parsed JSON, dropping malformed entries; null if it isn't one. */
function sanitize(data: unknown): LibraryV1 | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.v !== 1) return null;
  const bookmarks: Bookmark[] = [];
  for (const raw of Array.isArray(d.bookmarks) ? d.bookmarks : []) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const ref = sanitizeLineRef(o);
    if (!ref) continue;
    const now = Date.now();
    bookmarks.push({
      ...ref,
      id: isStr(o.id) ? o.id : `${ref.scriptId}:${ref.lineNumber}`,
      speakerEn: isStr(o.speakerEn) ? o.speakerEn : "",
      speakerJp: isStr(o.speakerJp) ? o.speakerJp : "",
      excerptEn: isStr(o.excerptEn) ? o.excerptEn : "",
      note: isStr(o.note) ? o.note : "",
      createdAt: isNum(o.createdAt) ? o.createdAt : now,
      updatedAt: isNum(o.updatedAt) ? o.updatedAt : now,
    });
  }
  const progress: Record<string, PartProgress> = {};
  const rawProgress = d.progress && typeof d.progress === "object" ? (d.progress as Record<string, unknown>) : {};
  for (const [scriptId, raw] of Object.entries(rawProgress)) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const ref = sanitizeLineRef({ ...o, scriptId });
    if (!ref || !isNum(o.totalTurns)) continue;
    progress[scriptId] = {
      ...ref,
      totalTurns: o.totalTurns,
      finished: o.finished === true,
      updatedAt: isNum(o.updatedAt) ? o.updatedAt : 0,
    };
  }
  return { v: 1, bookmarks, progress };
}

function lineRefOf(scriptId: string, turn: DialogueTurn): LineRef {
  return { scriptId, lineNumber: turn.lineNumber, scriptLineNum: turn.scriptLineNum, textJp: turn.textJp };
}

/**
 * The index in `turns` of a stored line: the turn at its line number if the Japanese text still
 * matches, else the nearest turn with that text, else the line number clamped to the part.
 */
export function resolveLine(ref: LineRef, turns: DialogueTurn[]): number {
  if (turns.length === 0) return 0;
  const clamped = Math.min(turns.length - 1, Math.max(0, ref.lineNumber - 1));
  if (!ref.textJp || turns[clamped].textJp === ref.textJp) return clamped;
  let best = -1;
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].textJp !== ref.textJp) continue;
    if (best < 0 || Math.abs(i - clamped) < Math.abs(best - clamped)) best = i;
  }
  return best >= 0 ? best : clamped;
}

/**
 * Bookmarks of one part, keyed by the index of the turn they resolve to (after a rebuild two can
 * land on the same line).
 */
export function bookmarksByTurn(lib: LibraryV1, scriptId: string, turns: DialogueTurn[]): Map<number, Bookmark[]> {
  const out = new Map<number, Bookmark[]>();
  for (const b of lib.bookmarks) {
    if (b.scriptId !== scriptId) continue;
    const index = resolveLine(b, turns);
    out.set(index, [...(out.get(index) ?? []), b]);
  }
  return out;
}

export function addBookmark(scriptId: string, turn: DialogueTurn, excerptEn: string) {
  const now = Date.now();
  const text = excerptEn.replace(/\s+/g, " ").trim();
  const bookmark: Bookmark = {
    ...lineRefOf(scriptId, turn),
    id: `${scriptId}:${turn.lineNumber}:${now.toString(36)}`,
    speakerEn: turn.speakerEn,
    speakerJp: turn.speakerJp,
    excerptEn: text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX - 1)}…` : text,
    note: "",
    createdAt: now,
    updatedAt: now,
  };
  commit({ ...library, bookmarks: [...library.bookmarks, bookmark] });
}

export function removeBookmark(id: string) {
  commit({ ...library, bookmarks: library.bookmarks.filter((b) => b.id !== id) });
}

export function updateBookmarkNote(id: string, note: string) {
  commit({
    ...library,
    bookmarks: library.bookmarks.map((b) => (b.id === id ? { ...b, note, updatedAt: Date.now() } : b)),
  });
}

export function recordProgress(scriptId: string, turn: DialogueTurn, totalTurns: number) {
  // Written even when the line is unchanged: reopening a part at its saved line makes it the
  // most recent one.
  const prev = library.progress[scriptId];
  const entry: PartProgress = {
    ...lineRefOf(scriptId, turn),
    totalTurns,
    finished: Boolean(prev?.finished) || turn.lineNumber >= totalTurns,
    updatedAt: Date.now(),
  };
  commit({ ...library, progress: { ...library.progress, [scriptId]: entry } });
}

/** Whether opening this part should go back to its saved line: started, and not at the end. */
export function isMidPart(p: PartProgress | undefined): p is PartProgress {
  return Boolean(p && p.lineNumber > 1 && p.lineNumber < p.totalTurns);
}

/**
 * The part to continue: the most recent one left mid-way. Glancing at another part (saved at
 * line 1) or finishing one doesn't hide a part still in progress.
 */
export function lastRead(lib: LibraryV1 = library): PartProgress | null {
  let best: PartProgress | null = null;
  for (const p of Object.values(lib.progress)) {
    if (isMidPart(p) && (!best || p.updatedAt > best.updatedAt)) best = p;
  }
  return best;
}

export function exportLibrary(): string {
  return JSON.stringify(library, null, 2);
}

/** Merges an exported library in (the newer entry wins). Throws if the JSON isn't one. */
export function importLibrary(json: string): { bookmarks: number; progress: number } {
  const incoming = sanitize(JSON.parse(json));
  if (!incoming) throw new Error("Not a hasu-web-reader bookmarks file");
  const byId = new Map(library.bookmarks.map((b) => [b.id, b]));
  let bookmarks = 0;
  for (const b of incoming.bookmarks) {
    const cur = byId.get(b.id);
    if (cur && cur.updatedAt >= b.updatedAt) continue;
    byId.set(b.id, b);
    bookmarks++;
  }
  const progress = { ...library.progress };
  let progressCount = 0;
  for (const [id, p] of Object.entries(incoming.progress)) {
    const cur = progress[id];
    if (cur && cur.updatedAt >= p.updatedAt) continue;
    progress[id] = { ...p, finished: p.finished || Boolean(cur?.finished) };
    progressCount++;
  }
  commit({ v: 1, bookmarks: [...byId.values()], progress });
  return { bookmarks, progress: progressCount };
}
