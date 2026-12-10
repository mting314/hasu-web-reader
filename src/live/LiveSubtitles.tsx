import { MEMBER_COLORS, MEMBER_NAMES_EN } from "./memberColors";
import type { SubCue, SubMode } from "./subtitles";

/**
 * Subtitles over the With×MEETS picture, in the story reader's look (outlined text, the speaker's name
 * in her colour). Sized in container units of its own box, so they scale with the 16:9 or 9:16 frame.
 */
export function LiveSubtitles({ cues, mode, raised }: {
  cues: SubCue[];
  mode: SubMode;
  /** Lift above the transport bar drawn over the picture (full screen, controls showing). */
  raised?: boolean;
}) {
  if (mode === "off" || !cues.length) return null;
  return (
    <div className="pointer-events-none absolute inset-0 [container-type:size]">
      <div
        className={`absolute inset-x-0 flex flex-col items-center gap-[1.6cqmin] px-[6%] transition-[bottom] duration-300 ${raised ? "bottom-[22%]" : "bottom-[5%]"}`}
      >
        {cues.map((c) => (
          <Cue key={`${c.s}-${c.c}`} cue={c} mode={mode} />
        ))}
      </div>
    </div>
  );
}

function Cue({ cue, mode }: { cue: SubCue; mode: SubMode }) {
  const color = cue.c !== null ? MEMBER_COLORS[cue.c] : undefined;
  const name = cue.c !== null ? MEMBER_NAMES_EN[cue.c] : undefined;
  const showEn = (mode === "en" || mode === "both") && cue.en;
  const showJa = (mode === "ja" || mode === "both") && cue.ja;
  return (
    <div className="cleista-stroke max-w-full text-center font-semibold leading-snug text-white">
      {showEn && (
        <div className="whitespace-pre-line text-[clamp(13px,3.4cqmin,34px)]">
          {name && (
            <span className="mr-[0.4em] font-bold" style={{ color }}>
              {name}
            </span>
          )}
          {cue.en}
        </div>
      )}
      {showJa && (
        <div lang="ja" className={showEn ? "text-[clamp(11px,2.7cqmin,27px)] text-slate-100" : "text-[clamp(13px,3.4cqmin,34px)]"}>
          {name && !showEn && (
            <span className="mr-[0.4em] font-bold" style={{ color }}>
              {name}
            </span>
          )}
          {cue.ja}
        </div>
      )}
    </div>
  );
}
