import type { CSSProperties } from "react";
import { MEMBER_COLORS, MEMBER_NAMES_EN } from "./memberColors";
import type { SubCue, SubMode, SubStyle } from "./subtitles";

/**
 * Subtitles over the With×MEETS picture. In the box and outline styles the speaker is shown by colour
 * rather than a name label (as autosub does), so the lines take less of the picture:
 * - outline (autosub, docs/speaker_colors.md there): white text outlined in the member's colour, which
 *   reads equally well for every colour, with a thin dark ring outside it; colours too light for that
 *   (Kosuzu's yellow, Ginko's pale blue) are deepened, hue kept;
 * - box (YouTube, the default): text in the member's colour on a translucent dark box, too-dark colours
 *   lightened;
 * - named: the first look, the speaker's name in her colour before the line, larger outlined text, the
 *   Japanese under the English.
 * Sized in container units of its own box, so they scale with the 16:9 or 9:16 frame.
 * English + 日本語 puts the languages side by side in a wide frame (the story reader's layout, a row per
 * cue on screen) and English over smaller Japanese in a narrow one (index.css `.live-subs-wide/-narrow`).
 */
export function LiveSubtitles({ cues, mode, lift = 0, style = "box" }: {
  cues: SubCue[];
  mode: SubMode;
  /** Pixels to keep clear at the bottom of the picture (full screen's scrub bar over it). */
  lift?: number;
  style?: SubStyle;
}) {
  if (mode === "off" || !cues.length) return null;
  if (style === "named") return <Named cues={cues} mode={mode} lift={lift} />;
  const backdrop = style === "outline" ? "bg-gradient-to-t from-slate-950/60 via-slate-950/25 to-transparent pt-[6%]" : "";
  // keyed by position among the cues on screen: two cues can share a start and a speaker
  const line = (i: number, c: SubCue, text: string, ja?: boolean, small?: boolean) => (
    <Line key={`${i}-${ja ? "ja" : "en"}`} cue={c} text={text} ja={ja} small={small} style={style} />
  );
  return (
    <div className="pointer-events-none absolute inset-0 [container-type:size]">
      <div
        className={`absolute inset-x-0 px-[6%] pb-[4%] transition-[bottom] duration-300 ${backdrop}`}
        style={{ bottom: lift }}
      >
        {mode === "both" ? (
          <>
            <div className="live-subs-wide">
              {/* two cells per cue, an empty one for a missing language, so the columns stay aligned */}
              {cues.flatMap((c, i) => [
                c.en ? line(i, c, c.en) : <span key={`${i}-en`} />,
                c.ja ? line(i, c, c.ja, true) : <span key={`${i}-ja`} />,
              ])}
            </div>
            <div className="live-subs-narrow">
              {cues.map((c, i) => (
                <div key={i} className="flex flex-col items-center gap-[0.5cqmin] text-center">
                  {line(i, c, c.en)}
                  {line(i, c, c.ja, true, true)}
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center gap-[1.6cqmin] text-center">
            {cues.map((c, i) => line(i, c, mode === "ja" ? c.ja : c.en, mode === "ja"))}
          </div>
        )}
      </div>
    </div>
  );
}

/** The first look: a block per cue, the name in her colour before the English, the Japanese under it. */
function Named({ cues, mode, lift }: { cues: SubCue[]; mode: SubMode; lift: number }) {
  return (
    <div className="pointer-events-none absolute inset-0 [container-type:size]">
      <div
        className="absolute inset-x-0 flex flex-col items-center gap-[1.6cqmin] px-[6%] pb-[5%] transition-[bottom] duration-300"
        style={{ bottom: lift }}
      >
        {cues.map((c, i) => {
          const name = c.c !== null ? MEMBER_NAMES_EN[c.c] : undefined;
          const tag = name && (
            <span className="mr-[0.4em] font-bold" style={{ color: MEMBER_COLORS[c.c as number] }}>
              {name}
            </span>
          );
          const showEn = mode !== "ja" && c.en;
          const showJa = mode !== "en" && c.ja;
          return (
            <div key={i} className="cleista-stroke max-w-full text-center font-semibold leading-snug text-white">
              {showEn && (
                <div className="whitespace-pre-line text-[clamp(14px,4.2cqmin,40px)]">
                  {tag}
                  {c.en}
                </div>
              )}
              {showJa && (
                <div lang="ja" className={`font-jp ${showEn ? "text-[clamp(12px,3.3cqmin,32px)] text-slate-100" : "text-[clamp(14px,4.2cqmin,40px)]"}`}>
                  {!showEn && tag}
                  {c.ja}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Line({ cue, text, ja, small, style }: { cue: SubCue; text: string; ja?: boolean; small?: boolean; style: SubStyle }) {
  if (!text) return null;
  const size = small ? "text-[clamp(11px,2.8cqmin,28px)]" : "text-[clamp(13px,3.4cqmin,34px)]";
  const color = cue.c !== null ? MEMBER_COLORS[cue.c] : undefined;
  const lang = ja ? "ja" : undefined;
  const font = `whitespace-pre-line font-semibold leading-snug ${ja ? "font-jp" : ""} ${size}`;
  if (style === "box") {
    // one continuous box per line of dialogue, its wrapped lines inside it (YouTube's caption block has no
    // gaps between rows; boxing each row on its own can't be made to touch for every font)
    return (
      <p lang={lang} className={font}>
        <span
          className="inline-block max-w-full rounded-[0.2em] bg-black/80 px-[0.4em] py-[0.1em]"
          style={{ color: color ? atLeast(color, 0.42) : "#fff" }}
        >
          {text}
        </span>
      </p>
    );
  }
  return (
    <p
      lang={lang}
      className={`${font} text-white ${color ? "" : "cleista-stroke"}`}
      style={color ? outline(atMost(color, 0.4)) : undefined}
    >
      {text}
    </p>
  );
}

/**
 * White text ringed in the speaker's colour, then a thin dark ring and a soft shadow. In em, so the ring
 * keeps its weight on the smaller Japanese line instead of swallowing it.
 */
function outline(color: string): CSSProperties {
  const ring = (r: number, c: string) =>
    [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, -1.2], [0, 1.2], [-1.2, 0], [1.2, 0]]
      .map(([x, y]) => `${(x * r).toFixed(3)}em ${(y * r).toFixed(3)}em 0 ${c}`)
      .join(", ");
  return { textShadow: `${ring(0.05, color)}, ${ring(0.085, "rgba(10,14,22,0.85)")}, 0 0.1em 0.25em rgba(0,0,0,0.7)` };
}

// --- colour: a member's colour moved in HSL lightness (hue and saturation kept) to a luminance bound ---

type Rgb = [number, number, number];
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = ([r, g, b]: Rgb) => 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
const fromHex = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;
const toHex = (rgb: Rgb) => "#" + rgb.map((c) => Math.round(c * 255).toString(16).padStart(2, "0")).join("");

function toHsl([r, g, b]: Rgb): Rgb {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min, s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function fromHsl([h, s, l]: Rgb): Rgb {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t: number) => {
    t = (t + 1) % 1;
    return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}

const cache = new Map<string, string>();

/** The colour darkened until its luminance is at most `max`: an outline around white text needs contrast. */
function atMost(hex: string, max: number): string {
  return shift(hex, max, -1);
}

/** The colour lightened until its luminance is at least `min`: text on a dark box needs to stand out. */
function atLeast(hex: string, min: number): string {
  return shift(hex, min, 1);
}

function shift(hex: string, bound: number, dir: 1 | -1): string {
  const key = `${hex}:${bound}:${dir}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const [h, s, l0] = toHsl(fromHex(hex));
  const wrong = (l: number) => (dir < 0 ? luminance(fromHsl([h, s, l])) > bound : luminance(fromHsl([h, s, l])) < bound);
  let l = l0;
  while (wrong(l) && l > 0.15 && l < 0.95) l += dir * 0.01;
  const out = toHex(fromHsl([h, s, l]));
  cache.set(key, out);
  return out;
}
