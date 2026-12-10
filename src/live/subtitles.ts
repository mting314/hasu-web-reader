/**
 * With×MEETS subtitles: live/<id>/subs.json (scripts/withmeets_subs.py), machine transcribed and
 * translated by autosub. Times are archive-video seconds, the audio's own clock, like every other time
 * in index.json.
 */

export interface SubCue {
  s: number;
  e: number;
  /** Character id of the speaker, or null when unknown. */
  c: number | null;
  ja: string;
  en: string;
  /** A backchannel (うん, はい …): hidden while another member's line is up. */
  r?: boolean;
}

export interface Subtitles {
  version: number;
  /** The longest cue's length (seconds), worked out on load: how far back a cue still on screen can start. */
  maxDur?: number;
  /** The models that made them; `auto` = not checked by a person. */
  source: { asr?: string; mt?: string; auto?: boolean };
  cues: SubCue[];
}

export type SubMode = "off" | "en" | "ja" | "both";
export const SUB_MODES: { value: SubMode; label: string }[] = [
  { value: "en", label: "English" },
  { value: "ja", label: "日本語" },
  { value: "both", label: "English + 日本語" },
  { value: "off", label: "Off" },
];

/**
 * How a line is drawn: YouTube's (text in the speaker's colour on a translucent dark box, the default),
 * white text outlined in the speaker's colour (autosub's), or the first look: the speaker's name before
 * the line, in larger outlined text.
 */
export type SubStyle = "box" | "outline" | "named";
export const SUB_STYLES: { value: SubStyle; label: string; title: string }[] = [
  { value: "box", label: "Boxed (YouTube)", title: "Text in the speaker's colour on a translucent dark box" },
  { value: "outline", label: "Outlined", title: "White text outlined in the speaker's colour" },
  { value: "named", label: "Names (large)", title: "The speaker's name before each line, in larger text" },
];
export const SUB_STYLE_STORAGE_KEY = "live-viewer:subtitle-style";

/** The language choice is the viewer's, not the live's: one key for every stream. */
export const SUB_MODE_STORAGE_KEY = "live-viewer:subtitles";
/** The language to come back to when subtitles are switched back on. */
export const SUB_LAST_STORAGE_KEY = "live-viewer:subtitles-last";

export async function loadSubtitles(url: string): Promise<Subtitles> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`subs.json: HTTP ${r.status}`);
  const subs = (await r.json()) as Subtitles;
  subs.cues.sort((a, b) => a.s - b.s);
  subs.maxDur = subs.cues.reduce((m, c) => Math.max(m, c.e - c.s), 0);
  return subs;
}

/**
 * The cues on screen at time t, oldest first, at most `max` (the latest when several overlap). A
 * backchannel under another member's line is left out: it would stack an "Uh-huh." under the sentence.
 */
export function activeCues(cues: SubCue[], t: number, max = 2, maxDur = 30): SubCue[] {
  // last cue starting at or before t
  let lo = 0;
  let hi = cues.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].s <= t) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const on: SubCue[] = [];
  // back to the earliest start a cue still on screen can have (backchannels inside a long sentence can
  // be many, so a fixed number of steps back isn't enough)
  for (let i = last; i >= 0 && cues[i].s > t - maxDur - 0.001; i--) {
    if (cues[i].e > t) on.unshift(cues[i]);
  }
  const shown = on.filter((c) => !c.r || !on.some((o) => !o.r && o.c !== c.c));
  return shown.slice(-max);
}
