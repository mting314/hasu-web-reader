import * as THREE from "three";
import { ASSET_VERSIONS } from "./assetVersions";

/**
 * Optional remote asset hosting (the hasu-web-reader-assets GCS bucket / Cloud Run signer)
 * and subpath-aware URL resolution (e.g. `/hasu-web-reader/` on GitHub Pages).
 *
 * Protected prefixes (`pjsk/`) require a private dev key saved once per browser via
 * `#devKey=<secret>` (or `?devKey=<secret>`, immediately stripped from the URL bar and stored
 * in `localStorage["hasu-reader.devKey"]`; `#devKey=clear` removes it).
 */
const BASE = String(import.meta.env.VITE_ASSET_BASE_URL ?? "").replace(/\/+$/, "");
const APP_BASE = String(import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");
const PREFIXES = String(import.meta.env.VITE_REMOTE_ASSET_PREFIXES ?? "")
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);
const PROTECTED_PREFIXES = ["pjsk/"];
const DEV_KEY_STORAGE = "hasu-reader.devKey";

function consumeDevKeyFromUrl(reloadOnChange = false): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
    const raw = hashParams.get("devKey") ?? url.searchParams.get("devKey");
    if (raw === null) return;
    if (raw === "" || raw === "clear" || raw === "off") {
      localStorage.removeItem(DEV_KEY_STORAGE);
    } else {
      localStorage.setItem(DEV_KEY_STORAGE, raw.trim());
    }
    url.searchParams.delete("devKey");
    if (hashParams.has("devKey")) {
      hashParams.delete("devKey");
      const nextHash = hashParams.toString();
      url.hash = nextHash ? `#${nextHash}` : "";
    }
    window.history.replaceState(null, "", url.toString());
    if (reloadOnChange) window.location.reload();
  } catch {
    // ignore storage / URL errors
  }
}

consumeDevKeyFromUrl(false);
if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => consumeDevKeyFromUrl(true));
}

function getDevKey(): string {
  try {
    const fromEnv = String(import.meta.env.VITE_DEV_ACCESS_KEY ?? "").trim();
    if (fromEnv) return fromEnv;
    return (localStorage.getItem(DEV_KEY_STORAGE) ?? "").trim();
  } catch {
    return "";
  }
}

/** True when protected dev-only asset prefixes (`pjsk/`) can be loaded in this session. */
export function hasDevKey(): boolean {
  return !BASE || Boolean(getDevKey());
}

/**
 * Resolve a file under `public/data/` respecting Vite's `base` subpath. `?b=` is this build's id, so a
 * deploy's new code never reads the previous deploy's JSON from the browser cache (Pages caches 10 min).
 */
export function dataUrl(relPath: string): string {
  return `${APP_BASE}data/${relPath.replace(/^\/+/, "")}?b=${__BUILD_ID__}`;
}

function extractAssetRelPath(url: string): string | null {
  if (url.startsWith("/assets/")) {
    return url.slice("/assets/".length);
  }
  if (APP_BASE !== "/" && url.startsWith(`${APP_BASE}assets/`)) {
    return url.slice(`${APP_BASE}assets/`.length);
  }
  try {
    const u = new URL(url, window.location.href);
    if (u.origin === window.location.origin) {
      if (u.pathname.startsWith("/assets/")) {
        return u.pathname.slice("/assets/".length) + u.search;
      }
      if (APP_BASE !== "/" && u.pathname.startsWith(`${APP_BASE}assets/`)) {
        return u.pathname.slice(`${APP_BASE}assets/`.length) + u.search;
      }
    }
  } catch {
    // not a URL we handle
  }
  return null;
}

function matchesPrefixList(relPath: string, list: string[]): boolean {
  const withSlash = relPath.endsWith("/") ? relPath : `${relPath}/`;
  return list.some((p) => {
    const norm = p.endsWith("/") ? p : `${p}/`;
    return relPath.startsWith(p) || withSlash.startsWith(norm);
  });
}

function matchesPrefix(relPath: string): boolean {
  if (PREFIXES.length === 0) return true;
  return matchesPrefixList(relPath, PREFIXES);
}

/**
 * Append `v=<version of the file's directory>` (src/assetVersions.ts, scripts/update_asset_versions.py).
 * The signer keys its signed URLs on it, so after a re-export is uploaded and the versions redeployed,
 * the browser asks for URLs it has never cached instead of serving old copies (a versioned signed link
 * stays the same for a 6-day window, and the bucket's objects are cached for 7 days).
 */
function versioned(path: string): string {
  const q = path.indexOf("?");
  const file = q < 0 ? path : path.slice(0, q);
  // only files (a name with an extension): a directory base (a prop's textureDir, `/assets/live/costume`)
  // gets joined with file names, and those URLs are versioned when they come through here
  const slash = file.lastIndexOf("/");
  if (slash < 0 || !file.slice(slash + 1).includes(".") || /[?&]v=/.test(path)) return path;
  let dir = file.slice(0, slash);
  try {
    dir = decodeURIComponent(dir);
  } catch {
    // keep it encoded
  }
  const v = ASSET_VERSIONS[dir];
  return v ? `${path}${q < 0 ? "?" : "&"}v=${v}` : path;
}

export function assetUrl(url: string): string {
  // a bucket URL built from an unversioned base (textureDir + file, a GLB's external textures)
  if (BASE && url.startsWith(`${BASE}/`)) {
    const rel = url.slice(BASE.length + 1);
    const key = /^_k\/[^/]+\//.exec(rel)?.[0] ?? "";
    return `${BASE}/${key}${versioned(rel.slice(key.length))}`;
  }
  const path = extractAssetRelPath(url);
  if (path === null) return url;
  if (BASE && matchesPrefix(path)) {
    if (matchesPrefixList(path, PROTECTED_PREFIXES)) {
      const dk = getDevKey();
      return dk ? `${BASE}/_k/${encodeURIComponent(dk)}/${versioned(path)}` : `${BASE}/${versioned(path)}`;
    }
    return `${BASE}/${versioned(path)}`;
  }
  if (APP_BASE !== "/" && url.startsWith("/assets/")) {
    return `${APP_BASE}assets/${path}`;
  }
  return url;
}

/**
 * Rewrite every "/assets/..." string inside loaded scenario/catalog data to its resolved URL,
 * so all consumers (audio elements, <img>, prefetch, Three.js) pick up remote or subpath hosting
 * without each call site knowing about it.
 */
export function rewriteAssetUrls<T>(data: T): T {
  if (!BASE && APP_BASE === "/") return data;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return v.startsWith("/assets/") ? assetUrl(v) : v;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = walk(v[i]);
      return v;
    }
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) o[k] = walk(o[k]);
      return o;
    }
    return v;
  };
  return walk(data) as T;
}

/**
 * "Reload latest files": after a deploy the browser can keep serving old copies (the signer's redirects
 * and the files are cached under them, and some loads ask for force-cache). JS can't
 * empty the HTTP cache, but a request can skip it: refreshAssets() flags the next page load and reloads,
 * and on that load fetches go to the network (`cache: "reload"`) until a URL has come back once, which
 * also replaces its cached copy for later visits. Three.js TextureLoader images and <audio> elements
 * don't go through fetch and aren't covered.
 */
const REFRESH_FLAG = "hasu-reader.refreshAssets";
const REFRESH_PARAM = "refreshAssets"; // the flag when sessionStorage isn't available
const refreshing = (() => {
  if (typeof window === "undefined") return false;
  let on = false;
  try {
    on = sessionStorage.getItem(REFRESH_FLAG) === "1";
    sessionStorage.removeItem(REFRESH_FLAG);
  } catch {
    // storage blocked: the URL parameter below
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has(REFRESH_PARAM)) {
      on = true;
      url.searchParams.delete(REFRESH_PARAM);
      window.history.replaceState(null, "", url.toString());
    }
  } catch {
    // ignore URL errors
  }
  return on;
})();

export function refreshAssets(): void {
  try {
    sessionStorage.setItem(REFRESH_FLAG, "1");
    window.location.reload();
  } catch {
    const url = new URL(window.location.href);
    url.searchParams.set(REFRESH_PARAM, "1");
    window.location.assign(url.toString());
  }
}

/**
 * On a refreshing load, requests skip the HTTP cache until their URL has come back successfully once
 * (so a request racing the first, or a retry after a failure, is fresh too; later ones use the cache).
 */
function installRefreshFetch() {
  const fresh = new Set<string>();
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let key: string;
    try {
      key = new URL(raw, window.location.href).href;
    } catch {
      return nativeFetch(input, init);
    }
    if (!/^https?:/.test(key) || fresh.has(key)) return nativeFetch(input, init);
    return nativeFetch(input, { ...init, cache: "reload" }).then((res) => {
      if (res.ok) fresh.add(key);
      return res;
    });
  };
  console.info("[assets] reloading files from the network (Reload latest files)");
}

export function installRemoteAssets() {
  consumeDevKeyFromUrl(false);
  if (refreshing) installRefreshFetch(); // underneath the rewrite below, which hands it final URLs
  if (!BASE && APP_BASE === "/") return;
  THREE.DefaultLoadingManager.setURLModifier(assetUrl);
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) =>
    nativeFetch(typeof input === "string" ? assetUrl(input) : input, init);
  if (BASE) {
    console.info(
      `[assets] ${PREFIXES.length ? PREFIXES.map((p) => `/assets/${p}*`).join(", ") : "all /assets/*"} -> ${BASE}`
    );
  }
}
