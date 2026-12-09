/**
 * Which timeline each stretch of a live plays, for the venue lighting (stageLighting.ts) and the moving
 * lights (dmx.ts). A segment whose timeline is missing from the export (gone from the dump, no stand-in:
 * the exporters leave it out, unlike a timeline that exists but has nothing for them) plays the export's
 * `fallback` timeline when it names one (export_live_lighting.py / export_live_dmx.py --fallback, the
 * hall's pre-show house lights). Consecutive such segments, and the time before the first segment, form
 * one fallback stretch, so the fallback runs on instead of restarting at every boundary.
 */
export interface Segment {
  start: number;
  timeline: string;
  /** Plays the fallback in place of its own (missing) timeline. */
  fallback?: boolean;
}

export function resolveSegments(
  segments: { start: number; timeline: string }[],
  exported: (timeline: string) => boolean,
  fallback: string | undefined,
): Segment[] {
  if (!fallback || !exported(fallback)) return segments;
  const out: Segment[] = [];
  const first = segments[0]?.start ?? 0;
  if (first > 0) out.push({ start: 0, timeline: fallback, fallback: true }); // the pre-show, from the video's start
  for (const s of segments) {
    if (exported(s.timeline)) out.push(s);
    else if (!out[out.length - 1]?.fallback) out.push({ start: s.start, timeline: fallback, fallback: true });
  }
  return out;
}
