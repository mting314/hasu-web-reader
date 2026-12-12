/** "m:ss.s" for a time in seconds ("--:--.-" for null). Rounds to tenths first, so 59.96 s is "1:00.0". */
export function fmt(t: number | null): string {
  if (t === null || !Number.isFinite(t)) return "--:--.-";
  const tenths = Math.round(Math.max(0, t) * 10);
  const m = Math.floor(tenths / 600);
  return `${m}:${((tenths - m * 600) / 10).toFixed(1).padStart(4, "0")}`;
}

/** "m:ss" for whole seconds (rounded, so it agrees with `fmt`); minutes keep counting past an hour like the transport's. */
export function fmtSec(t: number): string {
  const s = Math.round(Math.max(0, t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * A video player's clock, as YouTube's mobile player shows it: whole seconds counted down (the second you're in),
 * "h:mm:ss" when the whole runs an hour or more (so the time and the total line up), else "m:ss".
 */
export function fmtClock(t: number, total: number): string {
  const s = Math.floor(Math.max(0, t));
  const ss = String(s % 60).padStart(2, "0");
  if (total < 3600) return `${Math.floor(s / 60)}:${ss}`;
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${ss}`;
}
