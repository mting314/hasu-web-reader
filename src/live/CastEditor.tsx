import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, RotateCcw, Shirt, Users, X } from "lucide-react";
import { assetUrl } from "../remoteAssets";
import { CAST_NAMES_EN, MEMBER_COLORS } from "./memberColors";
import { CostumePreview } from "./costumePreview";
import { isTouch, type LiveStage } from "./LiveStage";
import { characterOf, loadCostumeCatalog, rigKey, type CastOverride, type CatalogCostume, type CostumeCatalog } from "./wardrobe";

/**
 * The choreo viewer's cast controls, in each member row of the Members panel: a member menu (draw her
 * slot as another character) and a costume picker (a modal of thumbnails), both editing the slot's
 * CastOverride (wardrobe.ts). The picker also chooses whose recorded motion drives the slot. Costumes
 * (named by their masterdata series) come from public/data/live_costumes.json; thumbnails from
 * live/costume-thumb/ (rendered by the viewer, scripts/costume_thumbs_driver.js); costumes not exported
 * for the viewer are listed but can't be worn.
 */

/** The costume catalog, loaded the first time `enabled` is true (null until then or on failure). */
export function useCostumeCatalog(enabled: boolean): CostumeCatalog | null {
  const [catalog, setCatalog] = useState<CostumeCatalog | null>(null);
  useEffect(() => {
    if (!enabled || catalog) return;
    let live = true;
    loadCostumeCatalog()
      .then((c) => live && setCatalog(c))
      .catch((e) => console.warn("[live] costume catalog:", e));
    return () => {
      live = false;
    };
  }, [enabled, catalog]);
  return catalog;
}

const CHARACTERS = Object.keys(CAST_NAMES_EN).map(Number);
const nameOf = (cid: number, fallback = `#${cid}`) => CAST_NAMES_EN[cid] ?? fallback;
const thumbUrl = (id: string) => assetUrl(`/assets/live/costume-thumb/${id}.webp`);

/**
 * A member's symbol (the minimap's icon_charasymbol), on her colour while it loads. The game has symbols for
 * the 11 members only; Maika's and Aoi's (9012, 9013) are made in the same style from the official site's.
 */
function MemberIcon({ cid, size = 16 }: { cid: number; size?: number }) {
  return (
    <img
      src={assetUrl(`/assets/live/icons/icon_charasymbol_${cid}.png`)}
      alt=""
      width={size}
      height={size}
      className="shrink-0 rounded-full object-contain"
      style={{ background: MEMBER_COLORS[cid] }}
    />
  );
}

/**
 * A costume's name: its masterdata series in English, with the Japanese as written in the file and the
 * hairstyle when the character has the series in several.
 */
export function costumeName(c: CatalogCostume, catalog: CostumeCatalog): { name: string; detail: string } {
  const series = catalog.series[String(c.seriesId)];
  const variants = catalog.costumes.filter((o) => o.characterId === c.characterId && o.seriesId === c.seriesId);
  const hair = variants.length > 1 ? `hairstyle ${variants.indexOf(c) + 1}` : "";
  return { name: series?.en ?? c.nameJa, detail: [series?.ja, hair].filter(Boolean).join(" · ") };
}

/** Her row's label: "Kaho", or "Kaho (replaced with Ginko)" when her slot is drawn as another character. */
export function castLabel(slot: number, name: string, o: CastOverride | undefined): string {
  // whose face shows: a grafted head's, else the outfit's
  const who = o?.head ? characterOf(o.head) : o?.costume ? characterOf(o.costume) : slot;
  return who === slot ? name : `${name} (replaced with ${nameOf(who)})`;
}

/** The row's second line: the costume she wears instead, and whose motion drives her. */
export function castDetail(slot: number, o: CastOverride | undefined, catalog: CostumeCatalog | null): string | null {
  if (!o) return null;
  const parts: string[] = [];
  const label = (id: string) => {
    const c = catalog?.costumes.find((x) => x.id === id);
    return c && catalog ? costumeName(c, catalog).name : id.replace("3d_costume_", "");
  };
  const face = o.head ? characterOf(o.head) : o.costume ? characterOf(o.costume) : slot;
  if (o.costume) {
    const owner = characterOf(o.costume);
    parts.push(`${owner !== face ? `${nameOf(owner)}'s ` : ""}${label(o.costume)}`);
  }
  if (o.head) parts.push(`head & hair: ${nameOf(characterOf(o.head))}`);
  if (o.source !== undefined && o.source !== slot) parts.push(`dancing ${nameOf(o.source)}'s part`);
  return parts.join(" · ") || null;
}

/** A live id's date (fes-20251031-2 -> "20251031-2"), for ordering lives. */
const liveDate = (live: string) => live.slice(live.indexOf("-") + 1);

/**
 * The costume a character is switched into: her look in this live, else the one she wore in the latest
 * live, else any she can wear. null if none of hers is exported.
 */
function defaultCostume(catalog: CostumeCatalog, cid: number, liveId: string): string | null {
  const options = catalog.costumes.filter((c) => c.characterId === cid && c.exported);
  const latest = (c: CatalogCostume) => c.wornIn.map(liveDate).sort().pop() ?? "";
  const recent = [...options].filter((c) => c.wornIn.length).sort((a, b) => latest(b).localeCompare(latest(a)))[0];
  return (options.find((c) => c.wornIn.includes(liveId)) ?? recent ?? options[0])?.id ?? null;
}

/** Closes on Escape and on a pointer down outside `ref`. */
function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void) {
  const closeRef = useRef(close); // the latest close, so the listeners aren't re-added on every render
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && closeRef.current();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key, true);
    };
  }, [open, ref]);
}

/** The member menu: who her slot is drawn as (the recorded motion on that character's body). */
export function MemberMenu({ slot, override, catalog, liveId, onOpen, onChange }: {
  slot: number;
  override: CastOverride | undefined;
  catalog: CostumeCatalog | null;
  liveId: string;
  /** The menu opened (load the catalog: picking a member picks one of their costumes). */
  onOpen: () => void;
  onChange: (o: CastOverride) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, ref, () => setOpen(false));
  const current = override?.head ? characterOf(override.head) : override?.costume ? characterOf(override.costume) : slot;
  const pick = (cid: number) => {
    setOpen(false);
    // a whole member: her recorded costumes, or one of the other's, without a grafted head
    if (cid === slot) return onChange({ ...override, costume: undefined, head: undefined });
    const costume = catalog && defaultCostume(catalog, cid, liveId);
    if (costume) onChange({ ...override, costume, head: undefined });
  };
  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => {
          onOpen();
          setOpen((o) => !o);
        }}
        className={`touch:p-2.5 ${open || current !== slot ? "text-amber-300" : "text-slate-400 hover:text-white"}`}
        title="Replace her with another member (her motion on their body)"
      >
        <Users size={14} />
      </button>
      {open && (
        // opening rightwards from the button (it's in the left half of a phone's row; leftwards it ran off the
        // screen's edge), and scrolling when the screen is too short for every member
        <div className="absolute left-0 top-full z-30 mt-1 max-h-[min(30rem,60dvh)] w-max min-w-[8rem] overflow-y-auto rounded-md border border-slate-700 bg-slate-950 py-1 text-sm shadow-xl">
          {CHARACTERS.map((cid) => (
            <button
              key={cid}
              disabled={cid !== slot && (!catalog || !defaultCostume(catalog, cid, liveId))}
              title={cid !== slot && catalog && !defaultCostume(catalog, cid, liveId) ? "None of her costumes is exported for the viewer yet" : undefined}
              onClick={() => pick(cid)}
              className="flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-slate-800 disabled:opacity-40 touch:py-2"
            >
              <MemberIcon cid={cid} />
              <span className="flex-1 whitespace-nowrap">
                {nameOf(cid)}
                {cid === slot && <span className="ml-1 text-xs text-slate-500">(herself)</span>}
              </span>
              {/* the tick keeps its place on every row, so the menu is as wide as its longest name and no wider */}
              <Check size={13} className={cid === current ? "text-amber-300" : "invisible"} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The costume button and its modal, laid out like a game's dress-up screen: the picked costume posing in a
 * preview on the left, a thumbnail grid of the shown character's costumes on the right. A click previews,
 * Wear (or a double-click) puts it on her and closes; the motion source applies at once.
 */
export function CostumePicker({ slot, name, override, members, recorded, liveId, catalog, stage, onOpen, onChange }: {
  slot: number;
  name: string;
  override: CastOverride | undefined;
  /** The live's performers (for the motion source). */
  members: { characterId: number; name: string }[];
  /** The costumes her slot wears in the recording. */
  recorded: string[];
  liveId: string;
  catalog: CostumeCatalog | null;
  /** Builds the preview's models (LiveStage.previewModel); no preview without it. */
  stage: LiveStage | null;
  /** The picker opened (load the catalog). */
  onOpen: () => void;
  onChange: (o: CastOverride) => void;
}) {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus(); // keyboard focus back on her row, not the top of the page
  };
  useDismiss(open, panelRef, close);
  const costume = override?.costume;
  const head = override?.head;
  /** What the preview shows: picked in the grid, worn once confirmed (Wear, or a double-click). */
  const [draft, setDraft] = useState<{ costume?: string; head?: string }>({});
  /** Which part the grid picks: the outfit, or the costume whose head and hair she wears. */
  const [tab, setTab] = useState<"outfit" | "head">("outfit");
  const [recordedNow, setRecordedNow] = useState<string | null>(null);
  /** Whose costumes the grid lists: set on opening and on switching tabs, then by the chips. */
  const [character, setCharacter] = useState(slot);
  const whoseIs = (id: string | undefined) => (id ? characterOf(id) : slot);
  const picked = tab === "head" ? draft.head : draft.costume;
  const worn = tab === "head" ? head : costume;
  const outfit = draft.costume ?? recordedNow ?? recorded[0] ?? null;
  const previewKey = outfit ? rigKey(outfit, draft.head) : null;
  const differs = (d: typeof draft) => (d.costume ?? null) !== (costume ?? null) || (d.head ?? null) !== (head ?? null);
  const changed = differs(draft);

  /**
   * Her costumes, one tile per series with its hairstyles inside (Project Sekai keeps a costume's colours on one
   * tile and opens a balloon to choose; here the series' variants are its hairstyles): what she can wear first.
   */
  const groups = useMemo(() => {
    const out = (catalog?.costumes ?? []).filter((c) => c.characterId === character);
    out.sort((a, b) => Number(b.exported) - Number(a.exported) || a.seriesId - b.seriesId || a.hair - b.hair);
    const bySeries = new Map<number, CatalogCostume[]>();
    for (const c of out) bySeries.set(c.seriesId, [...(bySeries.get(c.seriesId) ?? []), c]);
    return [...bySeries.values()].map((g) => g.sort((a, b) => a.hair - b.hair));
  }, [catalog, character]);
  /**
   * Her usual hairstyle: the masterdata hairstyle (髪型) most of her costumes have. The numbers are per character
   * (Sayaka's usual is 09), so a tile is tagged with its hairstyle only when it isn't this one.
   */
  const usualHair = useMemo(() => {
    const count = new Map<number, number>();
    for (const g of groups) for (const c of g) count.set(c.hair, (count.get(c.hair) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 1;
  }, [groups]);
  /** The series whose hairstyle balloon is open. */
  const [balloon, setBalloon] = useState<number | null>(null);
  useEffect(() => setBalloon(null), [character, tab, open]);
  const tileRefs = useRef(new Map<number, HTMLButtonElement>());

  /** The draft with `id` picked on the current tab. */
  const withPick = (d: typeof draft, id: string | undefined) => (tab === "head" ? { ...d, head: id } : { ...d, costume: id });
  const pick = (id: string | undefined) => setDraft((d) => withPick(d, id));
  const wear = (d = draft) => {
    if (differs(d)) onChange({ ...override, costume: d.costume, head: d.head });
    close();
  };
  const draftLabel = (() => {
    const id = tab === "head" ? draft.head : draft.costume;
    const c = id ? catalog?.costumes.find((x) => x.id === id) : null;
    if (c && catalog) return `${characterOf(c.id) !== slot ? `${nameOf(characterOf(c.id))}'s ` : ""}${costumeName(c, catalog).name}`;
    return tab === "head" ? "The outfit's own" : "As recorded";
  })();
  const card = "group relative flex flex-col overflow-hidden rounded-md text-left ring-1 transition";
  return (
    <>
      <button
        ref={triggerRef}
        onClick={() => {
          onOpen();
          setTab("outfit");
          setCharacter(whoseIs(costume));
          setDraft({ costume, head });
          setRecordedNow(stage?.recordedCostume(slot) ?? null);
          setOpen(true);
        }}
        className={`touch:p-2.5 ${costume || head ? "text-amber-300" : "text-slate-400 hover:text-white"}`}
        title="Costume, head & hair, and whose motion she dances"
      >
        <Shirt size={14} />
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm">
          <div ref={panelRef} role="dialog" aria-modal="true" aria-label="Costume picker" className="flex h-[min(52rem,100%)] w-full max-w-6xl flex-col rounded-lg border border-slate-700 bg-slate-950 text-slate-200 shadow-2xl">
            <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-2.5">
              <Shirt size={16} className="text-amber-300" />
              <div className="flex-1 font-medium">{castLabel(slot, name, override)}: {tab === "head" ? "head & hair" : "costume"}</div>
              <div className="flex rounded-md text-xs ring-1 ring-slate-700">
                {(["outfit", "head"] as const).map((k) => (
                  <button
                    key={k}
                    onClick={() => {
                      setTab(k);
                      setCharacter(whoseIs(k === "head" ? draft.head : draft.costume));
                    }}
                    className={`px-2.5 py-1 first:rounded-l-md last:rounded-r-md ${tab === k ? "bg-slate-700 text-white" : "text-slate-400 hover:text-white"}`}
                    title={k === "head" ? "Wear another costume's head and hair on her outfit (a viewer-made combination; the game never mixes them)" : "The outfit she wears"}
                  >
                    {k === "head" ? "Head & hair" : "Outfit"}
                  </button>
                ))}
              </div>
              <button onClick={close} className="text-slate-400 hover:text-white" title="Close without changing (Esc)">
                <X size={18} />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col md:flex-row">
              {stage && previewKey && (
                <CostumePreviewPane stage={stage} worn={previewKey} tint={MEMBER_COLORS[characterOf(draft.head ?? outfit!)]} />
              )}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="flex gap-1 overflow-x-auto border-b border-slate-800 px-3 py-2 text-xs sm:flex-wrap sm:px-4">
                  {CHARACTERS.map((cid) => (
                    <button
                      key={cid}
                      ref={cid === character ? (el) => el?.scrollIntoView({ block: "nearest", inline: "nearest" }) : undefined}
                      onClick={() => setCharacter(cid)}
                      className={`flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 ring-1 ${cid === character ? "bg-slate-800 text-white ring-slate-500" : "text-slate-400 ring-slate-800 hover:text-white"}`}
                    >
                      <MemberIcon cid={cid} />
                      {nameOf(cid)}
                    </button>
                  ))}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
                  {!catalog && <div className="text-sm text-slate-500">Loading costumes…</div>}
                  <div
                    // three narrower columns on a phone, so a few rows fit under the preview
                    className="relative grid grid-cols-3 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] sm:gap-3"
                    onPointerDown={(e) => {
                      const el = e.target as HTMLElement;
                      if (!el.closest("[data-balloon]") && !el.closest("[data-tile]")) setBalloon(null);
                    }}
                  >
                    {catalog && (tab === "head" || character === slot) && (
                      <button
                        onClick={() => pick(undefined)}
                        onDoubleClick={() => wear(withPick(draft, undefined))}
                        className={`${card} items-center justify-center p-3 ${!picked ? "bg-amber-500/10 ring-2 ring-amber-400" : "bg-slate-900 ring-slate-800 hover:ring-slate-500"}`}
                      >
                        <span className="text-sm font-medium">{tab === "head" ? "The outfit's own" : "As recorded"}</span>
                        <span className="mt-1 text-center text-[11px] text-slate-400">
                          {tab === "head" ? "The head and hair that come with the outfit" : recorded.length > 1 ? `Her ${recorded.length} costumes, changing when she did` : "What she wore"}
                        </span>
                      </button>
                    )}
                    {catalog && groups.map((group) => {
                      const series = group[0].seriesId;
                      const wearable = group.filter((c) => c.exported);
                      const c = group.find((x) => x.id === picked) ?? group.find((x) => x.id === worn) ?? wearable[0] ?? group[0];
                      const { name: label } = costumeName(c, catalog);
                      const ja = catalog.series[String(series)]?.ja;
                      const selected = group.some((x) => x.id === picked);
                      const here = group.some((x) => recorded.includes(x.id) || x.wornIn.includes(liveId));
                      return (
                        <button
                          key={series}
                          ref={(el) => (el ? tileRefs.current.set(series, el) : tileRefs.current.delete(series))}
                          data-tile
                          disabled={!c.exported}
                          onClick={() => {
                            pick(c.id);
                            setBalloon(wearable.length > 1 && balloon !== series ? series : null);
                          }}
                          onDoubleClick={() => wear(withPick(draft, c.id))}
                          title={`${c.nameJa} (${c.id})${c.wornIn.length ? `\nWorn in: ${c.wornIn.map((l) => catalog.lives[l] ?? l).join(", ")}` : ""}\nDouble-click to wear`}
                          className={`${card} ${selected ? "bg-amber-500/10 ring-2 ring-amber-400" : c.exported ? "bg-slate-900 ring-slate-800 hover:ring-slate-500" : "cursor-not-allowed bg-slate-900/40 ring-slate-900"}`}
                        >
                          <div className="relative aspect-[3/4] w-full bg-[#1c2230]">
                            {c.thumb ? (
                              <img src={thumbUrl(c.id)} alt="" loading="lazy" className={`h-full w-full object-cover ${c.exported ? "" : "opacity-30 grayscale"}`} />
                            ) : (
                              <div className="flex h-full items-center justify-center text-slate-700"><Shirt size={36} /></div>
                            )}
                            {!c.exported && (
                              <span className="absolute inset-x-0 bottom-1 text-center text-[10px] uppercase tracking-wide text-slate-500">not exported</span>
                            )}
                            {c.exported && here && (
                              // a phone's narrow tile has room for one top badge: "wearing" wins
                              <span className={`absolute left-1 top-1 rounded bg-slate-950/80 px-1 text-[10px] uppercase tracking-wide text-slate-300 ${group.some((x) => x.id === worn) ? "hidden sm:inline" : ""}`}>this live</span>
                            )}
                            {group.some((x) => x.id === worn) && (
                              <span className="absolute right-1 top-1 rounded bg-amber-400 px-1 text-[10px] font-medium uppercase tracking-wide text-slate-950">wearing</span>
                            )}
                            {c.hair !== usualHair && (
                              <span className="absolute bottom-1 left-1 rounded bg-sky-500/85 px-1 text-[10px] font-medium text-white" title="Not her usual hairstyle (masterdata 髪型)">
                                <span className="hidden sm:inline">Hairstyle</span><span className="sm:hidden">Hair</span> {c.hair}
                              </span>
                            )}
                            {wearable.length > 1 && (
                              <span className="absolute bottom-1 right-1 rounded bg-slate-950/85 px-1 text-[10px] text-slate-200">{wearable.length}<span className="hidden sm:inline"> hairstyles</span> ▾</span>
                            )}
                          </div>
                          <div className="px-2 py-1.5">
                            <div className={`truncate text-xs font-medium ${c.exported ? "" : "text-slate-500"}`}>{label}</div>
                            {ja && <div className="hidden truncate text-[10px] text-slate-500 sm:block" title={ja}>{ja}</div>}
                          </div>
                        </button>
                      );
                    })}
                    {catalog && balloon !== null && (() => {
                      const group = groups.find((g) => g[0].seriesId === balloon);
                      const tile = tileRefs.current.get(balloon);
                      if (!group || !tile) return null;
                      return (
                        <div
                          data-balloon
                          className="absolute z-10 flex max-w-full gap-2 overflow-x-auto rounded-lg bg-slate-800 p-2 shadow-xl ring-1 ring-slate-600"
                          style={{
                            top: tile.offsetTop + tile.offsetHeight + 6,
                            // under the tile, kept inside the grid (each choice is w-20 plus the gap; a long row scrolls)
                            left: Math.max(0, Math.min(tile.offsetLeft, ((tile.offsetParent as HTMLElement | null)?.clientWidth ?? 0) - (group.length * 88 + 16))),
                          }}
                        >
                          {group.map((v) => (
                            <button
                              key={v.id}
                              disabled={!v.exported}
                              onClick={() => {
                                pick(v.id);
                                setBalloon(null);
                              }}
                              onDoubleClick={() => wear(withPick(draft, v.id))}
                              title={`${v.nameJa} (${v.id})`}
                              className={`flex w-20 shrink-0 flex-col overflow-hidden rounded ring-1 ${v.id === picked ? "ring-2 ring-amber-400" : v.exported ? "ring-slate-700 hover:ring-slate-400" : "cursor-not-allowed opacity-40 ring-slate-800"}`}
                            >
                              <div className="aspect-[3/4] w-full bg-[#1c2230]">
                                {v.thumb && <img src={thumbUrl(v.id)} alt="" className="h-full w-full object-cover" />}
                              </div>
                              <span className="bg-slate-900 py-0.5 text-center text-[10px]">Hairstyle {v.hair}</span>
                            </button>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 border-t border-slate-800 px-3 py-2.5 text-xs sm:flex-wrap sm:gap-3 sm:px-4">
              {/* one row on a phone: the label shrinks, the motion select loses its caption */}
              <div className="flex min-w-0 flex-1 items-center overflow-hidden rounded-full bg-slate-900 ring-1 ring-slate-700 sm:flex-none">
                <span className="hidden bg-amber-500/20 px-2.5 py-1 font-medium text-amber-300 sm:inline">{tab === "head" ? "Head & hair" : "Costume"}</span>
                <span className="truncate px-2.5 py-1">{draftLabel}</span>
              </div>
              {members.length > 1 && (
                <label className="flex items-center gap-2" title="Whose recorded performance drives her slot: their dance, face and props, in her place on stage">
                  <span className="hidden sm:inline">Motion</span>
                  <select
                    value={override?.source ?? slot}
                    onChange={(e) => onChange({ ...override, source: Number(e.target.value) })}
                    aria-label="Motion"
                    className="max-w-[8.5rem] rounded bg-slate-900 px-1 py-0.5 text-slate-200 ring-1 ring-slate-700 touch:py-2 sm:max-w-none"
                  >
                    {members.map((m) => (
                      <option key={m.characterId} value={m.characterId}>
                        {m.characterId === slot ? "Her own" : `${nameOf(m.characterId, m.name)}'s part, in her place`}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="hidden flex-1 sm:block" />
              {override && (
                <button
                  onClick={() => {
                    onChange({});
                    setDraft({});
                  }}
                  className="flex shrink-0 items-center gap-1 text-slate-400 hover:text-white touch:p-2"
                  title="Reset her"
                  aria-label="Reset her"
                >
                  <RotateCcw size={12} /> <span className="hidden sm:inline">Reset her</span>
                </button>
              )}
              <button
                onClick={() => wear()}
                className="rounded bg-amber-500 px-4 py-1.5 font-medium text-slate-950 hover:bg-amber-400"
                title={changed ? "Wear what the preview shows" : "Close"}
              >
                {changed ? "Wear" : "Done"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The picker's preview (costumePreview.ts): the picked costume standing in her character's poses, on a soft
 * glow of the shown character's colour. Drag to turn her.
 */
function CostumePreviewPane({ stage, worn, tint }: { stage: LiveStage; worn: string; tint: string | undefined }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<CostumePreview | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const preview = new CostumePreview(boxRef.current!, stage);
    preview.onStatus = setStatus;
    previewRef.current = preview;
    return () => {
      preview.dispose();
      previewRef.current = null;
    };
  }, [stage]);
  useEffect(() => {
    void previewRef.current?.show(worn);
  }, [worn, stage]);
  useEffect(() => previewRef.current?.setTint(tint), [tint, stage]);
  return (
    <div className="relative h-52 shrink-0 overflow-hidden border-b border-slate-800 sm:h-64 md:h-auto md:w-[36%] md:border-b-0 md:border-r">
      <div ref={boxRef} className="absolute inset-0" />
      {status !== "ready" && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
          <span className="flex items-center gap-1.5 rounded-full bg-slate-950/80 px-2.5 py-1 text-[11px] text-slate-300">
            {status === "loading" ? <><Loader2 size={12} className="animate-spin" /> Loading costume…</> : "Couldn't load this costume"}
          </span>
        </div>
      )}
      <div className="pointer-events-none absolute bottom-2 right-3 text-[10px] text-slate-500">{isTouch() ? "Swipe" : "Drag"} to turn</div>
    </div>
  );
}
