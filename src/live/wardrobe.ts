/**
 * The choreo viewer's cast overrides: per performer slot, a costume to wear instead of the recorded
 * ones (any character's: the recorded muscles drive any avatar, which all share the humanoid bones
 * and sub-bone order) and the recorded performer whose motion drives the slot. LiveStage applies them
 * (setCast), CastEditor.tsx edits them, and the URL carries them so a shared link shows the same cast:
 *   ?cast=.319g1..@d
 * one token per member in the live's order (index.json members), "." between them, an empty token for a
 * member left as recorded and trailing ones dropped. A token is a costume code, then "+" and the code of
 * the costume whose head and hair she wears, then "@" and the member letter whose motion drives the slot,
 * each part optional (`309k1+301d1@e`). Costume code: the series' first and last two digits
 * (3019 -> 319: every series id has a 0 second digit), the character's letter (a Kozue, b Tsuzuri,
 * c Megumi, d Kaho, e Sayaka, f Rurino, g Ginko, h Kosuzu, i Hime, j Izumi, k Ceras, l Maika, m Aoi) and the
 * variant without its leading zero: 3d_costume_3019104101 -> 319g1. Any other id is written whole after "!".
 *
 * Costume names and availability: public/data/live_costumes.json (scripts/build_live_costume_catalog.py).
 */
import { dataUrl } from "../remoteAssets";
import { RETIRED_SLOTS, type FaceJson } from "./face";

export interface CastOverride {
  /** Costume id (`3d_costume_…`) worn for the whole live instead of the recorded periods. */
  costume?: string;
  /** Character id of the recorded performer whose motion, face and props drive this slot. */
  source?: number;
  /**
   * Costume id whose head and hair (its face rig and hair meshes) are grafted onto the worn outfit (the
   * cast costume, or each recorded one): LiveStage.graftHead. A viewer-made combination; the game has none.
   */
  head?: string;
}

/** A worn rig key: the outfit costume id, plus "+" and the head costume id when another's is grafted on. */
export const rigKey = (outfit: string, head?: string) => (head && head !== outfit ? `${outfit}+${head}` : outfit);
/** The outfit costume of a rig key. */
export const outfitOf = (key: string) => key.split("+")[0];
/** The costume whose face the rig shows (the head's when one is grafted on). */
export const faceOf = (key: string) => key.split("+")[1] ?? key;

export type Cast = Map<number, CastOverride>;

export interface CatalogCostume {
  id: string;
  characterId: number;
  seriesId: number;
  /** Hairstyle variant (the id's last two digits). */
  hair: number;
  nameJa: string;
  /** The viewer can load it (avatar, face and model exported to live/). */
  exported: boolean;
  /** It has a picture in live/costume-thumb/. */
  thumb: boolean;
  /** Live ids whose members wore it. */
  wornIn: string[];
}

export interface CostumeCatalog {
  series: Record<string, { ja: string; en: string }>;
  lives: Record<string, string>;
  costumes: CatalogCostume[];
}

const PREFIX = "3d_costume_";

/** The character a costume belongs to: `3d_costume_<series 4><character 4><variant 2>`. */
export function characterOf(costume: string): number {
  return Number(costume.slice(PREFIX.length + 4, PREFIX.length + 8));
}

let catalogPromise: Promise<CostumeCatalog> | null = null;

export function loadCostumeCatalog(): Promise<CostumeCatalog> {
  catalogPromise ??= fetch(dataUrl("live_costumes.json")).then((r) => {
    if (!r.ok) throw new Error(`live_costumes.json: HTTP ${r.status}`);
    return r.json() as Promise<CostumeCatalog>;
  });
  catalogPromise.catch(() => (catalogPromise = null)); // retry on the next call
  return catalogPromise;
}

/**
 * Character ids in letter order: a = 1021 Kozue … k = 1052 Ceras, l = 9012 Maika, m = 9013 Aoi. Written out
 * (not CAST_NAMES_EN's keys, which sort numerically) so a new character can only be appended: shared links
 * keep their letters.
 */
const LETTERS = [1021, 1022, 1023, 1031, 1032, 1033, 1041, 1042, 1043, 1051, 1052, 9012, 9013];
const letterOf = (cid: number) => (LETTERS.indexOf(cid) >= 0 ? String.fromCharCode(97 + LETTERS.indexOf(cid)) : null);
const cidOf = (letter: string) => LETTERS[letter.charCodeAt(0) - 97];
const CODE_RE = new RegExp(`^(\\d)(\\d\\d)([a-${String.fromCharCode(96 + LETTERS.length)}])(\\d{1,2})$`);

/** Set (or with an empty value, drop) a query parameter in the address bar, keeping `cast` readable in a shared link. */
export function setParam(name: string, value: string) {
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(name, value);
  else url.searchParams.delete(name);
  // URLSearchParams re-escapes the whole query; undo it in the cast's value only (another parameter's %2B
  // must stay one)
  url.search = url.search.replace(/([?&]cast=)([^&]*)/, (_, key: string, v: string) =>
    key + v.replace(/%40/g, "@").replace(/%21/g, "!").replace(/%2B/gi, "+"));
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
}

/** A costume id's URL code (319g1), see the top of the file. */
export function costumeCode(costume: string): string {
  const d = costume.slice(PREFIX.length);
  const letter = letterOf(Number(d.slice(4, 8)));
  return d[1] === "0" && letter ? `${d[0]}${d.slice(2, 4)}${letter}${Number(d.slice(8))}` : `!${d}`;
}

/** The costume id of a URL code, or null if it isn't one. */
export function costumeFromCode(code: string): string | null {
  const m = CODE_RE.exec(code);
  if (m) return `${PREFIX}${m[1]}0${m[2]}${cidOf(m[3])}${m[4].padStart(2, "0")}`;
  const whole = /^!(\d{10})$/.exec(code);
  return whole ? PREFIX + whole[1] : null;
}

/** The cast in the URL's `cast` parameter, for a live whose members are `members` (in index.json order). */
export function parseCast(params: URLSearchParams, members: number[]): Cast {
  const cast: Cast = new Map();
  (params.get("cast") ?? "").split(".").forEach((token, i) => {
    const slot = members[i];
    if (slot === undefined || !token) return;
    const [codes, src] = token.split("@");
    const [code, headCode] = (codes ?? "").split(/[+ ]/); // a query string's "+" reads back as a space
    const o: CastOverride = {};
    const costume = code ? costumeFromCode(code) : null;
    if (costume) o.costume = costume;
    const head = headCode ? costumeFromCode(headCode) : null;
    if (head) o.head = head;
    const source = src ? cidOf(src) : undefined;
    if (source !== undefined && source !== slot && members.includes(source)) o.source = source;
    if (o.costume || o.head || o.source !== undefined) cast.set(slot, o);
  });
  return cast;
}

/** Write the cast into the address bar (replaceState, no history entry), so Share links carry it. */
export function writeCast(cast: Cast, members: number[]) {
  const tokens = members.map((cid) => {
    const o = cast.get(cid);
    const src = o?.source !== undefined ? letterOf(o.source) : null;
    return `${o?.costume ? costumeCode(o.costume) : ""}${o?.head ? `+${costumeCode(o.head)}` : ""}${src ? `@${src}` : ""}`;
  });
  while (tokens.length && !tokens[tokens.length - 1]) tokens.pop();
  setParam("cast", tokens.join("."));
}

/**
 * The members hidden by the URL's `hide` parameter: their letters, as in `cast` (`?hide=f` = Rurino), so a
 * shared link can leave a slot empty. null when the link has none, or names none of this live's members (a
 * stray or empty value): the live's saved choice then stands.
 */
export function parseHidden(params: URLSearchParams, members: number[]): number[] | null {
  const v = params.get("hide");
  const hidden = v ? members.filter((cid) => [...v].some((letter) => cidOf(letter) === cid)) : [];
  return hidden.length ? hidden : null;
}

/** Write the hidden members into the address bar like writeCast, so Share links carry them. */
export function writeHidden(hidden: number[], members: number[]) {
  setParam("hide", members.filter((cid) => hidden.includes(cid)).map(letterOf).join(""));
}

/** An override that changes nothing is dropped, so `cast.size` is the number of changed slots. */
export function setOverride(cast: Cast, cid: number, o: CastOverride): Cast {
  const next = new Map(cast);
  const clean: CastOverride = {};
  if (o.costume) clean.costume = o.costume;
  if (o.head && o.head !== o.costume) clean.head = o.head; // an outfit's own head is no graft
  if (o.source !== undefined && o.source !== cid) clean.source = o.source;
  if (clean.costume || clean.head || clean.source !== undefined) next.set(cid, clean);
  else next.delete(cid);
  return next;
}

/**
 * Expression key -> its words, so the characters' differently spelled keys meet: no `expression_`
 * prefix, no numbered variants (`-01`, `-02`), Kaho's `laught` typo fixed, and order-free
 * (`laugh-cool` = `cool-laugh`).
 */
function words(key: string): string[] {
  return key
    .replace(/^expression_/, "")
    .replace(/laught/g, "laugh")
    .split("-")
    .filter((w) => w && !/^\d+$/.test(w))
    .sort();
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((w, i) => w === b[i]);

/** Subsets of `ws`, largest first, those keeping "close" (eyes shut) ahead of those that don't. */
function subsets(ws: string[]): string[][] {
  const out: string[][] = [];
  for (let mask = (1 << ws.length) - 1; mask > 0; mask--) out.push(ws.filter((_, i) => mask & (1 << i)));
  const closed = (s: string[]) => (s.includes("close") ? 0 : 1);
  return out.sort((a, b) => b.length - a.length || closed(a) - closed(b));
}

/** Stand-ins for expressions a character doesn't have (Tsuzuri has no laugh, Ginko no happy). */
const SIMILAR: Record<string, string[]> = {
  laugh: ["happy", "smile"], happy: ["laugh", "smile"], sad: ["painful"], painful: ["sad"],
  surprised: ["surprise"], surprise: ["surprised"],
};

/** `ws`, then `ws` with one word swapped for a SIMILAR one. */
function variants(ws: string[]): string[][] {
  const out = [ws];
  ws.forEach((w, i) => {
    for (const alt of SIMILAR[w] ?? []) out.push(ws.map((x, j) => (j === i ? alt : x)).sort());
  });
  return out;
}

/**
 * Map one character's expression indices (the recording's expression track) onto another face's.
 * Each character has their own ExpressionSettings list: Kaho 20, Kozue 31, Hime 25 with `-02` keys, so an
 * index means something else on another face. Matched by key, label, key words, the fewest words more
 * (`wink-l` -> `wink-laugh-l`), the same with a SIMILAR word (`laugh` -> `happy`), then the most words
 * of the key (`cool-wink-l` -> `cool`), else the normal face (eyes shut if they were).
 */
export function expressionRemap(src: FaceJson, dst: FaceJson): Int16Array {
  const out = new Int16Array(Math.max(0, ...src.expressions.map((e) => e.index + 1)));
  const targets = dst.expressions.filter((e) => e.enable && dst.face[e.key]).map((e) => ({ e, ws: words(e.key) }));
  const label = (s: string) => s.normalize("NFKC").replace(/(\d+|[AB])$/, "");
  const equal = (ws: string[]) => targets.find((t) => same(t.ws, ws));
  // more words, but never shut eyes that were open
  const superset = (ws: string[]) =>
    targets
      .filter((t) => ws.every((w) => t.ws.includes(w)) && (ws.includes("close") || !t.ws.includes("close")))
      .sort((a, b) => a.ws.length - b.ws.length)[0];
  const normal = (closed: boolean) => (closed && equal(["close", "normal"])) || equal(["normal"]) || targets[0];
  for (const slot of src.expressions) {
    // what her own face draws for the slot (FaceRig: a disabled slot shows its RETIRED_SLOTS face, else normal)
    const key = slot.enable ? slot.key : (RETIRED_SLOTS[src.character]?.[slot.index] ?? "expression_normal");
    const e = src.expressions.find((x) => x.enable && x.key === key) ?? { ...slot, key, label: "" };
    const ws = words(e.key);
    const hit =
      targets.find((t) => t.e.key === e.key) ??
      (e.label ? targets.find((t) => label(t.e.label) === label(e.label)) : undefined) ??
      variants(ws).map((v) => equal(v) ?? superset(v)).find(Boolean) ??
      subsets(ws).map(equal).find(Boolean);
    const t = hit ?? normal(ws.includes("close"));
    out[slot.index] = t ? t.e.index : 0; // FaceRig looks slots up by their index
  }
  return out;
}
