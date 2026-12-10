import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { createFirestoreCounter, createGcs, createRecaptchaVerifier, createShareHandler } from "./share.mjs";

/**
 * Cloud Run GCS V4 Signed-URL Redirect Service for hasu-web-reader.
 *
 * Validates Origin/Referer and object path prefix, enforces DEV_ACCESS_KEY on protected
 * prefixes (`/_k/<key>/pjsk/...`), signs a short-lived GCS V4 URL via the keyless IAM
 * Credentials `signBlob` API (cached in memory per instance), and 302-redirects the browser
 * directly to `https://storage.googleapis.com/<bucket>/<path>?X-Goog-...`.
 */

const PORT = Number(process.env.PORT || 8080);
const BUCKET = process.env.BUCKET_NAME || "hasu-web-reader-assets";
const SIGN_EXPIRES_SEC = Number(process.env.SIGN_EXPIRES_SEC || 3600); // 60 min signature
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 2700_000); // 45 min server cache
const BROWSER_MAX_AGE_SEC = Number(process.env.BROWSER_MAX_AGE_SEC || 900); // 15 min browser cache
const MAX_CACHE_ENTRIES = 20_000;
// Versioned requests (?v=, the client's directory hash) get a link that stays identical for a whole
// window: signed as of the window's start, so every instance produces the same URL and browsers keep
// the file (Cache-Control on the objects) instead of re-downloading it each time the link rotates.
// A new version changes the link anyway (v is signed into it). Unversioned requests (pjsk/, old pages)
// keep the short rotating links above, since nothing would bust a long cache for them.
// Google rotates the signBlob key now and then; a re-sign after that gives a different link (one
// extra download), so "identical for the whole window" holds per signing key.
const STABLE_EXPIRES_SEC = 604_800; // 7 days, the V4 maximum: at a window's end a link has a day left
const STABLE_REDIRECT_MAX_AGE_SEC = 86_400; // the 302, never past the link's expiry (less an hour)
/** The window must leave a link valid past its end (a day at least): anything else falls back to 6 days. */
export function parseStableWindowSec(raw) {
  const sec = Number(raw);
  return Number.isFinite(sec) && sec >= 3600 && sec <= STABLE_EXPIRES_SEC - 86_400 ? sec : 6 * 86_400;
}
const STABLE_WINDOW_SEC = parseStableWindowSec(process.env.STABLE_WINDOW_SEC);
const VERSIONS_PER_OBJECT = 2; // e.g. the current page and an older tab during a rollout

const DEFAULT_PREFIXES = ["3d/", "assets/", "bgm/", "live/", "sound/", "story/"];
const DEFAULT_PROTECTED_PREFIXES = ["pjsk/"];
const DEFAULT_HOSTS = ["mting314.github.io", "localhost", "127.0.0.1"];

export function parseCsv(raw, fallback) {
  if (raw === undefined || raw === null || !String(raw).trim()) return fallback;
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** RFC 3986 percent-encoding required by GCS V4 canonical request. */
export function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function encodeGcsPath(objectPath) {
  return objectPath.split("/").map(encodeRfc3986).join("/");
}

export function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function formatGoogDate(date) {
  const iso = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return { timestamp: iso, datestamp: iso.slice(0, 8) };
}

/**
 * The client's `?v=` (a content hash of the file's directory, src/assetVersions.ts), or "" if absent or
 * malformed. A new version gets a fresh signature (v is signed into the link): a URL the browser has never
 * cached, instead of the previous upload's bytes, which a versioned link keeps for up to 6 days.
 */
export function parseVersion(rawUrl) {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return "";
  const v = new URLSearchParams(rawUrl.slice(qIdx + 1)).get("v") || "";
  return /^[A-Za-z0-9_-]{1,32}$/.test(v) ? v : "";
}

/**
 * Constant-time comparison of a provided dev key against the configured secret.
 */
export function verifyDevKey(provided, expected) {
  const exp = String(expected || "").trim();
  const prov = String(provided || "").trim();
  if (!exp || !prov) return false;
  const a = createHash("sha256").update(prov, "utf8").digest();
  const b = createHash("sha256").update(exp, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Strip optional `/_k/<devKey>/` prefix from pathname before validating the GCS object path.
 */
export function extractAuthAndPathname(pathname) {
  if (pathname && pathname.startsWith("/_k/")) {
    const rest = pathname.slice("/_k/".length);
    const slash = rest.indexOf("/");
    if (slash <= 0) {
      return { providedKey: null, cleanPathname: "" };
    }
    try {
      const providedKey = decodeURIComponent(rest.slice(0, slash));
      return { providedKey, cleanPathname: rest.slice(slash) };
    } catch {
      return { providedKey: null, cleanPathname: "" };
    }
  }
  return { providedKey: null, cleanPathname: pathname };
}

/**
 * Validate and normalize the URL pathname into a safe bucket-relative object key.
 * Returns `{ ok: true, key, protected: boolean }` or `{ ok: false, status, reason }`.
 */
export function validateObjectPath(
  pathname,
  allowedPrefixes = DEFAULT_PREFIXES,
  protectedPrefixes = DEFAULT_PROTECTED_PREFIXES
) {
  if (!pathname || pathname === "/") {
    return { ok: false, status: 404, reason: "empty path" };
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { ok: false, status: 400, reason: "malformed URI encoding" };
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return { ok: false, status: 400, reason: "invalid path character" };
  }
  const key = decoded.replace(/^\/+/, "");
  if (!key || key.endsWith("/") || key.includes("//")) {
    return { ok: false, status: 400, reason: "invalid object key" };
  }
  const segments = key.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, status: 400, reason: "path traversal rejected" };
  }
  if (protectedPrefixes.some((prefix) => key.startsWith(prefix))) {
    return { ok: true, key, protected: true };
  }
  if (allowedPrefixes.some((prefix) => key.startsWith(prefix))) {
    return { ok: true, key, protected: false };
  }
  return { ok: false, status: 403, reason: "prefix not allowed" };
}

function extractHostname(headerVal) {
  if (!headerVal || headerVal === "null") return null;
  try {
    return new URL(headerVal).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Enforce that browser requests originate from an allowed host via Origin or Referer.
 */
export function checkRequestOrigin(headers, allowedHosts = DEFAULT_HOSTS) {
  const hostSet = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const origin = headers.origin;
  if (origin) {
    const h = extractHostname(origin);
    return Boolean(h && hostSet.has(h));
  }
  const referer = headers.referer;
  if (referer) {
    const h = extractHostname(referer);
    return Boolean(h && hostSet.has(h));
  }
  return false;
}

/**
 * Build the GCS V4 canonical request, string-to-sign, and unsigned query string.
 * extraHeaders ([name, value], e.g. a share upload's content-type and x-goog-content-length-range) are
 * signed beside host, so the request has to send exactly those values.
 */
export function prepareV4SignInput({
  bucket,
  objectKey,
  method,
  serviceAccountEmail,
  now,
  expiresSec,
  extraQuery = [],
  extraHeaders = [],
}) {
  const { timestamp, datestamp } = formatGoogDate(now);
  const credentialScope = `${datestamp}/auto/storage/goog4_request`;
  const credential = `${serviceAccountEmail}/${credentialScope}`;
  const resourcePath = `/${encodeRfc3986(bucket)}/${encodeGcsPath(objectKey)}`;
  const headers = [["host", "storage.googleapis.com"], ...extraHeaders]
    .map(([k, v]) => [k.toLowerCase(), String(v).trim()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = headers.map(([k]) => k).join(";");

  const queryEntries = [
    ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
    ["X-Goog-Credential", credential],
    ["X-Goog-Date", timestamp],
    ["X-Goog-Expires", String(expiresSec)],
    ["X-Goog-SignedHeaders", signedHeaders],
    ...extraQuery,
  ];
  const canonicalQuery = queryEntries
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) // V4 wants the query sorted by name
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    method,
    resourcePath,
    canonicalQuery,
    headers.map(([k, v]) => `${k}:${v}\n`).join(""),
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "GOOG4-RSA-SHA256",
    timestamp,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  return {
    resourcePath,
    canonicalQuery,
    canonicalRequest,
    stringToSign,
  };
}

/**
 * The service account's email and an OAuth token from the Cloud Run metadata server (cached). Used by
 * the signer below and by the share routes' GCS calls (share.mjs). GCP_ACCESS_TOKEN overrides the token
 * for a local run (`gcloud auth print-access-token`).
 */
export function createMetadataAuth({
  serviceAccountEmail = process.env.SERVICE_ACCOUNT_EMAIL || "",
  fetchImpl = globalThis.fetch,
  localToken = process.env.GCP_ACCESS_TOKEN || "",
} = {}) {
  let cachedEmail = serviceAccountEmail;
  let cachedToken = "";
  let tokenExpiresAt = 0;
  let inflightToken = null;

  async function getEmail() {
    if (cachedEmail) return cachedEmail;
    const res = await fetchImpl(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email",
      { headers: { "Metadata-Flavor": "Google" } }
    );
    if (!res.ok) throw new Error(`metadata email HTTP ${res.status}`);
    cachedEmail = (await res.text()).trim();
    return cachedEmail;
  }

  async function getAccessToken() {
    if (localToken) return localToken;
    const now = Date.now();
    if (cachedToken && now < tokenExpiresAt) return cachedToken;
    if (!inflightToken) {
      inflightToken = (async () => {
        const res = await fetchImpl(
          "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
          { headers: { "Metadata-Flavor": "Google" } }
        );
        if (!res.ok) throw new Error(`metadata token HTTP ${res.status}`);
        const data = await res.json();
        cachedToken = data.access_token;
        const ttlSec = Math.max(60, Number(data.expires_in || 3600) - 300);
        tokenExpiresAt = Date.now() + ttlSec * 1000;
        return cachedToken;
      })().finally(() => {
        inflightToken = null;
      });
    }
    return inflightToken;
  }

  return { getEmail, getAccessToken };
}

/**
 * Default GCP Cloud Run signer using Metadata Server + IAM Credentials `signBlob`.
 */
export function createIamBlobSigner({
  serviceAccountEmail = process.env.SERVICE_ACCOUNT_EMAIL || "",
  fetchImpl = globalThis.fetch,
  auth = createMetadataAuth({ serviceAccountEmail, fetchImpl }),
} = {}) {
  const { getEmail, getAccessToken } = auth;

  return async function signUrl({
    bucket,
    objectKey,
    method,
    now = new Date(),
    expiresSec = SIGN_EXPIRES_SEC,
    extraQuery = [],
    extraHeaders = [],
  }) {
    const [email, token] = await Promise.all([getEmail(), getAccessToken()]);
    const { resourcePath, canonicalQuery, stringToSign } = prepareV4SignInput({
      bucket,
      objectKey,
      method,
      serviceAccountEmail: email,
      now,
      expiresSec,
      extraQuery,
      extraHeaders,
    });
    const iamUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(
      email
    )}:signBlob`;
    const res = await fetchImpl(iamUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        payload: Buffer.from(stringToSign, "utf8").toString("base64"),
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`iam signBlob HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    const { signedBlob } = await res.json();
    const sigHex = Buffer.from(signedBlob, "base64").toString("hex");
    return `https://storage.googleapis.com${resourcePath}?${canonicalQuery}&X-Goog-Signature=${sigHex}`;
  };
}

/** The epoch-aligned window a versioned link belongs to (its signing date is `start`). */
export function stableWindow(nowMs, windowSec = STABLE_WINDOW_SEC) {
  const w = windowSec * 1000;
  const start = Math.floor(nowMs / w) * w;
  return { start, end: start + w };
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Max-Age": "3600",
};

export function createSignerHandler({
  bucket = BUCKET,
  allowedPrefixes = parseCsv(process.env.ALLOWED_PREFIXES, DEFAULT_PREFIXES),
  protectedPrefixes = parseCsv(process.env.PROTECTED_PREFIXES, DEFAULT_PROTECTED_PREFIXES),
  devAccessKey = process.env.DEV_ACCESS_KEY || "",
  allowedHosts = parseCsv(process.env.ALLOWED_HOSTS, DEFAULT_HOSTS),
  signUrl = createIamBlobSigner(),
  cacheTtlMs = CACHE_TTL_MS,
  browserMaxAgeSec = BROWSER_MAX_AGE_SEC,
  stableWindowSec = STABLE_WINDOW_SEC,
  clock = () => Date.now(),
  /** share.mjs's handler for /api/share and /s/ (null: those paths are plain asset paths, i.e. 403/404) */
  share = null,
} = {}) {
  const cache = new Map();
  const inflight = new Map();

  // Per object, the signed links of its last few versions (VERSIONS_PER_OBJECT): clients on two versions
  // don't evict each other, and made-up ?v= values only churn their own object's slot, never other
  // objects' signatures. Resolves to { url, expiresAt, linkExpiresAt } (ms).
  async function getCachedSignedUrl(method, objectKey, version = "") {
    const cacheKey = `${method}:${objectKey}`;
    const nowMs = clock();
    const slot = cache.get(cacheKey);
    const hit = slot?.get(version);
    if (hit && nowMs < hit.expiresAt) return hit;

    const win = version ? stableWindow(nowMs, stableWindowSec) : null;
    const flightKey = `${cacheKey}:${version}:${win ? win.start : ""}`;
    let pending = inflight.get(flightKey);
    if (!pending) {
      const request = win
        ? { bucket, objectKey, method, now: new Date(win.start), expiresSec: STABLE_EXPIRES_SEC, extraQuery: [["v", version]] }
        : { bucket, objectKey, method };
      pending = signUrl(request)
        .then((url) => {
          const signedAt = clock();
          const linkExpiresAt = win ? win.start + STABLE_EXPIRES_SEC * 1000 : signedAt + SIGN_EXPIRES_SEC * 1000;
          // reused until the window ends (or 45 min), and never within an hour of the link's expiry
          const expiresAt = Math.min(win ? win.end : signedAt + cacheTtlMs, linkExpiresAt - 3600_000);
          const entry = { url, expiresAt, linkExpiresAt };
          let s = cache.get(cacheKey);
          if (!s) {
            if (cache.size >= MAX_CACHE_ENTRIES) {
              const oldestKey = cache.keys().next().value;
              if (oldestKey !== undefined) cache.delete(oldestKey);
            }
            s = new Map();
            cache.set(cacheKey, s);
          }
          s.delete(version);
          s.set(version, entry);
          while (s.size > VERSIONS_PER_OBJECT) s.delete(s.keys().next().value);
          return entry;
        })
        .finally(() => {
          inflight.delete(flightKey);
        });
      inflight.set(flightKey, pending);
    }
    return pending;
  }

  return async function handler(req, res) {
    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

    if (rawPathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end('{"ok":true}');
      return;
    }

    if (share && (await share(req, res, rawPathname))) return;

    if (req.method === "OPTIONS") {
      if (!checkRequestOrigin(req.headers, allowedHosts)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...CORS_HEADERS, Allow: "GET, HEAD, OPTIONS" });
      res.end();
      return;
    }

    if (!checkRequestOrigin(req.headers, allowedHosts)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: origin not allowed");
      return;
    }

    const { providedKey, cleanPathname } = extractAuthAndPathname(rawPathname);
    const validated = validateObjectPath(cleanPathname, allowedPrefixes, protectedPrefixes);
    if (!validated.ok) {
      res.writeHead(validated.status, {
        ...CORS_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end(validated.reason);
      return;
    }

    if (validated.protected && !verifyDevKey(providedKey, devAccessKey)) {
      res.writeHead(403, {
        ...CORS_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end("Forbidden: dev key required");
      return;
    }

    try {
      const version = parseVersion(rawUrl);
      const signed = await getCachedSignedUrl(req.method, validated.key, version);
      const maxAge = version
        ? Math.max(0, Math.min(STABLE_REDIRECT_MAX_AGE_SEC, Math.floor((signed.linkExpiresAt - clock()) / 1000) - 3600))
        : browserMaxAgeSec;
      res.writeHead(302, {
        ...CORS_HEADERS,
        Location: signed.url,
        "Cache-Control": `private, max-age=${maxAge}`,
      });
      res.end();
    } catch (err) {
      console.error("[asset-signer] failed to sign:", validated.key, err?.message || err);
      res.writeHead(502, {
        ...CORS_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
      });
      res.end("Signing unavailable");
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const auth = createMetadataAuth();
  const signUrl = createIamBlobSigner({ auth });
  const allowedHosts = parseCsv(process.env.ALLOWED_HOSTS, DEFAULT_HOSTS);
  const shareBucket = process.env.SHARE_BUCKET || "";
  const project = process.env.PROJECT_ID || "";
  const siteKey = process.env.RECAPTCHA_SITE_KEY || "";
  const share = shareBucket
    ? createShareHandler({
        assetBucket: BUCKET,
        shareBucket,
        stagingBucket: process.env.SHARE_STAGING_BUCKET || `${shareBucket}-staging`,
        siteUrl: process.env.SITE_URL || "https://mting314.github.io/hasu-web-reader/",
        signUrl,
        gcs: createGcs(auth),
        checkOrigin: (headers) => checkRequestOrigin(headers, allowedHosts),
        takeDailyShare: createFirestoreCounter({
          project,
          database: process.env.FIRESTORE_DATABASE || "hasu-share",
          getAccessToken: auth.getAccessToken,
        }),
        // without a site key (a local run) there's no bot check
        verifyHuman: siteKey
          ? createRecaptchaVerifier({
              project,
              siteKey,
              minScore: Number(process.env.RECAPTCHA_MIN_SCORE) || 0.5,
              hostnames: allowedHosts,
              getAccessToken: auth.getAccessToken,
            })
          : null,
        project,
      })
    : null;
  const server = http.createServer(createSignerHandler({ signUrl, allowedHosts, share }));
  server.listen(PORT, () => {
    console.log(`[asset-signer] listening on :${PORT} for gs://${BUCKET}${shareBucket ? `, shares in gs://${shareBucket}` : ""}`);
  });
}
