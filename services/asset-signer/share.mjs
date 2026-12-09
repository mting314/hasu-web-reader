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
 * public) and _quota/<yyyy-mm-dd>.json, the day's count. Only checked clips reach the public share
 * bucket: s/<id>.json (meta, status "ready"), s/<id>.mp4|webm, s/<id>.jpg.
 *
 * Abuse limits (a bot could otherwise fill the bucket): every create counts against a daily cap shared
 * by all instances (a GCS counter updated with generation preconditions), and against a per-IP hourly
 * limit (in memory, per instance). Together with the signed size limit that bounds a day's uploads
 * to sharesPerDay x (clipBytes + thumbBytes). The Origin check is only a speed bump: headers are forgeable.
 */

export const SHARE_ID_RE = /^[A-Za-z0-9]{10}$/;
export const LIVE_ID_RE = /^(fes|wm)-\d{8}(-\d)?$/;
export const SHARE_LIMITS = {
  clipBytes: 10_000_000, // 15 s at the viewer's preview bitrate is ~8 MB
  thumbBytes: 1_000_000,
  seconds: 15,
  titleChars: 150,
  sharesPerHour: 10, // per IP, per instance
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
  if (addAudio && mime !== "video/mp4") return { ok: false, reason: "audio is only added to MP4 clips" };
  return {
    ok: true,
    share: { live, t: Math.round(t * 1000) / 1000, seconds: Math.round(seconds * 10) / 10, mime, width, height, title, view, addAudio },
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
    /** { value, generation } (generation "0" when missing), for a precondition on the next write. */
    async readJsonGen(bucket, key) {
      const res = await fetchImpl(`${api}/download/storage/v1/b/${obj(bucket, key)}?alt=media`, { headers: await auth() });
      if (res.status === 404) return { value: null, generation: "0" };
      if (!res.ok) throw new Error(`GCS read ${key}: HTTP ${res.status}`);
      return { value: await res.json(), generation: res.headers.get("x-goog-generation") || "0" };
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
    async upload(bucket, key, data, contentType, cacheControl = "public, max-age=86400") {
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
    /**
     * ifGenerationMatch ("0" = only if absent): false when another writer got there first (412), so a
     * counter can retry instead of losing an increment.
     */
    async writeJson(bucket, key, value, cacheControl = "no-cache", ifGenerationMatch = null) {
      // multipart: the object's Cache-Control goes in with the data
      const boundary = `share${randomBytes(8).toString("hex")}`;
      const meta = JSON.stringify({ name: key, contentType: "application/json", cacheControl });
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}\r\n--${boundary}--`;
      const pre = ifGenerationMatch === null ? "" : `&ifGenerationMatch=${ifGenerationMatch}`;
      const res = await fetchImpl(`${api}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart${pre}`, {
        method: "POST",
        headers: await auth({ "Content-Type": `multipart/related; boundary=${boundary}` }),
        body,
      });
      if (res.status === 412) return false;
      if (!res.ok) throw new Error(`GCS write ${key}: HTTP ${res.status}`);
      return true;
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
    url.searchParams.set("clip", id);
  }
  return url.toString();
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
export function renderSharePage({ meta, id, shareBucket, siteUrl, selfUrl, selfBase }) {
  const target = clipUrl(siteUrl, meta, id);
  const tags = [];
  const prop = (p, v) => tags.push(`<meta property="${p}" content="${escapeHtml(v)}">`);
  const name = (n, v) => tags.push(`<meta name="${n}" content="${escapeHtml(v)}">`);
  const title = meta ? meta.title || `${meta.live} · ${fmtClock(meta.t)}` : "Fes×LIVE 3D Choreo Viewer";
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
      "-i", input,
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

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket?.remoteAddress || "unknown";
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
 * gcs: createGcs(); signUrl: the signer's signUrl (extraHeaders support); checkOrigin(headers) -> bool.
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
}) {
  const liveExists = new Map(); // live id -> { ok, until }
  const readyMeta = new Map(); // share id -> meta (ready shares never change)
  const hits = new Map(); // ip -> { count, resetAt }

  async function hasLive(live) {
    const hit = liveExists.get(live);
    if (hit && clock() < hit.until) return hit.ok;
    const ok = Boolean(await gcs.head(assetBucket, `live/${live}/index.json`));
    liveExists.set(live, { ok, until: clock() + (ok ? 3600_000 : 300_000) });
    return ok;
  }

  function overLimit(ip) {
    const now = clock();
    let h = hits.get(ip);
    if (!h || now >= h.resetAt) {
      if (hits.size > 10_000) hits.clear();
      h = { count: 0, resetAt: now + 3600_000 };
      hits.set(ip, h);
    }
    h.count++;
    return h.count > limits.sharesPerHour;
  }

  /**
   * Take one of today's shares (UTC) from the cap shared by every instance: a read-modify-write of
   * _quota/<day>.json guarded by its generation, retried when another instance wrote in between.
   * Fails closed (no share) if the counter can't be updated.
   */
  async function takeDailyShare() {
    const key = `_quota/${new Date(clock()).toISOString().slice(0, 10)}.json`;
    for (let i = 0; i < 8; i++) {
      const { value, generation } = await gcs.readJsonGen(stagingBucket, key);
      const count = Number(value?.count) || 0;
      if (count >= limits.sharesPerDay) return false;
      if (await gcs.writeJson(stagingBucket, key, { count: count + 1 }, "no-store", generation)) return true;
    }
    return false;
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
    let body;
    try {
      body = JSON.parse(await readBody(req, 8192));
    } catch (e) {
      return json(res, e.status || 400, { error: e.status ? "body too large" : "bad JSON" });
    }
    const v = validateShareRequest(body, limits);
    if (!v.ok) return json(res, 400, { error: v.reason });
    if (overLimit(clientIp(req))) return json(res, 429, { error: "too many shares, try again later" });
    if (!(await hasLive(v.share.live))) return json(res, 404, { error: "unknown live" });
    if (!(await takeDailyShare())) return json(res, 429, { error: "today's shares are used up, try again tomorrow" });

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
    json(res, 200, { id, url: clipUrl(selfBase(req), v.share, id), clip, thumb });
  }

  async function done(req, res, id) {
    const finished = await readyShare(id);
    if (finished) return json(res, 200, { id, url: clipUrl(selfBase(req), finished, id) });
    const meta = await gcs.readJson(stagingBucket, `u/${id}.json`);
    if (!meta) return json(res, 404, { error: "unknown share" });
    const ext = MIME_EXT[meta.mime];
    const staged = [`u/${id}.${ext}`, `u/${id}.jpg`];
    const [clip, thumb] = await Promise.all(staged.map((k) => gcs.head(stagingBucket, k)));
    if (!clip || !thumb) return json(res, 409, { error: "upload missing" });
    const discard = () => Promise.all([...staged, `u/${id}.json`].map((k) => gcs.remove(stagingBucket, k).catch(() => {})));
    if (clip.size > limits.clipBytes || thumb.size > limits.thumbBytes) {
      await discard();
      return json(res, 400, { error: "upload too large" });
    }
    const [clipHead, thumbHead] = await Promise.all([
      gcs.readRange(stagingBucket, staged[0], 0, 15),
      gcs.readRange(stagingBucket, staged[1], 0, 3),
    ]);
    if (!looksLikeVideo(clipHead, meta.mime) || !looksLikeJpeg(thumbHead)) {
      await discard();
      return json(res, 400, { error: "not a video" });
    }
    let bytes = clip.size;
    const publishClip = async () => {
      if (!meta.addAudio) return gcs.copy(stagingBucket, staged[0], shareBucket, `s/${id}.${ext}`);
      const audioUrl = await signUrl({ bucket: assetBucket, objectKey: `live/${meta.live}/audio.m4a`, method: "GET", expiresSec: 600 });
      const muxed = await muxAudio(await gcs.download(stagingBucket, staged[0]), audioUrl, meta.t, meta.seconds);
      bytes = muxed.length;
      await gcs.upload(shareBucket, `s/${id}.${ext}`, muxed, meta.mime);
    };
    await Promise.all([publishClip(), gcs.copy(stagingBucket, staged[1], shareBucket, `s/${id}.jpg`)]);
    const ready = { ...meta, status: "ready", bytes };
    await gcs.writeJson(shareBucket, `s/${id}.json`, ready, "public, max-age=86400");
    readyMeta.set(id, ready);
    await discard(); // the copies are public now; staging would go after a day anyway
    json(res, 200, { id, url: clipUrl(selfBase(req), ready, id) });
  }

  /** A ready share's meta, or null (unknown, malformed or still uploading). */
  async function readyShare(id) {
    let meta = readyMeta.get(id) ?? null;
    if (!meta && SHARE_ID_RE.test(id)) {
      const m = await gcs.readJson(shareBucket, `s/${id}.json`).catch(() => null);
      if (m?.status === "ready") {
        if (readyMeta.size > 5000) readyMeta.clear();
        readyMeta.set(id, m);
        meta = m;
      }
    }
    return meta;
  }

  async function page(req, res, id) {
    const meta = await readyShare(id);
    const base = selfBase(req);
    // og:url is always the canonical live.html?…&clip= form, also for the old /s/<id> links
    const html = renderSharePage({ meta, id, shareBucket, siteUrl, selfUrl: clipUrl(base, meta, id), selfBase: base });
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      // a share never changes once ready; an unknown id might be one still uploading
      "Cache-Control": meta ? "public, max-age=86400" : "no-store",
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
          "Cache-Control": "public, max-age=3600",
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
      else {
        const m = /^\/api\/share\/([A-Za-z0-9]{10})\/done$/.exec(pathname);
        if (!m) json(res, 404, { error: "not found" });
        else await done(req, res, m[1]);
      }
    } catch (err) {
      console.error("[share] failed:", pathname, err?.message || err);
      json(res, 502, { error: "share unavailable" });
    }
    return true;
  };
}
