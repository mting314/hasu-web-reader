import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Shared choreo-viewer clips for chat embeds (Discord, etc.).
 *
 * Chat crawlers don't run JS: they read og:* tags from the HTML at the pasted URL, and a video embed
 * needs og:video pointing at a publicly fetchable file. GitHub Pages can't vary its tags per
 * ?live=&t=, and the asset bucket is private, so a share is:
 *
 *   POST /api/share            (from the viewer) -> an id and two signed PUT URLs in the private
 *                              staging bucket: the clip the viewer just recorded and a JPEG thumbnail
 *   PUT  <signed URLs>         (browser -> GCS directly)
 *   POST /api/share/<id>/done  checks both uploads, copies them into the public share bucket's s/ and
 *                              marks the share ready. A clip the viewer rendered offline is video only
 *                              (addAudio): the live's audio for [t, t + seconds) is muxed in with
 *                              ffmpeg first (stream copy, read straight from audio.m4a by range)
 *   GET  /live.html?live=<id>&t=<s>&clip=<id>
 *                              the link people paste (the viewer's own query plus clip; the first links
 *                              were /s/<id>, still served): og:video / og:image tags and an oEmbed
 *                              "open in the viewer" line for the crawler, and a
 *                              redirect to the viewer at that time for everyone else
 *
 * Buckets: the private staging bucket holds u/<id>.json|mp4|webm|jpg while pending (its lifecycle
 * deletes everything after a day, so uploads never finished or refused don't stay, and they're never
 * public). Only checked clips reach the public share bucket: s/<id>.json (meta, status "ready"),
 * s/<id>.mp4|webm, s/<id>.jpg.
 *
 * Abuse limits (a bot could otherwise fill the bucket or use up the day's shares), in the order a
 * create checks them:
 * 1. per caller, 10 an hour (in memory, per instance): the caller is the address Google's front end
 *    appended to X-Forwarded-For (clientKey), not anything the client wrote there, with IPv6 grouped
 *    by /64;
 * 2. a bot check (verifyHuman): an invisible reCAPTCHA Enterprise token, scored server-side;
 * 3. a daily cap shared by every instance (takeDailyShare): a sharded counter in Firestore.
 * With the signed size limit that bounds a day's uploads to sharesPerDay x (clipBytes + thumbBytes).
 * The Origin check is only a speed bump: headers are forgeable.
 */

export const SHARE_ID_RE = /^[A-Za-z0-9]{10}$/;
export const LIVE_ID_RE = /^(fes|wm)-\d{8}(-\d)?$/;
/** The viewer's `cast` parameter (wardrobe.ts: per member a costume code and/or @source, joined by dots). */
export const CAST_RE = /^[0-9A-Za-z!@.]{1,300}$/;
/** The viewer's `hide` parameter (wardrobe.ts: the hidden members' letters). */
export const HIDE_RE = /^[a-z]{1,26}$/;
/** The viewer's `view` parameter: a camera preset, the broadcast's cameras or the game's Arena / Stand view. */
export const CAMERA_VIEWS = new Set(["front", "back", "left", "right", "top", "onair", "arena", "stand"]);
export const SHARE_LIMITS = {
  clipBytes: 10_000_000, // 15 s at the viewer's preview bitrate is ~8 MB
  thumbBytes: 1_000_000,
  seconds: 15,
  titleChars: 150,
  sharesPerHour: 10, // per caller (clientKey), per instance
  reportsPerHour: 20, // failure reports, per caller, per instance
  sharesPerDay: Number(process.env.SHARES_PER_DAY) || 300, // all instances: <= ~3.3 GB of uploads a day
  uploadExpiresSec: 600,
};
const MIME_EXT = { "video/mp4": "mp4", "video/webm": "webm" };
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export function newShareId() {
  // 62^10 ids; the rejection keeps every character uniform (248 = 4 * 62)
  let id = "";
  while (id.length < 10) {
    for (const b of randomBytes(16)) {
      if (b < 248 && id.length < 10) id += BASE62[b % 62];
    }
  }
  return id;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** m:ss or h:mm:ss, like the viewer's share popover. */
export function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Check a POST /api/share body. Returns { ok: true, share } or { ok: false, reason }. */
export function validateShareRequest(body, limits = SHARE_LIMITS) {
  if (!body || typeof body !== "object") return { ok: false, reason: "bad body" };
  const { live, t, seconds, mime, bytes, width, height } = body;
  if (typeof live !== "string" || !LIVE_ID_RE.test(live)) return { ok: false, reason: "bad live id" };
  if (!Number.isFinite(t) || t < 0 || t > 6 * 3600) return { ok: false, reason: "bad time" };
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > limits.seconds) return { ok: false, reason: "bad length" };
  if (!MIME_EXT[mime]) return { ok: false, reason: "unsupported type" };
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > limits.clipBytes) return { ok: false, reason: "clip too large" };
  for (const v of [width, height]) {
    if (!Number.isInteger(v) || v < 16 || v > 8192) return { ok: false, reason: "bad size" };
  }
  // printable text only: it ends up in the embed's title
  const title = String(body.title ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, limits.titleChars);
  const view = body.view && typeof body.view === "object" && JSON.stringify(body.view).length <= 2000 ? body.view : null;
  const addAudio = body.addAudio === true;
  if (body.cast !== undefined && body.cast !== null && (typeof body.cast !== "string" || !CAST_RE.test(body.cast))) {
    return { ok: false, reason: "bad cast" };
  }
  const cast = typeof body.cast === "string" ? body.cast : undefined;
  if (body.hide !== undefined && body.hide !== null && (typeof body.hide !== "string" || !HIDE_RE.test(body.hide))) {
    return { ok: false, reason: "bad hide" };
  }
  const hide = typeof body.hide === "string" ? body.hide : undefined;
  if (body.stage !== undefined && body.stage !== null && typeof body.stage !== "boolean") return { ok: false, reason: "bad stage" };
  const stage = typeof body.stage === "boolean" ? body.stage : undefined;
  // a view this signer doesn't know (a newer viewer) is dropped, not refused: the link just opens without it
  const cameraView = CAMERA_VIEWS.has(body.cameraView) ? body.cameraView : undefined;
  if (addAudio && mime !== "video/mp4") return { ok: false, reason: "audio is only added to MP4 clips" };
  return {
    ok: true,
    share: {
      live, t: Math.round(t * 1000) / 1000, seconds: Math.round(seconds * 10) / 10, mime, width, height, title, view, addAudio,
      cast, hide, stage, cameraView,
    },
  };
}

/** The first bytes of a clip: an MP4's ftyp box or WebM's EBML header. */
export function looksLikeVideo(head, mime) {
  if (mime === "video/mp4") return head.length >= 8 && head.toString("latin1", 4, 8) === "ftyp";
  if (mime === "video/webm") return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  return false;
}

export function looksLikeJpeg(head) {
  return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
}

/** Minimal GCS JSON API client (metadata, ranged reads, JSON writes) on the service account's token. */
export function createGcs({ getAccessToken, fetchImpl = globalThis.fetch }) {
  const api = "https://storage.googleapis.com";
  const auth = async (extra = {}) => ({ Authorization: `Bearer ${await getAccessToken()}`, ...extra });
  const obj = (bucket, key) => `${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}`;
  return {
    /** { size, contentType } or null when the object doesn't exist. */
    async head(bucket, key) {
      const res = await fetchImpl(`${api}/storage/v1/b/${obj(bucket, key)}`, { headers: await auth() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`GCS metadata ${key}: HTTP ${res.status}`);
      const m = await res.json();
      return { size: Number(m.size), contentType: m.contentType || "" };
    },
    async readRange(bucket, key, start, end) {
      const res = await fetchImpl(`${api}/download/storage/v1/b/${obj(bucket, key)}?alt=media`, {
        headers: await auth({ Range: `bytes=${start}-${end}` }),
      });
      if (!res.ok) throw new Error(`GCS read ${key}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    /** Server-side copy (no download): the rewrite API, looping on large objects. */
    async copy(bucket, from, toBucket, to) {
      let token = "";
      for (let i = 0; i < 20; i++) {
        const q = token ? `?rewriteToken=${encodeURIComponent(token)}` : "";
        const res = await fetchImpl(`${api}/storage/v1/b/${obj(bucket, from)}/rewriteTo/b/${obj(toBucket, to)}${q}`, {
          method: "POST",
          headers: await auth({ "Content-Type": "application/json" }),
          body: "{}",
        });
        if (!res.ok) throw new Error(`GCS copy ${from}: HTTP ${res.status}`);
        const r = await res.json();
        if (r.done) return;
        token = r.rewriteToken;
      }
      throw new Error(`GCS copy ${from}: not done`);
    },
    async remove(bucket, key) {
      const res = await fetchImpl(`${api}/storage/v1/b/${obj(bucket, key)}`, { method: "DELETE", headers: await auth() });
      if (!res.ok && res.status !== 404) throw new Error(`GCS delete ${key}: HTTP ${res.status}`);
    },
    async download(bucket, key) {
      const res = await fetchImpl(`${api}/download/storage/v1/b/${obj(bucket, key)}?alt=media`, { headers: await auth() });
      if (!res.ok) throw new Error(`GCS read ${key}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async upload(bucket, key, data, contentType, cacheControl = "public, max-age=3600") {
      const boundary = `share${randomBytes(8).toString("hex")}`;
      const meta = JSON.stringify({ name: key, contentType, cacheControl });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      const res = await fetchImpl(`${api}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart`, {
        method: "POST",
        headers: await auth({ "Content-Type": `multipart/related; boundary=${boundary}` }),
        body,
      });
      if (!res.ok) throw new Error(`GCS write ${key}: HTTP ${res.status}`);
    },
    /** The parsed object, or null when it doesn't exist. */
    async readJson(bucket, key) {
      const res = await fetchImpl(`${api}/download/storage/v1/b/${obj(bucket, key)}?alt=media`, { headers: await auth() });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`GCS read ${key}: HTTP ${res.status}`);
      return res.json();
    },
    async writeJson(bucket, key, value, cacheControl = "no-cache") {
      // multipart: the object's Cache-Control goes in with the data
      const boundary = `share${randomBytes(8).toString("hex")}`;
      const meta = JSON.stringify({ name: key, contentType: "application/json", cacheControl });
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}\r\n--${boundary}--`;
      const res = await fetchImpl(`${api}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart`, {
        method: "POST",
        headers: await auth({ "Content-Type": `multipart/related; boundary=${boundary}` }),
        body,
      });
      if (!res.ok) throw new Error(`GCS write ${key}: HTTP ${res.status}`);
    },
  };
}

/**
 * `live.html?live=<live>&t=<s>&clip=<id>` on `base`: the viewer's own query plus the clip. With the site
 * as base it's where people land; with the signer as base it's the link that gets pasted.
 */
export function clipUrl(base, meta, id) {
  const url = new URL("live.html", base.endsWith("/") ? base : `${base}/`);
  if (meta) {
    url.searchParams.set("live", meta.live);
    url.searchParams.set("t", String(Math.floor(meta.t)));
    // the cast the clip was filmed with, so the viewer opens the same members (wardrobe.ts)
    if (meta.cast && CAST_RE.test(meta.cast)) url.searchParams.set("cast", meta.cast);
    // and the members it left out
    if (meta.hide && HIDE_RE.test(meta.hide)) url.searchParams.set("hide", meta.hide);
    // and how it was filmed: the 3D venue and the camera view
    if (typeof meta.stage === "boolean") url.searchParams.set("stage", meta.stage ? "1" : "0");
    if (CAMERA_VIEWS.has(meta.cameraView)) url.searchParams.set("view", meta.cameraView);
    url.searchParams.set("clip", id);
  }
  // readable like the viewer's own links (wardrobe.writeCast)
  return url.toString().replace(/%40/g, "@").replace(/%21/g, "!");
}

const SITE_NAME = "Link! Like! Love Live! Fes×LIVE 3D Choreo Viewer";

/**
 * oEmbed for a share. Discord shows author_name as a link (author_url) above the title: the embed's
 * "open in the viewer" button, since embeds can't carry real buttons.
 */
export function shareOembed({ meta, id, siteUrl }) {
  const viewer = clipUrl(siteUrl, meta, id);
  return {
    version: "1.0",
    type: "link",
    title: meta ? meta.title || `${meta.live} · ${fmtClock(meta.t)}` : SITE_NAME,
    author_name: meta ? `▶ Open in the 3D viewer at ${fmtClock(meta.t)}` : "▶ Open the 3D viewer",
    author_url: viewer,
    provider_name: SITE_NAME,
    provider_url: clipUrl(siteUrl, null, id),
  };
}

/**
 * The page behind a share link: og/twitter tags for the crawler (an inline video where the share is
 * ready, and an oEmbed link for the "open in the viewer" line), and a redirect to the viewer at the
 * same live/t/clip for people. selfUrl: the pasted link; selfBase: the signer's origin.
 */
export function renderSharePage({ meta, id, shareBucket, siteUrl, selfUrl, selfBase, removed = false }) {
  const target = clipUrl(siteUrl, meta, id);
  const tags = [];
  const prop = (p, v) => tags.push(`<meta property="${p}" content="${escapeHtml(v)}">`);
  const name = (n, v) => tags.push(`<meta name="${n}" content="${escapeHtml(v)}">`);
  const title = meta ? meta.title || `${meta.live} · ${fmtClock(meta.t)}` : removed ? "This clip was removed" : "Fes×LIVE 3D Choreo Viewer";
  prop("og:site_name", SITE_NAME);
  prop("og:title", title);
  prop("og:url", selfUrl);
  name("theme-color", "#f59e0b");
  if (meta) {
    const ext = MIME_EXT[meta.mime] ?? "mp4";
    const files = `https://storage.googleapis.com/${encodeURIComponent(shareBucket)}/s/${id}`;
    const clip = `${files}.${ext}`;
    tags.push(
      `<link rel="alternate" type="application/json+oembed" href="${escapeHtml(`${selfBase}/oembed?clip=${id}`)}" title="${escapeHtml(title)}">`
    );
    prop(
      "og:description",
      `A ${Math.round(meta.seconds)} s clip from the 3D choreo viewer. Open it to watch from ${fmtClock(meta.t)} from any angle, or follow one member.`
    );
    prop("og:type", "video.other");
    prop("og:image", `${files}.jpg`);
    prop("og:image:width", meta.width);
    prop("og:image:height", meta.height);
    prop("og:video", clip);
    prop("og:video:secure_url", clip);
    prop("og:video:type", meta.mime);
    prop("og:video:width", meta.width);
    prop("og:video:height", meta.height);
    name("twitter:card", "player");
    name("twitter:title", title);
    name("twitter:image", `${files}.jpg`);
    name("twitter:player", clip);
    name("twitter:player:width", meta.width);
    name("twitter:player:height", meta.height);
    name("twitter:player:stream", clip);
    name("twitter:player:stream:content_type", meta.mime);
  } else {
    prop("og:type", "website");
    prop("og:description", "Link! Like! Love Live! Fes×LIVE and With×MEETS in 3D.");
  }
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
${tags.join("\n")}
<meta http-equiv="refresh" content="0;url=${escapeHtml(target)}">
</head>
<body>
<p><a href="${escapeHtml(target)}">Open in the viewer</a></p>
<script>location.replace(${JSON.stringify(target).replace(/</g, "\\u003c")});</script>
</body>
</html>
`;
}

/**
 * Mux [t, t + seconds) of the live's audio (audioUrl: a signed GET for live/<id>/audio.m4a, read by
 * range, never downloaded whole) onto a video-only MP4. Stream copy both ways, moov at the front.
 */
export async function ffmpegMuxAudio(video, audioUrl, t, seconds, { ffmpeg = process.env.FFMPEG || "ffmpeg", timeoutMs = 30_000 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "share-"));
  try {
    const input = join(dir, "video.mp4");
    const output = join(dir, "out.mp4");
    await writeFile(input, video);
    const args = [
      "-hide_banner", "-loglevel", "error", "-y",
      // The upload is someone else's file: read it only as MP4, and only from local disk, so a crafted
      // file (a playlist or concat list dressed up as .mp4) can't make ffmpeg fetch URLs, such as the
      // metadata server's. Only our own audio input may use the network.
      "-protocol_whitelist", "file", "-f", "mp4", "-i", input,
      "-protocol_whitelist", "file,https,tls,tcp",
      "-ss", String(t), "-t", String(seconds), "-i", audioUrl,
      "-map", "0:v:0", "-map", "1:a:0?", // a live without audio just keeps the video
      "-c:v", "copy", "-c:a", "copy", "-shortest", "-movflags", "+faststart",
      output,
    ];
    await new Promise((resolve, reject) =>
      execFile(ffmpeg, args, { timeout: timeoutMs }, (err, _out, stderr) =>
        err ? reject(new Error(`ffmpeg: ${String(stderr || err.message).slice(0, 300)}`)) : resolve()
      )
    );
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readBody(req, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The rate-limit key for an address: IPv4 as is, IPv6 by its /64 (one connection is usually given a
 * whole /64, so per-address limits on IPv6 are trivially rotated around).
 */
export function ipKey(ip) {
  const v4 = String(ip).replace(/^::ffff:/i, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return v4;
  if (!v4.includes(":")) return v4 || "unknown";
  const [head, tail] = v4.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(":")}::/64`;
}

/**
 * Who's calling, for rate limits. Cloud Run's front end appends the address it saw to
 * X-Forwarded-For, after anything the client sent in that header, so only the right-most entry can
 * be trusted: reading the first let anyone pick their own key (verified 2026-12-09: 11 creates with
 * different made-up first entries all passed a limit of 10).
 */
export function clientKey(req) {
  const entries = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  return ipKey(entries.at(-1) || req.socket?.remoteAddress || "unknown");
}

/**
 * The daily cap as a Firestore counter shared by every instance. One GCS object (the first version)
 * can't take bursts: GCS allows about one write a second to an object, and a quick loop of creates
 * got HTTP 429s on it. So the day is split over `shards` documents (shareQuota/<day>-<n>): a create
 * reads them all (one batchGet), stops at the cap, and otherwise increments a random one atomically
 * (a field transform, no read-modify-write). Concurrent creates can pass the check together, so the
 * cap can be overshot by about as many requests as arrive at once; that's fine for a budget. Each
 * document carries expireAt, which a TTL policy uses to delete old days.
 * Returns take(cap) -> Promise<boolean>.
 */
export function createFirestoreCounter({ project, database, getAccessToken, fetchImpl = globalThis.fetch, shards = 8, clock = () => Date.now() }) {
  const root = `projects/${project}/databases/${database}/documents`;
  const api = `https://firestore.googleapis.com/v1/${root}`;
  return async function take(cap) {
    const day = new Date(clock()).toISOString().slice(0, 10);
    const names = Array.from({ length: shards }, (_, i) => `${root}/shareQuota/${day}-${i}`);
    const headers = { Authorization: `Bearer ${await getAccessToken()}`, "Content-Type": "application/json" };
    const read = await fetchImpl(`${api}:batchGet`, { method: "POST", headers, body: JSON.stringify({ documents: names }) });
    if (!read.ok) throw new Error(`Firestore read: HTTP ${read.status}`);
    const used = (await read.json()).reduce((n, r) => n + Number(r.found?.fields?.count?.integerValue ?? 0), 0);
    if (used >= cap) return false;
    const expireAt = new Date(Date.parse(day) + 2 * 86_400_000).toISOString();
    const write = await fetchImpl(`${api}:commit`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        writes: [
          {
            update: { name: names[Math.floor(Math.random() * shards)], fields: { expireAt: { timestampValue: expireAt } } },
            updateMask: { fieldPaths: ["expireAt"] },
            updateTransforms: [{ fieldPath: "count", increment: { integerValue: "1" } }],
          },
        ],
      }),
    });
    if (!write.ok) throw new Error(`Firestore write: HTTP ${write.status}`);
    return true;
  };
}

/**
 * The bot check: the viewer sends an invisible reCAPTCHA Enterprise token (action "share") with each
 * create, and this asks reCAPTCHA how likely it is to be a person. A token must be valid, for the
 * "share" action, from one of our pages' hosts, and score at least minScore (0 = bot, 1 = person).
 * Returns verify(token) -> Promise<{ ok, score?, reason? }>; throws if reCAPTCHA can't be reached
 * (the create then fails closed).
 */
export function createRecaptchaVerifier({ project, siteKey, minScore = 0.5, hostnames, getAccessToken, fetchImpl = globalThis.fetch }) {
  return async function verify(token) {
    if (typeof token !== "string" || !token || token.length > 8192) return { ok: false, reason: "no bot-check token" };
    const res = await fetchImpl(`https://recaptchaenterprise.googleapis.com/v1/projects/${project}/assessments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await getAccessToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ event: { token, siteKey, expectedAction: "share" } }),
    });
    if (!res.ok) throw new Error(`reCAPTCHA: HTTP ${res.status}`);
    const a = await res.json();
    const tp = a.tokenProperties ?? {};
    if (!tp.valid) return { ok: false, reason: `invalid token (${tp.invalidReason ?? "unknown"})` };
    if (tp.action !== "share") return { ok: false, reason: `wrong action (${tp.action})` };
    if (hostnames && !hostnames.includes(tp.hostname)) return { ok: false, reason: `wrong site (${tp.hostname})` };
    const score = Number(a.riskAnalysis?.score ?? 0);
    return score >= minScore ? { ok: true, score } : { ok: false, score, reason: "looks automated" };
  };
}

/**
 * One structured log line (Cloud Logging reads `severity` and `message` from JSON on stdout; the rest
 * lands in jsonPayload). With the request's trace header and a project, it's grouped under that
 * request's entry in the logs explorer.
 */
export function logJson(severity, message, fields = {}) {
  const line = JSON.stringify({ severity, message, ...fields });
  if (severity === "ERROR" || severity === "WARNING") console.error(line);
  else console.log(line);
}

/** What a browser may say about a failed preview (/api/share/report): short strings and a number or two. */
export function validateFailureReport(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const str = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]+/g, " ").slice(0, max) : undefined);
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined);
  const message = str(body.message, 500);
  if (!message) return null;
  return {
    which: body.which === "replay" ? "replay" : "preview",
    stage: str(body.stage, 60),
    message,
    live: typeof body.live === "string" && LIVE_ID_RE.test(body.live) ? body.live : undefined,
    t: num(body.t),
    seconds: num(body.seconds),
    id: typeof body.id === "string" && SHARE_ID_RE.test(body.id) ? body.id : undefined,
  };
}

const API_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "3600",
};

/**
 * Routes /api/share…, the share pages (/live.html?…&clip=<id>, and /s/<id> from the first links) and
 * /oembed. Returns false for any other path (the asset redirects handle it).
 * gcs: createGcs(); signUrl: the signer's signUrl (extraHeaders support); checkOrigin(headers) -> bool;
 * takeDailyShare(cap) -> Promise<boolean> (createFirestoreCounter); verifyHuman(token) ->
 * Promise<{ ok }> (createRecaptchaVerifier), or null to skip the bot check (local runs, tests).
 * log(severity, message, fields): logJson by default. Every create and done is logged with its outcome
 * (event share-create / share-done; refusals as WARNING with the reason, failures as ERROR), and
 * browsers report previews that failed on their side to /api/share/report (event share-client-failure).
 * project: the GCP project, to tie log lines to their request's trace.
 */
export function createShareHandler({
  assetBucket,
  shareBucket,
  stagingBucket,
  siteUrl,
  signUrl,
  gcs,
  checkOrigin,
  limits = SHARE_LIMITS,
  clock = () => Date.now(),
  newId = newShareId,
  muxAudio = ffmpegMuxAudio,
  takeDailyShare,
  verifyHuman = null,
  log = logJson,
  project = "",
}) {
  const liveExists = new Map(); // live id -> { ok, until }
  // share id -> { meta, until }: ready or removed shares, re-read every META_TTL_MS so a takedown
  // (delete-share.sh writes status "removed") reaches every instance within minutes
  const knownShares = new Map();
  const META_TTL_MS = 10 * 60_000;
  const remember = (id, meta) => {
    if (knownShares.size > 5000) knownShares.clear();
    knownShares.set(id, { meta, until: clock() + META_TTL_MS });
  };
  const hits = new Map(); // ip -> { count, resetAt }
  const reportHits = new Map(); // the same for failure reports

  /** Log for a request: tied to its trace (Cloud Run's x-cloud-trace-context) when the project is known. */
  const logFor = (req) => (severity, message, fields) => {
    const trace = String(req.headers["x-cloud-trace-context"] || "").split("/")[0];
    log(severity, message, project && trace ? { ...fields, "logging.googleapis.com/trace": `projects/${project}/traces/${trace}` } : fields);
  };

  async function hasLive(live) {
    const hit = liveExists.get(live);
    if (hit && clock() < hit.until) return hit.ok;
    const ok = Boolean(await gcs.head(assetBucket, `live/${live}/index.json`));
    liveExists.set(live, { ok, until: clock() + (ok ? 3600_000 : 300_000) });
    return ok;
  }

  function overLimit(ip, cap = limits.sharesPerHour, counts = hits) {
    const now = clock();
    let h = counts.get(ip);
    if (!h || now >= h.resetAt) {
      if (counts.size > 10_000) counts.clear();
      h = { count: 0, resetAt: now + 3600_000 };
      counts.set(ip, h);
    }
    h.count++;
    return h.count > cap;
  }

  function json(res, status, value) {
    res.writeHead(status, { ...API_CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
  }

  function selfBase(req) {
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost");
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    return `${local ? "http" : "https"}://${host}`;
  }

  async function create(req, res) {
    const started = clock();
    const say = logFor(req);
    let share = {};
    let score;
    // a refusal: the caller gets `error`, the log gets why (`reason`, if it says more)
    const refuse = (status, error, reason = error) => {
      say("WARNING", `share-create refused: ${reason}`, {
        event: "share-create", outcome: "refused", status, reason, live: share.live, t: share.t, score,
      });
      return json(res, status, { error });
    };
    let body;
    try {
      body = JSON.parse(await readBody(req, 8192));
    } catch (e) {
      return refuse(e.status || 400, e.status ? "body too large" : "bad JSON");
    }
    const v = validateShareRequest(body, limits);
    if (!v.ok) return refuse(400, v.reason);
    share = v.share;
    // cheapest first: the per-caller limit also stops a bot from spending our reCAPTCHA assessments
    const caller = clientKey(req);
    if (overLimit(caller)) return refuse(429, "too many shares, try again later", "per-caller hourly limit");
    if (verifyHuman) {
      const human = await verifyHuman(body.captcha);
      score = human.score;
      if (!human.ok) return refuse(403, "couldn't confirm this came from a person, please try again", `bot check: ${human.reason}`);
    }
    if (!(await hasLive(v.share.live))) return refuse(404, "unknown live");
    if (!(await takeDailyShare(limits.sharesPerDay))) return refuse(429, "today's shares are used up, try again tomorrow", "daily cap");

    const id = newId();
    const ext = MIME_EXT[v.share.mime];
    const upload = async (key, contentType, max) => {
      const headers = { "Content-Type": contentType, "x-goog-content-length-range": `0,${max}` };
      const url = await signUrl({
        bucket: stagingBucket,
        objectKey: key,
        method: "PUT",
        expiresSec: limits.uploadExpiresSec,
        extraHeaders: Object.entries(headers),
      });
      return { url, headers };
    };
    const [clip, thumb] = await Promise.all([
      upload(`u/${id}.${ext}`, v.share.mime, limits.clipBytes),
      upload(`u/${id}.jpg`, "image/jpeg", limits.thumbBytes),
    ]);
    await gcs.writeJson(stagingBucket, `u/${id}.json`, { status: "pending", ...v.share, created: new Date(clock()).toISOString() });
    say("INFO", `share-create ${id}`, {
      event: "share-create", outcome: "ok", status: 200, id, live: share.live, t: share.t, seconds: share.seconds,
      mime: share.mime, bytes: Number(body.bytes) || undefined, addAudio: Boolean(share.addAudio), score, ms: clock() - started,
    });
    json(res, 200, { id, url: clipUrl(selfBase(req), v.share, id), clip, thumb });
  }

  async function done(req, res, id) {
    const started = clock();
    const say = logFor(req);
    let meta = null;
    const refuse = (status, error, extra = {}) => {
      say("WARNING", `share-done refused: ${error}`, {
        event: "share-done", outcome: "refused", status, reason: error, id, live: meta?.live, t: meta?.t, ...extra,
      });
      return json(res, status, { error });
    };
    const finished = await knownShare(id);
    if (finished?.status === "removed") return refuse(410, "this clip was removed");
    if (finished) return json(res, 200, { id, url: clipUrl(selfBase(req), finished, id) });
    meta = await gcs.readJson(stagingBucket, `u/${id}.json`);
    if (!meta) return refuse(404, "unknown share");
    const ext = MIME_EXT[meta.mime];
    const staged = [`u/${id}.${ext}`, `u/${id}.jpg`];
    const [clip, thumb] = await Promise.all(staged.map((k) => gcs.head(stagingBucket, k)));
    if (!clip || !thumb) return refuse(409, "upload missing", { clipUploaded: Boolean(clip), thumbUploaded: Boolean(thumb) });
    const discard = () => Promise.all([...staged, `u/${id}.json`].map((k) => gcs.remove(stagingBucket, k).catch(() => {})));
    if (clip.size > limits.clipBytes || thumb.size > limits.thumbBytes) {
      await discard();
      return refuse(400, "upload too large", { bytes: clip.size, thumbBytes: thumb.size });
    }
    const [clipHead, thumbHead] = await Promise.all([
      gcs.readRange(stagingBucket, staged[0], 0, 15),
      gcs.readRange(stagingBucket, staged[1], 0, 3),
    ]);
    if (!looksLikeVideo(clipHead, meta.mime) || !looksLikeJpeg(thumbHead)) {
      await discard();
      return refuse(400, "not a video", { mime: meta.mime, head: Buffer.from(clipHead).subarray(0, 16).toString("hex") });
    }
    let bytes = clip.size;
    let muxMs;
    const publishClip = async () => {
      if (!meta.addAudio) return gcs.copy(stagingBucket, staged[0], shareBucket, `s/${id}.${ext}`);
      const audioUrl = await signUrl({ bucket: assetBucket, objectKey: `live/${meta.live}/audio.m4a`, method: "GET", expiresSec: 600 });
      const video = await gcs.download(stagingBucket, staged[0]);
      const muxStart = clock();
      let muxed;
      try {
        muxed = await muxAudio(video, audioUrl, meta.t, meta.seconds);
      } catch (err) {
        // the staged upload stays for a day, so a failed mux can be retried by hand from u/<id>.*
        say("ERROR", `share-mux failed: ${err?.message || err}`, {
          event: "share-mux", outcome: "failed", id, live: meta.live, t: meta.t, seconds: meta.seconds,
          bytes: video.length, ms: clock() - muxStart, error: String(err?.message || err),
        });
        throw Object.assign(new Error("audio mux failed"), { logged: true });
      }
      muxMs = clock() - muxStart;
      bytes = muxed.length;
      await gcs.upload(shareBucket, `s/${id}.${ext}`, muxed, meta.mime);
    };
    await Promise.all([publishClip(), gcs.copy(stagingBucket, staged[1], shareBucket, `s/${id}.jpg`)]);
    const ready = { ...meta, status: "ready", bytes };
    await gcs.writeJson(shareBucket, `s/${id}.json`, ready, "public, max-age=300");
    remember(id, ready);
    await discard(); // the copies are public now; staging would go after a day anyway
    say("INFO", `share-done ${id}`, {
      event: "share-done", outcome: "ok", status: 200, id, live: meta.live, t: meta.t, seconds: meta.seconds,
      mime: meta.mime, bytes, uploadedBytes: clip.size, addAudio: Boolean(meta.addAudio), muxMs, ms: clock() - started,
    });
    json(res, 200, { id, url: clipUrl(selfBase(req), ready, id) });
  }

  /** A preview that failed in the browser (rendering, encoding, the upload, the bot check): logged, nothing kept. */
  async function report(req, res) {
    if (overLimit(clientKey(req), limits.reportsPerHour, reportHits)) return json(res, 429, { error: "too many reports" });
    let r;
    try {
      r = validateFailureReport(JSON.parse(await readBody(req, 4096)));
    } catch {
      r = null;
    }
    if (!r) return json(res, 400, { error: "bad report" });
    const { message, ...rest } = r;
    logFor(req)("WARNING", `share-client-failure (${r.which}${r.stage ? `, ${r.stage}` : ""}): ${message}`, {
      event: "share-client-failure", ...rest, error: message, userAgent: String(req.headers["user-agent"] || "").slice(0, 200),
    });
    res.writeHead(204, API_CORS);
    res.end();
  }

  /** A share's meta if it's ready or removed, else null (unknown, malformed or still uploading). */
  async function knownShare(id) {
    const hit = knownShares.get(id);
    if (hit && clock() < hit.until) return hit.meta;
    if (!SHARE_ID_RE.test(id)) return null;
    const m = await gcs.readJson(shareBucket, `s/${id}.json`).catch(() => null);
    if (m?.status !== "ready" && m?.status !== "removed") return null;
    remember(id, m);
    return m;
  }

  /** A ready share's meta, or null (unknown, still uploading, or taken down). */
  async function readyShare(id) {
    const m = await knownShare(id);
    return m?.status === "ready" ? m : null;
  }

  async function page(req, res, id) {
    const known = await knownShare(id);
    const meta = known?.status === "ready" ? known : null;
    const base = selfBase(req);
    // og:url is always the canonical live.html?…&clip= form, also for the old /s/<id> links
    const html = renderSharePage({
      meta, id, shareBucket, siteUrl, selfUrl: clipUrl(base, meta, id), selfBase: base, removed: known?.status === "removed",
    });
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      // short, so a takedown isn't held in caches: an unknown id might be one still uploading
      "Cache-Control": known ? "public, max-age=600" : "no-store",
    });
    res.end(req.method === "HEAD" ? "" : html);
  }

  return async function handleShare(req, res, pathname) {
    const query = new URLSearchParams((req.url || "").split("?")[1] || "");
    const pageMatch = /^\/s\/([^/]+)$/.exec(pathname);
    if (pageMatch || pathname === "/live.html" || pathname === "/oembed") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { Allow: "GET, HEAD" });
        res.end();
        return true;
      }
      if (pathname === "/oembed") {
        const id = query.get("clip") || "";
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=600",
        });
        res.end(JSON.stringify(shareOembed({ meta: await readyShare(id), id, siteUrl })));
        return true;
      }
      if (pathname === "/live.html" && !query.has("clip")) {
        // the viewer's own links on this host just go to the site, query and all
        const to = new URL("live.html", siteUrl);
        to.search = query.toString();
        res.writeHead(302, { Location: to.toString(), "Cache-Control": "public, max-age=3600" });
        res.end();
        return true;
      }
      await page(req, res, pageMatch ? pageMatch[1] : query.get("clip") || "");
      return true;
    }
    if (pathname !== "/api/share" && !pathname.startsWith("/api/share/")) return false;
    if (!checkOrigin(req.headers)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: origin not allowed");
      return true;
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, API_CORS);
      res.end();
      return true;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { ...API_CORS, Allow: "POST, OPTIONS" });
      res.end();
      return true;
    }
    try {
      if (pathname === "/api/share") await create(req, res);
      else if (pathname === "/api/share/report") await report(req, res);
      else {
        const m = /^\/api\/share\/([A-Za-z0-9]{10})\/done$/.exec(pathname);
        if (!m) json(res, 404, { error: "not found" });
        else await done(req, res, m[1]);
      }
    } catch (err) {
      // GCS, Firestore, reCAPTCHA or signing failed (the mux logs its own failure with more detail)
      const event = pathname === "/api/share" ? "share-create" : pathname === "/api/share/report" ? "share-report" : "share-done";
      if (!err?.logged) {
        logFor(req)("ERROR", `${event} failed: ${err?.message || err}`, {
          event, outcome: "failed", status: 502, path: pathname, error: String(err?.message || err), stack: err?.stack,
        });
      }
      json(res, 502, { error: "share unavailable" });
    }
    return true;
  };
}
