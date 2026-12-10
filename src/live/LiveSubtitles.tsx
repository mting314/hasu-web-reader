import { MEMBER_COLORS, MEMBER_NAMES_EN } from "./memberColors";
import type { SubCue, SubMode } from "./subtitles";

/** Each member's given name as the story reader shows it over Japanese lines. */
const MEMBER_NAMES_JA: Record<number, string> = {
  1011: "沙知", 1021: "梢", 1022: "綴理", 1023: "慈", 1031: "花帆", 1032: "さやか", 1033: "瑠璃乃",
  1041: "吟子", 1042: "小鈴", 1043: "姫芽", 1051: "泉", 1052: "セラス",
};

/**
 * Subtitles over the With×MEETS picture, in the story reader's look (outlined text, the speaker's name
 * in her colour). Sized in container units of its own box, so they scale with the 16:9 or 9:16 frame.
 * English + 日本語 is the story reader's side-by-side layout (English left, Japanese right, a row per
 * cue on screen) in a wide frame, and a compact block per cue (name once, English, smaller Japanese) in
 * a narrow one, where the columns would wrap into a tall stack (index.css `.live-subs-wide/-narrow`).
 */
export function LiveSubtitles({ cues, mode, raised }: {
  cues: SubCue[];
  mode: SubMode;
  /** Lift above the transport bar drawn over the picture (full screen, controls showing). */
  raised?: boolean;
}) {
  if (mode === "off" || !cues.length) return null;
  const bottom = `transition-[bottom] duration-300 ${raised ? "bottom-[22%]" : "bottom-0"}`;
  if (mode === "both") {
    // wide frames: the story reader's two columns; narrow ones (upright streams, phones): one block per
    // cue, the name once, English then Japanese. index.css picks one by the frame's width.
    return (
      <div className="pointer-events-none absolute inset-0 [container-type:size]">
        <div className={`absolute inset-x-0 bg-gradient-to-t from-slate-950/70 via-slate-950/30 to-transparent px-[6%] pb-[4%] pt-[6%] ${bottom}`}>
          <div className="live-subs-wide">
            {cues.map((c) => (
              <BilingualCue key={`${c.s}-${c.c}`} cue={c} />
            ))}
          </div>
          <div className="live-subs-narrow">
            {cues.map((c) => (
              <CompactCue key={`${c.s}-${c.c}`} cue={c} />
            ))}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="pointer-events-none absolute inset-0 [container-type:size]">
      <div className={`absolute inset-x-0 flex flex-col items-center gap-[1.6cqmin] px-[6%] pb-[5%] ${bottom}`}>
        {cues.map((c) => (
          <Cue key={`${c.s}-${c.c}`} cue={c} mode={mode} />
        ))}
      </div>
    </div>
  );
}

/** One language of one cue: the story reader's speaker name with her colour underlined, then the line. */
function Column({ name, color, text, ja }: { name?: string; color?: string; text: string; ja?: boolean }) {
  return (
    <div lang={ja ? "ja" : undefined} className={ja ? "font-jp" : undefined}>
      {name && (
        <div>
          <span className="cleista-speaker-text cleista-speaker-stroke inline-block font-bold text-white">{name}</span>
          <div className="cleista-speaker-underline shadow-sm" style={{ backgroundColor: color ?? "#94a3b8" }} />
        </div>
      )}
      <p className="cleista-line-text live-line-text cleista-stroke whitespace-pre-line font-semibold text-white">{text}</p>
    </div>
  );
}

function BilingualCue({ cue }: { cue: SubCue }) {
  const color = cue.c !== null ? MEMBER_COLORS[cue.c] : undefined;
  return (
    <>
      <Column name={cue.c !== null ? MEMBER_NAMES_EN[cue.c] : undefined} color={color} text={cue.en} />
      <Column name={cue.c !== null ? MEMBER_NAMES_JA[cue.c] : undefined} color={color} text={cue.ja} ja />
    </>
  );
}

/** A cue in a narrow frame: the speaker's name inline in her colour, the English, the Japanese under it. */
function CompactCue({ cue }: { cue: SubCue }) {
  const color = cue.c !== null ? MEMBER_COLORS[cue.c] : undefined;
  const name = cue.c !== null ? MEMBER_NAMES_EN[cue.c] : undefined;
  return (
    <div className="cleista-stroke font-semibold leading-snug text-white">
      <div className="whitespace-pre-line text-[clamp(13px,3.4cqmin,34px)]">
        {name && (
          <span className="mr-[0.45em] font-bold" style={{ color }}>
            {name}
          </span>
        )}
        {cue.en}
      </div>
      {cue.ja && (
        <div lang="ja" className="font-jp mt-[0.3cqmin] text-[clamp(11px,2.8cqmin,28px)] text-slate-100">
          {cue.ja}
        </div>
      )}
    </div>
  );
}

function Cue({ cue, mode }: { cue: SubCue; mode: SubMode }) {
  const color = cue.c !== null ? MEMBER_COLORS[cue.c] : undefined;
  const name = cue.c !== null ? MEMBER_NAMES_EN[cue.c] : undefined;
  const text = mode === "ja" ? cue.ja : cue.en;
  if (!text) return null;
  return (
    <div lang={mode === "ja" ? "ja" : undefined} className="cleista-stroke max-w-full text-center font-semibold leading-snug text-white">
      <div className="whitespace-pre-line text-[clamp(13px,3.4cqmin,34px)]">
        {name && (
          <span className="mr-[0.4em] font-bold" style={{ color }}>
            {name}
          </span>
        )}
        {text}
      </div>
    </div>
  );
}
