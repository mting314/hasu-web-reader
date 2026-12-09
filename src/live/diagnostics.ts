/**
 * On-device crash detection for the choreo viewer. iOS kills a tab that runs out of memory and
 * reloads it ("A problem repeatedly occurred"), with no error the page can catch, and Safari has no
 * memory API. So the viewer leaves a marker in localStorage while it's open and visible, refreshed
 * every HEARTBEAT_MS with its latest stats and recent actions, and clears it when the page is hidden
 * or closed normally. A marker still there at the next load means the last visit died while on
 * screen: it becomes a crash report, kept on this device only (the last MAX_REPORTS), which the viewer
 * reacts to (lighter quality) and the debug overlay (`?debug=1`) shows.
 */
import type { StageDiagnostics } from "./LiveStage";

const SESSION_KEY = "live-viewer:session";
const REPORTS_KEY = "live-viewer:crash-reports";
const MAX_REPORTS = 5;
const MAX_ACTIONS = 12;
export const HEARTBEAT_MS = 3000;

export interface CrashReport {
  /** When the crashed visit was last heard from (ms since epoch). */
  at: number;
  live: string;
  /** Seconds the visit had been open. */
  uptime: number;
  quality: string;
  stats: StageDiagnostics | null;
  /** The last few actions, newest last ("seek 47:32", "play", …), with seconds before the crash. */
  actions: string[];
  userAgent: string;
}

interface Session {
  startedAt: number;
  beatAt: number;
  live: string;
  quality: string;
  stats: StageDiagnostics | null;
  actions: { at: number; what: string }[];
}

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or blocked: diagnostics are best effort
  }
}

export function crashReports(): CrashReport[] {
  return read<CrashReport[]>(REPORTS_KEY) ?? [];
}

export function clearCrashReports() {
  try {
    localStorage.removeItem(REPORTS_KEY);
  } catch {
    // ignore
  }
}

/**
 * Starts the marker for this visit. Returns the report of the previous visit if it died on screen.
 * Call once per page load; stop() on unmount.
 */
export class CrashGuard {
  readonly previousCrash: CrashReport | null;
  private session: Session;
  private lastWrite = 0;
  private visible = typeof document === "undefined" || document.visibilityState === "visible";

  constructor(live: string, quality: string) {
    const left = read<Session>(SESSION_KEY);
    this.previousCrash = left ? toReport(left) : null;
    if (this.previousCrash) write(REPORTS_KEY, [...crashReports(), this.previousCrash].slice(-MAX_REPORTS));
    const now = Date.now();
    this.session = { startedAt: now, beatAt: now, live, quality, stats: null, actions: [] };
    if (this.visible) write(SESSION_KEY, this.session);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("pagehide", this.onHide);
  }

  /** Something the user did, kept in the marker (the last MAX_ACTIONS). */
  note(what: string) {
    this.session.actions.push({ at: Date.now(), what });
    if (this.session.actions.length > MAX_ACTIONS) this.session.actions.shift();
  }

  /** Refresh the marker with the latest stats (written at most every HEARTBEAT_MS). */
  beat(stats: StageDiagnostics, quality: string) {
    this.session.stats = stats;
    this.session.quality = quality;
    const now = Date.now();
    if (!this.visible || now - this.lastWrite < HEARTBEAT_MS) return;
    this.lastWrite = now;
    this.session.beatAt = now;
    write(SESSION_KEY, this.session);
  }

  stop() {
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("pagehide", this.onHide);
    this.clear();
  }

  // a hidden tab can be discarded by the system without having crashed: only an on-screen death counts
  private onVisibility = () => {
    this.visible = document.visibilityState === "visible";
    if (this.visible) {
      this.session.beatAt = Date.now();
      write(SESSION_KEY, this.session);
    } else this.clear();
  };

  private onHide = () => this.clear();

  private clear() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {
      // ignore
    }
  }
}

function toReport(s: Session): CrashReport {
  return {
    at: s.beatAt,
    live: s.live,
    uptime: Math.round((s.beatAt - s.startedAt) / 1000),
    quality: s.quality,
    stats: s.stats,
    actions: s.actions.map((a) => `${a.what} (${Math.max(0, Math.round((s.beatAt - a.at) / 1000))} s before)`),
    userAgent: navigator.userAgent,
  };
}
