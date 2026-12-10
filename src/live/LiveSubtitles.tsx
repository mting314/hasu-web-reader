import type { CSSProperties } from "react";
import { MEMBER_COLORS } from "./memberColors";
import type { SubCue, SubMode } from "./subtitles";

/**
 * Subtitles over the With×MEETS picture. Who is speaking is the outline's colour, the way autosub styles
 * its subtitles (docs/speaker_colors.md there): white text outlined in the member's colour, which reads
 * equally well for every colour (a dark one is unreadable as a fill), with a thin dark ring outside it so
 * the light ones still stand off the bright rooms. No name labels, so the lines take less of the picture.
 * Sized in container units of its own box, so they scale with the 16:9 or 9:16 frame.
 * English + 日本語 puts the languages side by side in a wide frame (the story reader's layout, a row per
 * cue on screen) and English over smaller Japanese in a narrow one (index.css `.live-subs-wide/-narrow`).
 */
export function LiveSubtitles({ cues, mode, raised }: {
  cues: SubCue[];
  mode: SubMode;
  /** Lift above the transport bar drawn over the picture (full screen, controls showing). */
  raised?: boolean;
}) {
  if (mode === "off" || !cues.length) return null;
  const box = `absolute inset-x-0 bg-gradient-to-t from-slate-950/60 via-slate-950/25 to-transparent px-[6%] pb-[4%] pt-[6%] transition-[bottom] duration-300 ${raised ? "bottom-[22%]" : "bottom-0"}`;
  return (
    <div className="pointer-events-none absolute inset-0 [container-type:size]">
      <div className={box}>
        {mode === "both" ? (
          <>
            <div className="live-subs-wide">
              {cues.map((c) => (
                <BilingualCue key={`${c.s}-${c.c}`} cue={c} />
              ))}
            </div>
            <div className="live-subs-narrow">
              {cues.map((c) => (
                <div key={`${c.s}-${c.c}`} className="text-center">
                  <Line cue={c} text={c.en} />
                  <Line cue={c} text={c.ja} ja small />
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center gap-[1.6cqmin] text-center">
            {cues.map((c) => (
              <Line key={`${c.s}-${c.c}`} cue={c} text={mode === "ja" ? c.ja : c.en} ja={mode === "ja"} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** One cue in the wide layout: its English and Japanese side by side. */
function BilingualCue({ cue }: { cue: SubCue }) {
  return (
    <>
      <Line cue={cue} text={cue.en} />
      <Line cue={cue} text={cue.ja} ja />
    </>
  );
}

function Line({ cue, text, ja, small }: { cue: SubCue; text: string; ja?: boolean; small?: boolean }) {
  if (!text) return null;
  const size = small ? "text-[clamp(11px,2.8cqmin,28px)]" : "text-[clamp(13px,3.4cqmin,34px)]";
  return (
    <p
      lang={ja ? "ja" : undefined}
      className={`whitespace-pre-line font-semibold leading-snug text-white ${ja ? "font-jp" : ""} ${size} ${cue.c === null ? "cleista-stroke" : ""}`}
      style={cue.c !== null ? outline(MEMBER_COLORS[cue.c]) : undefined}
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
