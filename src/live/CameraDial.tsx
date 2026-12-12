/**
 * The game's camera menu, rebuilt from its layout in the APK's built-in UI (data.unity3d sharedassets14:
 * CameraSelectMenuButton, CameraTypeSelectMenu, CameraFocusTargetSelectMenu; School.LiveMain, 5.1.0):
 *
 * - a "View" button in the footer's right group (ic_view, 70 × 70, a Poppins label under it);
 * - CameraTypeSelectListView: an 810-unit disc (black, 60 %) centred 81 units below the screen's bottom
 *   edge, a 540-unit ring (white, 60 %, 2-unit border), the View icon 113 units above its centre (it closes
 *   the menu), and the camera types as 100-unit black circles on the arc at radius 338. A cell at scroll
 *   position p sits at angle π − p·π (CameraTypeSelectNodeView.UpdatePosition), p = 0.3 + 0.1333·i
 *   (FancyScrollView scrollOffset / cellInterval): Dynamic, Arena, Stand, Focus over the top at 126°, 102°,
 *   78° and 54°. Each shows its sprite (ic_dynamic / ic_arena / ic_sky / ic_focus, 56 × 42 from the top)
 *   and label; a type the live doesn't allow shows ic_not_allowed;
 * - CameraFocusTargetSelectListView: the same disc with the members' icons on the arc (p = 0.33 +
 *   0.068·i), a scroll point (sellect) on the ring under the chosen one, and Back (ic_close) 152 above
 *   the centre.
 *
 * Units are the canvas's (CanvasScaler reference 1920 × 1080, so 1080 across the screen's short side),
 * scaled to the stage. The members' icons are the game's normal face icons (CameraFocusTargetSelectNodeView
 * calls CommonCharaIcon.UpdateIconNormal → GetIconFaceAddress, icon_face_<id>_01, not the chibi
 * icon_face_sd), cropped to a circle in a ring of their colour (CommonCharaIcon's ImageFrame, tinted per
 * member).
 */
import { useState } from "react";
import { assetUrl } from "../remoteAssets";
import { MEMBER_COLORS } from "./LiveStage";
import type { FixedView } from "./fixedCamera";

export type DialView = "dynamic" | FixedView | "focus";

const DISC = 810;
const RING = 540;
const RADIUS = 338;
const BELOW = 81; // the disc's centre below the bottom edge
const NODE = 100;
const MEMBER_ICON = 72; // the cells are 12.2° (72 units) apart on the arc
const TYPE_ARC = { offset: 0.3, interval: 0.1333 };
const FOCUS_ARC = { offset: 0.33, interval: 0.068 };
const LABELS: Record<DialView, string> = { dynamic: "Dynamic", arena: "Arena", stand: "Stand", focus: "Focus" };
const SPRITES: Record<DialView, string> = { dynamic: "ic_dynamic", arena: "ic_arena", stand: "ic_sky", focus: "ic_focus" };
const ORDER: DialView[] = ["dynamic", "arena", "stand", "focus"];

/** A cell's centre for scroll position p, relative to the disc's centre (y up), in canvas units. */
const onArc = (p: number, r = RADIUS) => [r * Math.cos(Math.PI - p * Math.PI), r * Math.sin(Math.PI - p * Math.PI)];

/**
 * A member's icon as the game's CommonCharaIcon draws it: a white back, the face icon masked to the circle and a
 * frame in her colour, all on one element's round edge (separate circles stacked on top of each other
 * anti-alias their edges separately, leaving a light seam round the face). frame: the ring's width and size the
 * icon's outer width, in pixels.
 */
function MemberIcon({ src, srcSet, size, color, frame }: { src: string; srcSet: string; size: number; color: string; frame: number }) {
  return (
    <span className="block h-full w-full overflow-hidden rounded-full bg-white" style={{ border: `${frame}px solid ${color}` }}>
      {/* srcSet: copies already shrunk with Lanczos, so the browser picks one near the drawn size instead of
          shrinking the 256 px icon itself (its filtering speckles the line art: hair, lashes) */}
      <img src={src} srcSet={srcSet} sizes={`${size - 2 * frame}px`} alt="" className="h-full w-full object-cover" draggable={false} />
    </span>
  );
}

/** compact: in a phone's one-row play bar, with the other buttons there. */
export function ViewButton({ uiBase, onClick, active, compact = false }: { uiBase: string; onClick: () => void; active: boolean; compact?: boolean }) {
  return (
    <button onClick={onClick} className="flex flex-col items-center drop-shadow-[0_1px_3px_rgba(0,0,0,0.8)]" aria-label="Camera views" title="Camera: Dynamic / Arena / Stand views and the idol camera">
      <img src={assetUrl(`${uiBase}/ic_view.png`)} alt="" className={`${compact ? "h-5 w-5" : "h-7 w-7"} ${active ? "" : "opacity-90"}`} />
      <span className={`font-['Poppins'] font-medium leading-tight text-white ${compact ? "text-[10px]" : "text-[11px]"}`}>View</span>
    </button>
  );
}

export function CameraDial(props: {
  width: number;
  height: number;
  uiBase: string;
  iconUrl: (cid: number) => string;
  /** The icon's copies at several widths, for srcSet ("url 64w, …"). */
  iconSrcSet: (cid: number) => string;
  allowed: Record<DialView, boolean>;
  current: DialView | null;
  members: { characterId: number; name: string }[];
  onStage: Set<number>;
  focused: number | null;
  onSelect: (v: Exclude<DialView, "focus">) => void;
  onFocus: (cid: number) => void;
  onClose: () => void;
}) {
  const { width: w, height: h, uiBase, allowed, current, members, focused } = props;
  const [page, setPage] = useState<"types" | "focus">("types");
  // 1080 canvas units across the short side, but never so small a finger can't hit a cell
  const s = Math.min(1, Math.max(0.36, Math.min(w, h) / 1080));
  const cx = w / 2;
  const cy = h + BELOW * s;
  const px = (v: number) => v * s;
  // whole pixels: circles at fractional positions and sizes anti-alias their edges into a soft, uneven rim
  const at = (dx: number, dy: number, size: number): React.CSSProperties => {
    const d = Math.round(px(size));
    return { left: Math.round(cx + px(dx) - d / 2), top: Math.round(cy - px(dy) - d / 2), width: d, height: d };
  };
  const chosen = members.findIndex((m) => m.characterId === focused);

  return (
    // a tap outside the disc closes the menu (the game's modal layer)
    <div className="absolute inset-0 z-30 overflow-hidden" onPointerDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="pointer-events-none absolute rounded-full bg-black/60" style={at(0, 0, DISC)} />
      <div className="pointer-events-none absolute rounded-full border-2 border-white/60" style={at(0, 0, RING)} />
      {page === "types" ? (
        <>
          {/* the View icon in the middle closes the menu */}
          <button key="view" className="absolute flex flex-col items-center justify-end" style={{ left: cx - px(60), top: cy - px(113) - px(110), width: px(120), height: px(110) }} onClick={props.onClose} aria-label="Close camera views">
            <img src={assetUrl(`${uiBase}/ic_view.png`)} alt="" style={{ width: px(70), height: px(70) }} />
            <span className="font-['Poppins'] font-medium text-white" style={{ fontSize: Math.max(10, px(24)) }}>View</span>
          </button>
          {ORDER.map((v, i) => {
            const [x, y] = onArc(TYPE_ARC.offset + TYPE_ARC.interval * i);
            const ok = allowed[v];
            const on = current === v;
            const face = v === "focus" && focused !== null && current === "focus";
            return (
              <button
                key={v}
                disabled={!ok}
                onClick={() => (v === "focus" ? setPage("focus") : props.onSelect(v))}
                className={`absolute flex flex-col items-center overflow-hidden rounded-full bg-black text-white ${on ? "ring-2 ring-white" : ""}`}
                style={at(x, y, NODE)}
                aria-label={`${LABELS[v]} view${ok ? "" : " (not in this live)"}`}
                aria-pressed={on}
              >
                {face ? (
                  <MemberIcon src={props.iconUrl(focused!)} srcSet={props.iconSrcSet(focused!)} size={Math.round(px(NODE))} color={MEMBER_COLORS[focused!]} frame={2} />
                ) : (
                  <>
                    <img src={assetUrl(`${uiBase}/${SPRITES[v]}.png`)} alt="" className="object-contain" style={{ width: px(56), height: px(42), marginTop: px(20), opacity: ok ? 1 : 0.35 }} />
                    <span className="font-['Poppins'] font-medium leading-none" style={{ fontSize: px(18), marginTop: px(6), opacity: ok ? 1 : 0.35 }}>
                      {LABELS[v]}
                    </span>
                  </>
                )}
                {!ok && <img src={assetUrl(`${uiBase}/ic_not_allowed.png`)} alt="" className="absolute opacity-50" style={{ ...at(0, 0, 36), left: px(32), top: px(32) }} />}
              </button>
            );
          })}
        </>
      ) : (
        <>
          <button key="back" className="absolute flex flex-col items-center justify-end" style={{ left: cx - px(60), top: cy - px(152) - px(110), width: px(120), height: px(110) }} onClick={() => setPage("types")} aria-label="Back to camera views">
            <img src={assetUrl(`${uiBase}/ic_close.png`)} alt="" style={{ width: px(70), height: px(70) }} />
            <span className="font-['Noto_Sans_JP'] font-medium text-white" style={{ fontSize: Math.max(10, px(24)) }}>Back</span>
          </button>
          {chosen >= 0 && (() => {
            // the scroll point on the ring, under the chosen member
            const p = FOCUS_ARC.offset + FOCUS_ARC.interval * chosen;
            const [x, y] = onArc(p, RING / 2);
            return <img src={assetUrl(`${uiBase}/sellect.png`)} alt="" className="pointer-events-none absolute" style={{ ...at(x, y, 30), transform: `rotate(${90 - (180 - p * 180)}deg)` }} />;
          })()}
          {members.map((m, i) => {
            const [x, y] = onArc(FOCUS_ARC.offset + FOCUS_ARC.interval * i);
            const on = focused === m.characterId && current === "focus";
            return (
              <button
                key={m.characterId}
                onClick={() => props.onFocus(m.characterId)}
                className={`absolute rounded-full shadow-[0_2px_6px_rgba(0,0,0,0.6)] ${props.onStage.has(m.characterId) ? "" : "opacity-50"}`}
                style={at(x, y, MEMBER_ICON)}
                aria-label={`Idol camera: ${m.name}`}
                aria-pressed={on}
                title={m.name}
              >
                <MemberIcon src={props.iconUrl(m.characterId)} srcSet={props.iconSrcSet(m.characterId)} size={Math.round(px(MEMBER_ICON))} color={MEMBER_COLORS[m.characterId]} frame={on ? 3 : 2} />
              </button>
            );
          })}
        </>
      )}
    </div>
  );
}
