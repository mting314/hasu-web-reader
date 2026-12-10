// hasu-admin: a private monitoring site for hasu-web-reader (Cloud Run, project future-name-201021).
// Sign in with Google, then the email must be on ALLOWED_EMAILS (auth.mjs). It shows the share links'
// health from the signer's structured logs (share.mjs, "Logs" in docs/asset-server.md), the signer's
// traffic and which lives people open, bucket sizes, and a gallery of shared clips with takedowns.
// Read-only apart from takedowns, which do what services/asset-signer/delete-share.sh does.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SESSION_COOKIE,
  createGoogleKeys,
  parseAllowlist,
  parseCookies,
  readSession,
  sessionCookie,
  signSession,
  verifyGoogleIdToken,
} from "./auth.mjs";
import { createGcs, createLogging, createMetadataAuth, createMonitoring, createShareQuota } from "./gcp.mjs";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");
const SHARE_ID_RE = /^[A-Za-z0-9]{10}$/;
const SIGNER = "hasu-asset-signer";

function log(severity, message, fields = {}) {
  const line = JSON.stringify({ severity, message, ...fields });
  (severity === "ERROR" || severity === "WARNING" ? console.error : console.log)(line);
}

/** "Chrome · Android" from a user agent: enough to see where previews fail. */
export function browserOf(ua = "") {
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\/|FxiOS/.test(ua) ? "Firefox"
    : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "other";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS"
    : /Windows/.test(ua) ? "Windows" : /Linux|CrOS/.test(ua) ? "Linux" : "other";
  return `${browser} · ${os}`;
}

const dayOf = (ts) => String(ts).slice(0, 10);
const bump = (obj, key, n = 1) => (obj[key] = (obj[key] || 0) + n);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** The last `days` UTC days, oldest first, as yyyy-mm-dd. */
export function dayRange(days, now) {
  const today = Date.parse(new Date(now).toISOString().slice(0, 10));
  return Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

/**
 * The signer's share log lines (share.mjs: share-create, share-done, share-mux, share-client-failure,
 * share-report) -> per-day counts and the breakdowns the overview shows.
 */
export function summarizeShareLogs(entries, days, now) {
  const perDay = Object.fromEntries(dayRange(days, now).map((d) => [d, { created: 0, published: 0, refused: 0, failed: 0, clientFailures: 0 }]));
  const refusals = {};
  const clientStages = {};
  const clientBrowsers = {};
  const scores = Array(10).fill(0); // reCAPTCHA scores in tenths
  const doneMs = [];
  const muxMs = [];
  const bytes = [];
  for (const e of entries) {
    const p = e.jsonPayload || {};
    const day = perDay[dayOf(e.timestamp)];
    if (!day) continue;
    if (p.outcome === "failed") day.failed++;
    if (p.event === "share-create") {
      if (p.outcome === "ok") day.created++;
      if (p.outcome === "refused") {
        day.refused++;
        bump(refusals, `create: ${String(p.reason).replace(/^bot check: .*/, "bot check")}`);
      }
      if (typeof p.score === "number") scores[Math.min(9, Math.floor(p.score * 10))]++;
    } else if (p.event === "share-done") {
      if (p.outcome === "ok") {
        day.published++;
        if (typeof p.ms === "number") doneMs.push(p.ms);
        if (typeof p.muxMs === "number") muxMs.push(p.muxMs);
        if (typeof p.bytes === "number") bytes.push(p.bytes);
      }
      if (p.outcome === "refused") {
        day.refused++;
        bump(refusals, `done: ${p.reason}`);
      }
    } else if (p.event === "share-client-failure") {
      day.clientFailures++;
      bump(clientStages, String(p.stage || "?").replace(/[\d.]+ ?(\/ ?\d+ )?(s|MB)…?/g, "…").trim());
      bump(clientBrowsers, browserOf(p.userAgent));
    }
  }
  return {
    days: Object.entries(perDay).map(([day, v]) => ({ day, ...v })),
    refusals,
    clientStages,
    clientBrowsers,
    scores,
    medians: { doneMs: median(doneMs), muxMs: median(muxMs), bytes: median(bytes) },
  };
}

/** Signer request log lines for live/<id>/index.json -> opens per live and per day, by the page's site. */
export function countLiveOpens(entries, days, now) {
  const perDay = Object.fromEntries(dayRange(days, now).map((d) => [d, 0]));
  const lives = {};
  const sites = {};
  for (const e of entries) {
    const live = /\/live\/([^/?]+)\/index\.json/.exec(e.httpRequest?.requestUrl || "")?.[1];
    if (!live) continue;
    const host = /^https?:\/\/([^/]+)/.exec(e.httpRequest?.referer || "")?.[1] || "(no referer)";
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    bump(sites, local ? "local dev (localhost)" : host);
    if (!local) {
      bump(lives, live);
      if (dayOf(e.timestamp) in perDay) perDay[dayOf(e.timestamp)]++;
    }
  }
  return { days: Object.entries(perDay).map(([day, opens]) => ({ day, opens })), lives, sites };
}

/** A small TTL cache for the expensive reads; concurrent misses share one fetch. */
function cached(ttlMs, fn, clock = () => Date.now()) {
  const store = new Map();
  const wrapped = (key, ...args) => {
    const hit = store.get(key);
    if (hit && clock() < hit.until) return hit.value;
    const value = fn(...args).catch((e) => {
      store.delete(key);
      throw e;
    });
    store.set(key, { value, until: clock() + ttlMs });
    return value;
  };
  wrapped.clear = () => store.clear();
  return wrapped;
}

const extOf = (mime) => (mime === "video/webm" ? "webm" : "mp4");

export function createAdminHandler({
  project,
  clientId,
  allowlist,
  sessionSecret,
  shareBucket,
  stagingBucket,
  sharePageBase,
  siteUrl,
  sharesPerDay = 300,
  gcs,
  logEntries,
  series,
  shareQuota,
  getKey,
  devLogin = false,
  clock = () => Date.now(),
}) {
  const signerLogs = `resource.type="cloud_run_revision" AND resource.labels.service_name="${SIGNER}"`;
  const since = (days) => new Date(clock() - days * 86_400_000).toISOString();
  const settle = async (p) => {
    try {
      return await p;
    } catch (e) {
      log("WARNING", `overview part failed: ${e.message}`, { event: "admin-read" });
      return { error: e.message };
    }
  };

  const overview = cached(120_000, async (days) => {
    const [shareEntries, openEntries, requests, latency, instances, storage, used] = await Promise.all([
      settle(logEntries(`${signerLogs} AND jsonPayload.event:"share" AND timestamp>="${since(days)}"`, { max: 20_000 })),
      settle(
        logEntries(
          `${signerLogs} AND logName="projects/${project}/logs/run.googleapis.com%2Frequests" AND httpRequest.requestUrl=~"/live/[^/?]+/index\\.json" AND timestamp>="${since(days)}"`,
          { max: 20_000 }
        )
      ),
      settle(series(`metric.type="run.googleapis.com/request_count" AND resource.labels.service_name="${SIGNER}"`, {
        hours: days * 24, alignSec: days > 2 ? 21_600 : 3600, groupBy: ["metric.label.response_code_class"],
      })),
      settle(series(`metric.type="run.googleapis.com/request_latencies" AND resource.labels.service_name="${SIGNER}"`, {
        hours: days * 24, alignSec: days > 2 ? 21_600 : 3600, reducer: "REDUCE_PERCENTILE_95",
      })),
      settle(series(`metric.type="run.googleapis.com/container/instance_count" AND resource.labels.service_name="${SIGNER}"`, {
        hours: days * 24, alignSec: days > 2 ? 21_600 : 3600, aligner: "ALIGN_MAX", groupBy: ["metric.label.state"],
      })),
      settle(series('metric.type="storage.googleapis.com/storage/total_bytes"', {
        hours: 72, alignSec: 86_400, aligner: "ALIGN_MEAN", groupBy: ["resource.label.bucket_name"],
      })),
      settle(shareQuota()),
    ]);
    const now = clock();
    return {
      generatedAt: new Date(now).toISOString(),
      days,
      quota: typeof used === "number" ? { used, cap: sharesPerDay } : used,
      shares: Array.isArray(shareEntries) ? summarizeShareLogs(shareEntries, days, now) : shareEntries,
      liveOpens: Array.isArray(openEntries) ? countLiveOpens(openEntries, days, now) : openEntries,
      requests,
      latency,
      instances,
      storage: Array.isArray(storage)
        ? Object.fromEntries(storage.map((s) => [s.labels.bucket_name, s.points.at(-1)?.[1] ?? null]))
        : storage,
    };
  });

  const events = cached(30_000, async (hours, minSeverity) => {
    // the signer's share events at minSeverity and up, and every sign-in and takedown here (the audit trail)
    const entries = await logEntries(
      `resource.type="cloud_run_revision" AND timestamp>="${since(hours / 24)}" AND (` +
        `(resource.labels.service_name="${SIGNER}" AND jsonPayload.event:"share" AND severity>=${minSeverity}) OR ` +
        `(resource.labels.service_name="hasu-admin" AND jsonPayload.event:"admin-"))`,
      { max: 300 }
    );
    return entries.map((e) => ({ timestamp: e.timestamp, severity: e.severity, trace: e.trace, ...e.jsonPayload }));
  });

  // share id -> { updated, meta }: metas are re-read only when the object changes
  const metas = new Map();
  const shareList = cached(60_000, () => gcs.list(shareBucket, "s/", "s/*.json"));

  async function shares(limit, before) {
    const objects = (await shareList("all"))
      .map((o) => ({ ...o, id: o.name.slice(2, -5) }))
      .filter((o) => SHARE_ID_RE.test(o.id) && (!before || o.timeCreated < before))
      .sort((a, b) => (a.timeCreated < b.timeCreated ? 1 : -1));
    const page = objects.slice(0, limit);
    const items = await Promise.all(
      page.map(async (o) => {
        let hit = metas.get(o.id);
        if (!hit || hit.updated !== o.updated) {
          hit = { updated: o.updated, meta: (await gcs.readJson(shareBucket, o.name).catch(() => null)) || {} };
          metas.set(o.id, hit);
        }
        const m = hit.meta;
        const t = Math.round(Number(m.t) || 0);
        const q = new URLSearchParams({ live: m.live || "", t: String(t) });
        if (m.cast) q.set("cast", m.cast);
        const viewer = new URL(`live.html?${q}`, siteUrl).toString();
        q.set("clip", o.id);
        return {
          id: o.id,
          objectCreated: o.timeCreated,
          ...m,
          view: undefined,
          clipUrl: m.status === "ready" ? `https://storage.googleapis.com/${shareBucket}/s/${o.id}.${extOf(m.mime)}` : null,
          thumbUrl: m.status === "ready" ? `https://storage.googleapis.com/${shareBucket}/s/${o.id}.jpg` : null,
          shareUrl: `${sharePageBase}/live.html?${q}`,
          viewerUrl: viewer,
        };
      })
    );
    return { total: objects.length, items, next: objects.length > limit ? page.at(-1).timeCreated : null };
  }

  /** delete-share.sh's takedown: the clip and thumbnail go, the meta becomes a "removed" tombstone. */
  async function takedown(id, reason, by) {
    const before = await gcs.readJson(shareBucket, `s/${id}.json`);
    if (!before) return null;
    await Promise.all([
      ...["mp4", "webm", "jpg"].map((ext) => gcs.remove(shareBucket, `s/${id}.${ext}`)),
      ...["mp4", "webm", "jpg", "json"].map((ext) => gcs.remove(stagingBucket, `u/${id}.${ext}`)),
    ]);
    const tombstone = {
      status: "removed",
      removedAt: new Date(clock()).toISOString().replace(/\.\d+Z$/, "+00:00"),
      reason,
      removedBy: by,
      live: before.live,
      t: before.t,
      created: before.created,
    };
    await gcs.writeJson(shareBucket, `s/${id}.json`, tombstone, "no-cache");
    shareList.clear();
    metas.delete(id);
    return { before, tombstone };
  }

  function send(res, status, body, headers = {}) {
    const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
    res.writeHead(status, {
      "Content-Type": isJson ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  }

  async function readJsonBody(req, max = 16_384) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > max) throw Object.assign(new Error("body too large"), { status: 413 });
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  }

  const isLocal = (req) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(String(req.headers.host || ""));
  const selfOrigin = (req) => `${isLocal(req) ? "http" : "https"}://${req.headers["x-forwarded-host"] || req.headers.host}`;

  /**
   * Requests that change something must be JSON (a cross-site form can't send that without a CORS
   * preflight we never answer) from our own origin; the cookie is SameSite=Strict on top of that.
   */
  function sameOriginJson(req) {
    const ct = String(req.headers["content-type"] || "");
    const origin = req.headers.origin;
    return ct.startsWith("application/json") && (!origin || origin === selfOrigin(req));
  }

  const PAGE_CSP = [
    "default-src 'self'",
    "script-src 'self' https://accounts.google.com/gsi/client",
    "frame-src https://accounts.google.com/gsi/",
    "connect-src 'self' https://accounts.google.com/gsi/",
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
    `img-src 'self' data: https://storage.googleapis.com https://*.googleusercontent.com`,
    "media-src https://storage.googleapis.com",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
  const PAGE_HEADERS = {
    "Content-Security-Policy": PAGE_CSP,
    // GIS needs the origin in the referrer; no-referrer breaks its button
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
  };
  const STATIC = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
    "/app.css": ["app.css", "text/css; charset=utf-8"],
  };

  return async function handle(req, res) {
    const url = new URL(req.url || "/", "http://x");
    const path = url.pathname;
    try {
      if (req.method === "GET" && STATIC[path]) {
        const [file, type] = STATIC[path];
        let body = await readFile(join(PUBLIC_DIR, file), "utf8");
        if (file === "index.html") body = body.replaceAll("%CLIENT_ID%", clientId || "").replaceAll("%DEV_LOGIN%", devLogin && isLocal(req) ? "1" : "");
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache", ...PAGE_HEADERS });
        return res.end(body);
      }
      if (req.method === "GET" && path === "/robots.txt") return send(res, 200, "User-agent: *\nDisallow: /\n");

      if (req.method === "POST" && (path === "/auth/google" || path === "/auth/dev")) {
        if (!sameOriginJson(req)) return send(res, 403, { error: "bad request origin" });
        let email;
        if (path === "/auth/dev") {
          // local runs only: never on Cloud Run (NODE_ENV=production there) and only on localhost
          if (!devLogin || !isLocal(req)) return send(res, 404, { error: "not found" });
          email = [...allowlist][0];
        } else {
          const { credential } = await readJsonBody(req);
          try {
            email = await verifyGoogleIdToken(credential, { clientId, allowlist, getKey, clock });
          } catch (e) {
            log("WARNING", `admin sign-in refused: ${e.message}`, { event: "admin-login", outcome: "refused", reason: e.message });
            return send(res, 403, { error: "This Google account isn't allowed here." });
          }
        }
        log("NOTICE", `admin sign-in: ${email}`, { event: "admin-login", outcome: "ok", email });
        return send(res, 200, { email }, { "Set-Cookie": sessionCookie(signSession(email, sessionSecret, { clock }), { secure: !isLocal(req) }) });
      }
      if (req.method === "POST" && path === "/auth/logout") {
        if (!sameOriginJson(req)) return send(res, 403, { error: "bad request origin" });
        return send(res, 200, {}, { "Set-Cookie": sessionCookie("", { secure: !isLocal(req), maxAge: 0 }) });
      }

      if (!path.startsWith("/api/")) return send(res, 404, "Not found");
      const email = readSession(parseCookies(req.headers.cookie)[SESSION_COOKIE], sessionSecret, allowlist, { clock });
      if (!email) return send(res, 401, { error: "sign in" });

      if (req.method === "GET" && path === "/api/me") return send(res, 200, { email, project, clientConfigured: Boolean(clientId) });
      if (req.method === "GET" && path === "/api/overview") {
        const days = Math.min(30, Math.max(1, Number(url.searchParams.get("days")) || 14));
        return send(res, 200, await overview(`d${days}`, days));
      }
      if (req.method === "GET" && path === "/api/events") {
        const hours = Math.min(24 * 30, Math.max(1, Number(url.searchParams.get("hours")) || 72));
        const sev = ["DEFAULT", "INFO", "WARNING", "ERROR"].includes(url.searchParams.get("severity")) ? url.searchParams.get("severity") : "WARNING";
        return send(res, 200, { events: await events(`${hours}:${sev}`, hours, sev) });
      }
      if (req.method === "GET" && path === "/api/shares") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 48));
        const before = url.searchParams.get("before") || "";
        return send(res, 200, await shares(limit, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(before) ? before : ""));
      }
      const td = /^\/api\/shares\/([A-Za-z0-9]{10})\/takedown$/.exec(path);
      if (req.method === "POST" && td) {
        if (!sameOriginJson(req)) return send(res, 403, { error: "bad request origin" });
        const { reason } = await readJsonBody(req);
        const why = String(reason || "").slice(0, 300);
        const done = await takedown(td[1], why, email);
        if (!done) return send(res, 404, { error: "no such share" });
        // the audit trail: who took what down and why, with where it pointed
        log("NOTICE", `share ${td[1]} taken down by ${email}`, {
          event: "admin-takedown", id: td[1], by: email, reason: why, live: done.before.live, t: done.before.t, title: done.before.title,
        });
        return send(res, 200, { id: td[1], ...done.tombstone });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      log("ERROR", `admin request failed: ${e.message}`, { event: "admin-error", path, error: e.message, stack: e.stack });
      if (!res.headersSent) send(res, e.status || 502, { error: e.status ? e.message : "upstream failed" });
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const project = process.env.PROJECT_ID || "future-name-201021";
  const getAccessToken = createMetadataAuth();
  const sessionSecret = process.env.SESSION_SECRET || "";
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  const allowlist = parseAllowlist(process.env.ALLOWED_EMAILS);
  if (!allowlist.size) throw new Error("ALLOWED_EMAILS is empty");
  const shareBucket = process.env.SHARE_BUCKET || "hasu-web-reader-share";
  const handler = createAdminHandler({
    project,
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    allowlist,
    sessionSecret,
    shareBucket,
    stagingBucket: process.env.SHARE_STAGING_BUCKET || `${shareBucket}-staging`,
    sharePageBase: (process.env.SHARE_PAGE_BASE || "https://hasu-asset-signer-278890546984.us-central1.run.app").replace(/\/+$/, ""),
    siteUrl: process.env.SITE_URL || "https://mting314.github.io/hasu-web-reader/",
    sharesPerDay: Number(process.env.SHARES_PER_DAY) || 300,
    gcs: createGcs({ getAccessToken }),
    logEntries: createLogging({ project, getAccessToken }),
    series: createMonitoring({ project, getAccessToken }),
    shareQuota: createShareQuota({ project, database: process.env.FIRESTORE_DATABASE || "hasu-share", getAccessToken }),
    getKey: createGoogleKeys(),
    devLogin: process.env.NODE_ENV !== "production" && process.env.ADMIN_DEV_LOGIN === "1",
  });
  const port = Number(process.env.PORT) || 8080;
  http.createServer(handler).listen(port, () => log("INFO", `[hasu-admin] listening on :${port}`));
}
