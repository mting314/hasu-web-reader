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
