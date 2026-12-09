/**
 * The choreo viewer's cast overrides: per performer slot, a costume to wear instead of the recorded
 * ones (any character's: the recorded muscles drive any avatar, which all share the humanoid bones
 * and sub-bone order) and the recorded performer whose motion drives the slot. LiveStage applies them
 * (setCast), CastEditor.tsx edits them, and the URL carries them so a shared link shows the same cast:
 *   ?wear=1031:3020104101,1032:3001104201   slot cid : costume id without "3d_costume_"
 *   ?motion=1032:1031                       slot cid : source cid
 *
 * Costume names and availability: public/data/live_costumes.json (scripts/build_live_costume_catalog.py).
 */
import { dataUrl } from "../remoteAssets";
import type { FaceJson } from "./face";

export interface CastOverride {
  /** Costume id (`3d_costume_…`) worn for the whole live instead of the recorded periods. */
  costume?: string;
  /** Character id of the recorded performer whose motion, face and props drive this slot. */
  source?: number;
}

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

function pairs(value: string | null): [number, string][] {
  if (!value) return [];
  return value.split(",").flatMap((p) => {
    const [slot, v] = p.split(":");
    return /^\d+$/.test(slot ?? "") && v ? [[Number(slot), v] as [number, string]] : [];
  });
}

/** The cast in the URL's `wear` / `motion` parameters (empty when there are none). */
export function parseCast(params: URLSearchParams): Cast {
  const cast: Cast = new Map();
  const get = (cid: number) => cast.get(cid) ?? cast.set(cid, {}).get(cid)!;
  for (const [cid, v] of pairs(params.get("wear"))) if (/^\d{10}$/.test(v)) get(cid).costume = PREFIX + v;
  for (const [cid, v] of pairs(params.get("motion"))) if (/^\d+$/.test(v) && Number(v) !== cid) get(cid).source = Number(v);
  return cast;
}

/** Write the cast into the address bar (replaceState, no history entry), so Share links carry it. */
export function writeCast(cast: Cast) {
  const url = new URL(window.location.href);
  const wear = [...cast].filter(([, o]) => o.costume).map(([cid, o]) => `${cid}:${o.costume!.slice(PREFIX.length)}`);
  const motion = [...cast].filter(([, o]) => o.source !== undefined).map(([cid, o]) => `${cid}:${o.source}`);
  if (wear.length) url.searchParams.set("wear", wear.join(","));
  else url.searchParams.delete("wear");
  if (motion.length) url.searchParams.set("motion", motion.join(","));
  else url.searchParams.delete("motion");
  url.search = url.search.replace(/%3A/gi, ":").replace(/%2C/gi, ","); // readable in a shared link
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
}

/** An override that changes nothing is dropped, so `cast.size` is the number of changed slots. */
export function setOverride(cast: Cast, cid: number, o: CastOverride): Cast {
  const next = new Map(cast);
  const clean: CastOverride = {};
  if (o.costume) clean.costume = o.costume;
  if (o.source !== undefined && o.source !== cid) clean.source = o.source;
  if (clean.costume || clean.source !== undefined) next.set(cid, clean);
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
  const out = new Int16Array(src.expressions.length);
  const targets = dst.expressions.filter((e) => e.enable && dst.face[e.key]).map((e) => ({ e, ws: words(e.key) }));
  const label = (s: string) => s.normalize("NFKC").replace(/(\d+|[AB])$/, "");
  const equal = (ws: string[]) => targets.find((t) => same(t.ws, ws));
  // more words, but never shut eyes that were open
  const superset = (ws: string[]) =>
    targets
      .filter((t) => ws.every((w) => t.ws.includes(w)) && (ws.includes("close") || !t.ws.includes("close")))
      .sort((a, b) => a.ws.length - b.ws.length)[0];
  const normal = (closed: boolean) => (closed && equal(["close", "normal"])) || equal(["normal"]) || targets[0];
  src.expressions.forEach((e, i) => {
    const ws = words(e.key);
    const hit = !e.enable
      ? undefined
      : targets.find((t) => t.e.key === e.key) ??
        targets.find((t) => label(t.e.label) === label(e.label)) ??
        variants(ws).map((v) => equal(v) ?? superset(v)).find(Boolean) ??
        subsets(ws).map(equal).find(Boolean);
    const t = hit ?? normal(ws.includes("close"));
    out[i] = t ? dst.expressions.indexOf(t.e) : 0; // FaceRig looks expressions up by position
  });
  return out;
}
