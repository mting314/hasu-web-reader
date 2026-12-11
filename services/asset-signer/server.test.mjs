import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  SHARE_LIMITS,
  clientKey,
  clipUrl,
  createFirestoreCounter,
  createRecaptchaVerifier,
  createShareHandler,
  ffmpegMuxAudio,
  ipKey,
  fmtClock,
  looksLikeVideo,
  newShareId,
  renderSharePage,
  validateFailureReport,
  validateShareRequest,
} from "./share.mjs";
import {
  checkRequestOrigin,
  createSignerHandler,
  encodeGcsPath,
  extractAuthAndPathname,
  prepareV4SignInput,
  validateObjectPath,
  verifyDevKey,
  parseVersion,
  parseStableWindowSec,
  stableWindow,
} from "./server.mjs";

function invoke(handler, { method = "GET", url = "/", headers = {} } = {}) {
  let statusCode = 200;
  let responseHeaders = {};
  let body = "";
  const req = { method, url, headers };
  const res = {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      responseHeaders = Object.fromEntries(
        Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)])
      );
    },
    end(chunk = "") {
      body += chunk;
    },
  };
  return handler(req, res).then(() => ({ status: statusCode, headers: responseHeaders, body }));
}

// 1. Path validation & prefix allowlist vs protected prefixes
assert.deepEqual(validateObjectPath("/3d/costume/foo/foo.glb"), {
  ok: true,
  key: "3d/costume/foo/foo.glb",
  protected: false,
});
assert.deepEqual(validateObjectPath("/pjsk/models.json"), {
  ok: true,
  key: "pjsk/models.json",
  protected: true,
});
assert.deepEqual(extractAuthAndPathname("/_k/my-secret/pjsk/3d/model/01ichika/01ichika.glb"), {
  providedKey: "my-secret",
  cleanPathname: "/pjsk/3d/model/01ichika/01ichika.glb",
});
assert.equal(verifyDevKey("abc123", "abc123"), true);
assert.equal(verifyDevKey("abc124", "abc123"), false);
assert.equal(verifyDevKey("", "abc123"), false);
assert.equal(validateObjectPath("/dump/llll-assets-raw.7z").status, 403);
assert.equal(validateObjectPath("/3d/../dump/x").status, 400);
assert.equal(validateObjectPath("/").status, 404);

// 2. Origin / Referer enforcement
assert.equal(checkRequestOrigin({ origin: "https://mting314.github.io" }), true);
assert.equal(
  checkRequestOrigin({ referer: "https://mting314.github.io/hasu-web-reader/?story=103-ep1-part1" }),
  true
);
assert.equal(checkRequestOrigin({ origin: "http://localhost:5173" }), true);
assert.equal(checkRequestOrigin({ origin: "https://evil.example.com" }), false);
assert.equal(checkRequestOrigin({}), false);

// 3. RFC 3986 path encoding & V4 canonical signing input
assert.equal(
  encodeGcsPath("story/voice/vo_adv_10300101_0001_m1031_01@kaho.webm"),
  "story/voice/vo_adv_10300101_0001_m1031_01%40kaho.webm"
);
const v4 = prepareV4SignInput({
  bucket: "hasu-web-reader-assets",
  objectKey: "3d/emotions/emotion_kaho.json",
  method: "GET",
  serviceAccountEmail: "signer@future-name-201021.iam.gserviceaccount.com",
  now: new Date("2026-11-27T04:00:00Z"),
  expiresSec: 3600,
});
assert.equal(v4.resourcePath, "/hasu-web-reader-assets/3d/emotions/emotion_kaho.json");

// 4. Handler coalescing, protected pjsk/ dev-key enforcement, and security rejections
let signCalls = 0;
const handler = createSignerHandler({
  devAccessKey: "super-secret-dev-key",
  signUrl: async ({ bucket, objectKey, method }) => {
    signCalls++;
    await new Promise((r) => setTimeout(r, 10));
    return `https://storage.googleapis.com/${bucket}/${objectKey}?method=${method}&call=${signCalls}`;
  },
});

const [r1, r2] = await Promise.all([
  invoke(handler, {
    url: "/3d/motions/mot_00_00010.glb",
    headers: { origin: "https://mting314.github.io" },
  }),
  invoke(handler, {
    url: "/3d/motions/mot_00_00010.glb",
    headers: { referer: "https://mting314.github.io/hasu-web-reader/" },
  }),
]);
assert.equal(r1.status, 302);
assert.equal(r2.status, 302);
assert.equal(signCalls, 1);

// Protected pjsk/ blocked without key or with wrong key
const pjskNoKey = await invoke(handler, {
  url: "/pjsk/models.json",
  headers: { origin: "https://mting314.github.io" },
});
assert.equal(pjskNoKey.status, 403);

const pjskWrongKey = await invoke(handler, {
  url: "/_k/wrong-key/pjsk/models.json",
  headers: { origin: "https://mting314.github.io" },
});
assert.equal(pjskWrongKey.status, 403);

// Protected pjsk/ allowed with valid /_k/<key>/ and strips /_k/<key> from signed GCS path
const pjskValidKey = await invoke(handler, {
  url: "/_k/super-secret-dev-key/pjsk/models.json",
  headers: { origin: "https://mting314.github.io" },
});
assert.equal(pjskValidKey.status, 302);
assert.equal(
  pjskValidKey.headers["location"],
  "https://storage.googleapis.com/hasu-web-reader-assets/pjsk/models.json?method=GET&call=2"
);

// Disallowed prefix still blocked even with valid dev key
const dumpWithKey = await invoke(handler, {
  url: "/_k/super-secret-dev-key/dump/llll-assets-raw.7z",
  headers: { origin: "https://mting314.github.io" },
});
assert.equal(dumpWithKey.status, 403);

// ?v= (the client's directory version) is part of the cache key: a new version is signed afresh,
// the same version is reused, and a malformed one counts as none
assert.equal(parseVersion("/3d/a.glb"), "");
assert.equal(parseVersion("/3d/a.glb?v=ab12cd34"), "ab12cd34");
assert.equal(parseVersion("/3d/a.glb?x=1&v=ab12cd34"), "ab12cd34");
assert.equal(parseVersion("/3d/a.glb?v=../../etc"), "");
assert.equal(parseVersion("/3d/a.glb?v=" + "a".repeat(33)), "");
const before = signCalls;
const v1 = await invoke(handler, { url: "/3d/motions/mot_00_00010.glb?v=aaaa1111", headers: { origin: "https://mting314.github.io" } });
const v1again = await invoke(handler, { url: "/3d/motions/mot_00_00010.glb?v=aaaa1111", headers: { origin: "https://mting314.github.io" } });
const v2 = await invoke(handler, { url: "/3d/motions/mot_00_00010.glb?v=bbbb2222", headers: { origin: "https://mting314.github.io" } });
assert.equal(v1.status, 302);
assert.equal(v2.status, 302);
assert.equal(signCalls - before, 2);
assert.equal(v1.headers.location, v1again.headers.location);
assert.notEqual(v1.headers.location, v2.headers.location);

// Versioned links: v is signed in (sorted after the X-Goog-* names), dated at the 6-day window's start
// with the 7-day maximum expiry, identical for the whole window, and the 302 never outlives the link
const withV = prepareV4SignInput({
  bucket: "hasu-web-reader-assets",
  objectKey: "3d/a.glb",
  method: "GET",
  serviceAccountEmail: "signer@future-name-201021.iam.gserviceaccount.com",
  now: new Date("2026-11-27T04:00:00Z"),
  expiresSec: 604800,
  extraQuery: [["v", "ab12cd34"]],
});
assert.ok(withV.canonicalQuery.endsWith("&X-Goog-SignedHeaders=host&v=ab12cd34"));
const day = 86_400_000;
const w = stableWindow(Date.UTC(2026, 11, 9, 5, 0, 0));
assert.equal(w.end - w.start, 6 * day);
assert.equal(w.start % (6 * day), 0);
assert.deepEqual(stableWindow(w.start), w);
assert.deepEqual(stableWindow(w.end - 1), w);
assert.notDeepEqual(stableWindow(w.end), w);

// a window must leave its links valid past its end; bad values fall back to 6 days
assert.equal(parseStableWindowSec(undefined), 6 * 86400);
assert.equal(parseStableWindowSec("abc"), 6 * 86400);
assert.equal(parseStableWindowSec(String(10 * 86400)), 6 * 86400);
assert.equal(parseStableWindowSec(String(86400)), 86400);

let clockMs = w.start + 3 * day; // mid-window
const seen = [];
const stable = createSignerHandler({
  clock: () => clockMs,
  signUrl: async (req) => {
    seen.push(req);
    return `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?d=${req.now?.toISOString() ?? "now"}&v=${req.extraQuery?.[0]?.[1] ?? ""}`;
  },
});
const ask = (url) => invoke(stable, { url, headers: { origin: "https://mting314.github.io" } });
const sv1 = await ask("/live/x/index.json?v=aaaa1111");
const sv1b = await ask("/live/x/index.json?v=aaaa1111");
assert.equal(sv1.headers.location, sv1b.headers.location);
assert.equal(seen.length, 1);
assert.equal(seen[0].expiresSec, 604800);
assert.deepEqual(seen[0].extraQuery, [["v", "aaaa1111"]]);
assert.equal(seen[0].now.getTime(), w.start);
assert.equal(sv1.headers["cache-control"], "private, max-age=86400"); // 4 days of link left
// two versions alternating (a new page and an old tab) don't re-sign each other's links
await ask("/live/x/index.json?v=bbbb2222");
await ask("/live/x/index.json?v=aaaa1111");
await ask("/live/x/index.json?v=bbbb2222");
assert.equal(seen.length, 2);
// near the window's end the 302 is capped an hour before the link expires (a day left)
clockMs = w.end - 60_000;
const late = await ask("/live/x/index.json?v=aaaa1111");
assert.equal(late.headers.location, sv1.headers.location);
const lateAge = Number(/max-age=(\d+)/.exec(late.headers["cache-control"])[1]);
assert.ok(lateAge <= 86400 - 3600 + 60 && lateAge > 0, `late 302 max-age ${lateAge}`);
// the next window signs a new link, dated at its start
clockMs = w.end + 1000;
const next = await ask("/live/x/index.json?v=aaaa1111");
assert.notEqual(next.headers.location, sv1.headers.location);
assert.equal(seen.at(-1).now.getTime(), w.end);
// unversioned: dated now, 1-hour links, 15-min 302
const unv = await ask("/live/x/other.json");
assert.equal(unv.headers["cache-control"], "private, max-age=900");
assert.equal(seen.at(-1).now, undefined);

// 5. Share uploads: extra signed headers join host in SignedHeaders (sorted, lowercase), and the
// default (no extra headers) canonical request is exactly what it was
const getInput = prepareV4SignInput({
  bucket: "hasu-web-reader-assets",
  objectKey: "3d/a.glb",
  method: "GET",
  serviceAccountEmail: "signer@future-name-201021.iam.gserviceaccount.com",
  now: new Date("2026-11-27T04:00:00Z"),
  expiresSec: 3600,
});
assert.ok(getInput.canonicalRequest.endsWith("\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD"));
assert.ok(getInput.canonicalQuery.includes("X-Goog-SignedHeaders=host"));
const putInput = prepareV4SignInput({
  bucket: "hasu-web-reader-share",
  objectKey: "s/abc.mp4",
  method: "PUT",
  serviceAccountEmail: "signer@future-name-201021.iam.gserviceaccount.com",
  now: new Date("2026-11-27T04:00:00Z"),
  expiresSec: 600,
  extraHeaders: [["x-goog-content-length-range", "0,15000000"], ["Content-Type", "video/mp4"]],
});
assert.ok(putInput.canonicalQuery.includes("X-Goog-SignedHeaders=content-type%3Bhost%3Bx-goog-content-length-range"));
assert.ok(
  putInput.canonicalRequest.includes(
    "content-type:video/mp4\nhost:storage.googleapis.com\nx-goog-content-length-range:0,15000000\n\ncontent-type;host;x-goog-content-length-range\n"
  )
);

// 6. Share routes
assert.match(newShareId(), /^[A-Za-z0-9]{10}$/);
assert.notEqual(newShareId(), newShareId());
const goodShare = { live: "fes-20250629", t: 1062.4, seconds: 8, mime: "video/mp4", bytes: 3_000_000, width: 1366, height: 768, title: "撫子祭 · 17:42" };
assert.equal(validateShareRequest(goodShare).ok, true);
assert.equal(validateShareRequest({ ...goodShare, live: "wm-20250911" }).ok, true);
assert.equal(validateShareRequest({ ...goodShare, live: "fes-20231030-2" }).ok, true);
assert.equal(validateShareRequest({ ...goodShare, live: "../dump" }).ok, false);
assert.equal(validateShareRequest({ ...goodShare, bytes: 20_000_000 }).ok, false);
assert.equal(validateShareRequest({ ...goodShare, mime: "text/html" }).ok, false);
assert.equal(validateShareRequest({ ...goodShare, seconds: 60 }).ok, false);
assert.equal(validateShareRequest({ ...goodShare, title: "a\u0000b" }).share.title, "a b");
assert.equal(validateShareRequest({ ...goodShare, addAudio: true }).share.addAudio, true);
assert.equal(validateShareRequest({ ...goodShare, mime: "video/webm", addAudio: true }).ok, false);
assert.equal(looksLikeVideo(Buffer.from("\0\0\0\x18ftypmp42", "latin1"), "video/mp4"), true);
assert.equal(looksLikeVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]), "video/webm"), true);
assert.equal(looksLikeVideo(Buffer.from("<html>", "latin1"), "video/mp4"), false);
assert.equal(fmtClock(1062.4), "17:42");
// the cast (#80's wardrobe `cast` parameter): kept with the clip, in the pasted link and the viewer link
assert.equal(validateShareRequest({ ...goodShare, cast: "105a3@b..!3020104102" }).share.cast, "105a3@b..!3020104102");
assert.equal(validateShareRequest({ ...goodShare, cast: "<script>" }).ok, false);
assert.equal(validateShareRequest({ ...goodShare, cast: "a".repeat(301) }).ok, false);
assert.equal(validateShareRequest(goodShare).share.cast, undefined);
assert.equal(
  clipUrl("https://x.run.app", { live: "fes-20250629", t: 1062.8, cast: "105a3@b..!3020104102" }, "abcdefghi9"),
  "https://x.run.app/live.html?live=fes-20250629&t=1062&cast=105a3@b..!3020104102&clip=abcdefghi9"
);
assert.equal(clipUrl("https://x.run.app", { live: "fes-20250629", t: 1062.8 }, "abcdefghi9"), "https://x.run.app/live.html?live=fes-20250629&t=1062&clip=abcdefghi9");
// the hidden members (wardrobe `hide`): kept with the clip and put back on its link
assert.equal(validateShareRequest({ ...goodShare, hide: "k" }).share.hide, "k");
assert.equal(validateShareRequest({ ...goodShare, hide: "K<" }).ok, false);
assert.equal(validateShareRequest({ ...goodShare, hide: 3 }).ok, false);
assert.equal(validateShareRequest(goodShare).share.hide, undefined);
assert.equal(
  clipUrl("https://x.run.app", { live: "fes-20251031", t: 3341.2, cast: "101l1.301k1.101m1", hide: "k" }, "abcdefghi9"),
  "https://x.run.app/live.html?live=fes-20251031&t=3341&cast=101l1.301k1.101m1&hide=k&clip=abcdefghi9"
);
// the 3D venue and the camera view (`stage=1`, `view`): kept with the clip and put back on its link
assert.equal(validateShareRequest({ ...goodShare, stage: true, cameraView: "onair" }).share.stage, true);
assert.equal(validateShareRequest({ ...goodShare, stage: true, cameraView: "onair" }).share.cameraView, "onair");
assert.equal(validateShareRequest({ ...goodShare, stage: false }).share.stage, false);
assert.equal(validateShareRequest(goodShare).share.stage, undefined);
assert.equal(validateShareRequest({ ...goodShare, stage: "1" }).ok, false);
// an unknown view is dropped, not refused (a newer viewer than this signer)
assert.equal(validateShareRequest({ ...goodShare, cameraView: "javascript:" }).ok, true);
assert.equal(validateShareRequest({ ...goodShare, cameraView: "javascript:" }).share.cameraView, undefined);
assert.equal(
  clipUrl("https://x.run.app", { live: "wm-20250529", t: 10, stage: false }, "abcdefghi9"),
  "https://x.run.app/live.html?live=wm-20250529&t=10&stage=0&clip=abcdefghi9"
);
assert.equal(
  clipUrl("https://x.run.app", { live: "fes-20251031", t: 3341, hide: "k", stage: true, cameraView: "onair" }, "abcdefghi9"),
  "https://x.run.app/live.html?live=fes-20251031&t=3341&hide=k&stage=1&view=onair&clip=abcdefghi9"
);
const castPage = renderSharePage({
  meta: { ...goodShare, cast: "105a3@b" },
  id: "abcdefghi9",
  shareBucket: "b",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  selfUrl: "https://x/live.html",
  selfBase: "https://x",
});
assert.ok(castPage.includes('location.replace("https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629&t=1062&cast=105a3@b&clip=abcdefghi9")'));
assert.equal(fmtClock(3725), "1:02:05");

/** An in-memory bucket store standing in for createGcs. */
function fakeGcs(objects = {}) {
  const store = new Map(Object.entries(objects));
  return {
    store,
    async head(bucket, key) {
      const v = store.get(`${bucket}/${key}`);
      return v === undefined ? null : { size: Buffer.byteLength(v), contentType: "" };
    },
    async readRange(bucket, key, start, end) {
      return Buffer.from(store.get(`${bucket}/${key}`), "latin1").subarray(start, end + 1);
    },
    async readJson(bucket, key) {
      const v = store.get(`${bucket}/${key}`);
      return v === undefined ? null : JSON.parse(v);
    },
    async writeJson(bucket, key, value) {
      store.set(`${bucket}/${key}`, JSON.stringify(value));
    },
    async copy(bucket, from, toBucket, to) {
      store.set(`${toBucket}/${to}`, store.get(`${bucket}/${from}`));
    },
    async remove(bucket, key) {
      store.delete(`${bucket}/${key}`);
    },
    async download(bucket, key) {
      return Buffer.from(store.get(`${bucket}/${key}`), "latin1");
    },
    async upload(bucket, key, data) {
      store.set(`${bucket}/${key}`, Buffer.from(data).toString("latin1"));
    },
  };
}

/**
 * Firestore's REST API for the daily counter, in memory: batchGet returns found/missing per document,
 * commit applies an update (fields + mask) with a count increment. calls records what was sent.
 */
function fakeFirestore() {
  const docs = new Map(); // name -> { count, expireAt }
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    let out;
    if (url.endsWith(":batchGet")) {
      out = body.documents.map((name) =>
        docs.has(name)
          ? { found: { name, fields: { count: { integerValue: String(docs.get(name).count) } } } }
          : { missing: name }
      );
    } else if (url.endsWith(":commit")) {
      for (const w of body.writes) {
        const d = docs.get(w.update.name) ?? { count: 0 };
        d.expireAt = w.update.fields.expireAt.timestampValue;
        d.count += Number(w.updateTransforms[0].increment.integerValue);
        docs.set(w.update.name, d);
      }
      out = { writeResults: [{}] };
    }
    return { ok: true, status: 200, json: async () => out };
  };
  return { docs, calls, fetchImpl };
}
/** A daily counter that's never full, for the handlers whose tests aren't about the cap. */
const unlimited = async () => true;
const quiet = () => {};
const logged = [];

function invokeBody(h, { method = "POST", url, headers = {}, body = "" }) {
  const req = Readable.from(body ? [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))] : []);
  Object.assign(req, { method, url, headers });
  let status = 200;
  let hdrs = {};
  let out = "";
  const res = {
    writeHead(code, h2 = {}) {
      status = code;
      hdrs = Object.fromEntries(Object.entries(h2).map(([k, v]) => [k.toLowerCase(), String(v)]));
    },
    end(chunk = "") {
      out += chunk;
    },
  };
  return h(req, res).then(() => ({ status, headers: hdrs, body: out }));
}

const gcs = fakeGcs({ "hasu-web-reader-assets/live/fes-20250629/index.json": "{}" });
const signed = [];
let ids = 0;
const shareHandler = createSignerHandler({
  signUrl: async (req) => {
    signed.push(req);
    return `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?sig=${signed.length}`;
  },
  share: createShareHandler({
    assetBucket: "hasu-web-reader-assets",
    shareBucket: "hasu-web-reader-share",
    stagingBucket: "hasu-web-reader-share-staging",
    siteUrl: "https://mting314.github.io/hasu-web-reader/",
    signUrl: async (req) => {
      signed.push(req);
      return `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?sig=${signed.length}`;
    },
    gcs,
    checkOrigin: (h) => checkRequestOrigin(h),
    limits: { ...SHARE_LIMITS, sharesPerHour: 3 },
    newId: () => `abcdefghi${ids++}`,
    takeDailyShare: unlimited,
    log: (severity, message, fields) => logged.push({ severity, message, ...fields }),
    project: "p",
  }),
});
const site = { origin: "https://mting314.github.io", host: "hasu-asset-signer-1.us-central1.run.app" };

// creating one needs an allowed origin and a live that exists
assert.equal((await invokeBody(shareHandler, { url: "/api/share", headers: { origin: "https://evil.example.com" }, body: goodShare })).status, 403);
assert.equal((await invokeBody(shareHandler, { url: "/api/share", headers: site, body: { ...goodShare, live: "fes-20990101" } })).status, 404);
assert.equal((await invokeBody(shareHandler, { url: "/api/share", headers: site, body: "{nope" })).status, 400);
const pre = await invokeBody(shareHandler, { method: "OPTIONS", url: "/api/share", headers: site });
assert.equal(pre.status, 204);
assert.match(pre.headers["access-control-allow-methods"], /POST/);

const created = await invokeBody(shareHandler, { url: "/api/share", headers: site, body: goodShare });
assert.equal(created.status, 200);
const c = JSON.parse(created.body);
assert.equal(c.id, "abcdefghi0");
assert.equal(c.url, "https://hasu-asset-signer-1.us-central1.run.app/live.html?live=fes-20250629&t=1062&clip=abcdefghi0");
assert.equal(c.clip.headers["Content-Type"], "video/mp4");
assert.equal(c.clip.headers["x-goog-content-length-range"], "0,10000000");
const clipSign = signed.find((s) => s.objectKey === "u/abcdefghi0.mp4"); // uploads are staged, privately
assert.equal(clipSign.method, "PUT");
assert.equal(clipSign.bucket, "hasu-web-reader-share-staging");
assert.deepEqual(Object.fromEntries(clipSign.extraHeaders), c.clip.headers);
assert.equal(JSON.parse(gcs.store.get("hasu-web-reader-share-staging/u/abcdefghi0.json")).status, "pending");

// a pending share's page has no video yet; done refuses until both uploads are there and look right
let pagePending = await invokeBody(shareHandler, { method: "GET", url: "/s/abcdefghi0", headers: {} });
assert.equal(pagePending.status, 200);
assert.doesNotMatch(pagePending.body, /og:video/);
assert.equal(pagePending.headers["cache-control"], "no-store");
assert.equal((await invokeBody(shareHandler, { url: "/api/share/abcdefghi0/done", headers: site })).status, 409);
gcs.store.set("hasu-web-reader-share-staging/u/abcdefghi0.mp4", "\0\0\0\x18ftypmp42 rest of the clip");
gcs.store.set("hasu-web-reader-share-staging/u/abcdefghi0.jpg", "\xff\xd8\xff\xe0jpeg");
const doneRes = await invokeBody(shareHandler, { url: "/api/share/abcdefghi0/done", headers: site });
assert.equal(doneRes.status, 200);
assert.equal(JSON.parse(doneRes.body).url, "https://hasu-asset-signer-1.us-central1.run.app/live.html?live=fes-20250629&t=1062&clip=abcdefghi0");
assert.equal(JSON.parse(gcs.store.get("hasu-web-reader-share/s/abcdefghi0.json")).status, "ready");
// copied into s/, staging cleared; done again is a no-op
assert.ok(gcs.store.has("hasu-web-reader-share/s/abcdefghi0.mp4") && gcs.store.has("hasu-web-reader-share/s/abcdefghi0.jpg"));
assert.ok(![...gcs.store.keys()].some((k) => k.includes("/u/abcdefghi0")));
assert.equal((await invokeBody(shareHandler, { url: "/api/share/abcdefghi0/done", headers: site })).status, 200);

// junk uploaded with a valid share: refused, and the staged files are deleted rather than kept
const junk = JSON.parse((await invokeBody(shareHandler, { url: "/api/share", headers: site, body: goodShare })).body);
gcs.store.set(`hasu-web-reader-share-staging/u/${junk.id}.mp4`, "<html>not a video</html>");
gcs.store.set(`hasu-web-reader-share-staging/u/${junk.id}.jpg`, "\xff\xd8\xff\xe0jpeg");
assert.equal((await invokeBody(shareHandler, { url: `/api/share/${junk.id}/done`, headers: site })).status, 400);
assert.ok(![...gcs.store.keys()].some((k) => k.includes(junk.id)));

// the ready page: every tag, the title escaped, the viewer link at the whole second
const pageReady = await invokeBody(shareHandler, { method: "GET", url: "/s/abcdefghi0", headers: { host: "x.run.app" } });
for (const tag of [
  'property="og:type" content="video.other"',
  'property="og:video" content="https://storage.googleapis.com/hasu-web-reader-share/s/abcdefghi0.mp4"',
  'property="og:video:type" content="video/mp4"',
  'property="og:video:width" content="1366"',
  'property="og:image" content="https://storage.googleapis.com/hasu-web-reader-share/s/abcdefghi0.jpg"',
  'property="og:title" content="撫子祭 · 17:42"',
  'property="og:url" content="https://x.run.app/live.html?live=fes-20250629&amp;t=1062&amp;clip=abcdefghi0"',
  '<link rel="alternate" type="application/json+oembed" href="https://x.run.app/oembed?clip=abcdefghi0"',
  'name="twitter:card" content="player"',
  "https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629&amp;t=1062&amp;clip=abcdefghi0",
]) {
  assert.ok(pageReady.body.includes(tag), `share page missing ${tag}`);
}
assert.ok(pageReady.body.includes('location.replace("https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629&t=1062&clip=abcdefghi0")'));
// the link people paste: the viewer's own path and query plus &clip=, same page as /s/<id>
const pageQuery = await invokeBody(shareHandler, {
  method: "GET",
  url: "/live.html?live=fes-20250629&t=1062&clip=abcdefghi0",
  headers: { host: "x.run.app" },
});
assert.equal(pageQuery.body, pageReady.body);
// without clip, a viewer link on this host goes to the site with its query
const plain = await invokeBody(shareHandler, { method: "GET", url: "/live.html?live=fes-20250629&t=1062", headers: {} });
assert.equal(plain.status, 302);
assert.equal(plain.headers.location, "https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629&t=1062");
// oEmbed: the "open in the viewer" link Discord shows above the title
const oe = JSON.parse((await invokeBody(shareHandler, { method: "GET", url: "/oembed?clip=abcdefghi0", headers: {} })).body);
assert.equal(oe.author_name, "▶ Open in the 3D viewer at 17:42");
assert.equal(oe.author_url, "https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629&t=1062&clip=abcdefghi0");
assert.equal(oe.title, "撫子祭 · 17:42");
const oeUnknown = JSON.parse((await invokeBody(shareHandler, { method: "GET", url: "/oembed?clip=nope", headers: {} })).body);
assert.equal(oeUnknown.author_url, "https://mting314.github.io/hasu-web-reader/live.html");
assert.equal(pageReady.headers["cache-control"], "public, max-age=600"); // short: takedowns
// a takedown (delete-share.sh): the meta becomes a "removed" tombstone. Instances re-read it within
// 10 minutes, then the page is a plain "removed" card with no video, and done can't revive it
let fakeNow = Date.now();
const tdGcs = fakeGcs({ "hasu-web-reader-assets/live/fes-20250629/index.json": "{}" });
const takedown = createShareHandler({
  assetBucket: "hasu-web-reader-assets",
  shareBucket: "hasu-web-reader-share",
  stagingBucket: "hasu-web-reader-share-staging",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  signUrl: async (req) => `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?sig`,
  gcs: tdGcs,
  checkOrigin: () => true,
  takeDailyShare: unlimited,
  log: quiet,
  clock: () => fakeNow,
});
const td = (method, url) => invokeBody((req, res) => takedown(req, res, url.split("?")[0]), { method, url, headers: { host: "x.run.app" } });
tdGcs.store.set("hasu-web-reader-share/s/takedown01.json", JSON.stringify({ ...goodShare, status: "ready" }));
assert.match((await td("GET", "/s/takedown01")).body, /og:video/);
tdGcs.store.set("hasu-web-reader-share/s/takedown01.json", JSON.stringify({ status: "removed", removedAt: "2026-12-10T00:00:00Z" }));
assert.match((await td("GET", "/s/takedown01")).body, /og:video/); // still cached on this instance
fakeNow += 11 * 60_000;
const removedPage = await td("GET", "/s/takedown01");
assert.doesNotMatch(removedPage.body, /og:video|og:image/);
assert.match(removedPage.body, /This clip was removed/);
assert.equal(removedPage.headers["cache-control"], "public, max-age=600");
assert.equal((await td("POST", "/api/share/takedown01/done")).status, 410);
const html = renderSharePage({
  meta: { ...goodShare, title: '"><script>alert(1)</script>' },
  id: "abcdefghi0",
  shareBucket: "b",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  selfUrl: "https://x/s/abcdefghi0",
  selfBase: "https://x",
});
assert.doesNotMatch(html, /<script>alert/);
// unknown and malformed ids: a plain card that sends people to the viewer
const unknown = await invokeBody(shareHandler, { method: "GET", url: "/s/zzzzzzzzzz", headers: {} });
assert.equal(unknown.status, 200);
assert.doesNotMatch(unknown.body, /og:video/);
assert.ok(unknown.body.includes("https://mting314.github.io/hasu-web-reader/live.html"));
assert.equal((await invokeBody(shareHandler, { method: "GET", url: "/s/../../etc", headers: {} })).status, 403); // not a share path
// rate limit: 3 an hour per caller in this test
const ipHeaders = { ...site, "x-forwarded-for": "203.0.113.9" };
for (let i = 0; i < 3; i++) assert.equal((await invokeBody(shareHandler, { url: "/api/share", headers: ipHeaders, body: goodShare })).status, 200);
assert.equal((await invokeBody(shareHandler, { url: "/api/share", headers: ipHeaders, body: goodShare })).status, 429);
// the caller is the address Cloud Run's front end appended (right-most), not what the client wrote
// before it: made-up first entries all count against the real one (each of these got through before)
const realIp = "198.51.100.200";
const spoofed = [];
for (let i = 0; i < 4; i++) {
  const headers = { ...site, "x-forwarded-for": `10.0.0.${i}, 192.0.2.${i}, ${realIp}` };
  spoofed.push((await invokeBody(shareHandler, { url: "/api/share", headers, body: goodShare })).status);
}
assert.deepEqual(spoofed, [200, 200, 200, 429]);
assert.equal(clientKey({ headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4" } }), "1.2.3.4");
assert.equal(clientKey({ headers: {}, socket: { remoteAddress: "::ffff:9.9.9.9" } }), "9.9.9.9");
// IPv6 by /64: one connection's addresses share a limit
assert.equal(ipKey("2001:db8:abcd:12:1:2:3:4"), "2001:db8:abcd:12::/64");
assert.equal(ipKey("2001:db8:abcd:12::ffff"), "2001:db8:abcd:12::/64");
assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
assert.equal(ipKey("203.0.113.9"), "203.0.113.9");
// an offline-rendered clip (video only): done muxes the live's audio for [t, t + seconds) in, from a
// signed GET of audio.m4a, and publishes the muxed file instead of copying the upload
const muxCalls = [];
const audioGcs = fakeGcs({ "hasu-web-reader-assets/live/fes-20250629/index.json": "{}" });
const audioHandler = createShareHandler({
  assetBucket: "hasu-web-reader-assets",
  shareBucket: "hasu-web-reader-share",
  stagingBucket: "hasu-web-reader-share-staging",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  signUrl: async (req) => `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?m=${req.method}`,
  gcs: audioGcs,
  checkOrigin: () => true,
  takeDailyShare: unlimited,
  log: quiet,
  muxAudio: async (video, url, t, seconds) => {
    muxCalls.push({ video: video.toString("latin1"), url, t, seconds });
    return Buffer.from("\0\0\0\x18ftypisom muxed with audio", "latin1");
  },
});
const ah = (url, body) => invokeBody((req, res) => audioHandler(req, res, url.split("?")[0]), { url, headers: site, body });
const ac = JSON.parse((await ah("/api/share", { ...goodShare, t: 1062.833, addAudio: true })).body);
audioGcs.store.set(`hasu-web-reader-share-staging/u/${ac.id}.mp4`, "\0\0\0\x18ftypisom video only");
audioGcs.store.set(`hasu-web-reader-share-staging/u/${ac.id}.jpg`, "\xff\xd8\xff\xe0jpeg");
assert.equal((await ah(`/api/share/${ac.id}/done`)).status, 200);
assert.equal(muxCalls.length, 1);
assert.equal(muxCalls[0].url, "https://storage.googleapis.com/hasu-web-reader-assets/live/fes-20250629/audio.m4a?m=GET");
assert.equal(muxCalls[0].t, 1062.833); // the share's time to the millisecond, not the link's whole second
assert.equal(muxCalls[0].seconds, 8);
assert.ok(muxCalls[0].video.includes("video only"));
assert.ok(audioGcs.store.get(`hasu-web-reader-share/s/${ac.id}.mp4`).includes("muxed with audio"));

// the real mux, where ffmpeg is installed: a video-only MP4 plus 2 s from the middle of a longer audio
let haveFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  haveFfmpeg = false;
}
if (haveFfmpeg) {
  const dir = mkdtempSync(join(tmpdir(), "share-test-"));
  try {
    const run = (...a) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...a]);
    run("-f", "lavfi", "-i", "testsrc=size=320x240:rate=30", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "v.mp4"));
    run("-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-c:a", "aac", join(dir, "a.m4a"));
    const muxed = await ffmpegMuxAudio(readFileSync(join(dir, "v.mp4")), join(dir, "a.m4a"), 5, 2);
    // a hostile upload: a playlist pointing at the metadata server, dressed up as an MP4. ffmpeg reads
    // the upload only as MP4 from local disk, so it fails instead of fetching anything
    const playlist = Buffer.from("#EXTM3U\n#EXTINF:1,\nhttp://169.254.169.254/computeMetadata/v1/\n");
    await assert.rejects(ffmpegMuxAudio(playlist, join(dir, "a.m4a"), 5, 2), /ffmpeg/);
    assert.equal(muxed.toString("latin1", 4, 8), "ftyp");
    const probe = join(dir, "m.mp4");
    execFileSync("sh", ["-c", `cat > "${probe}"`], { input: muxed });
    const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", probe]).toString();
    assert.deepEqual(streams.trim().split("\n").sort(), ["audio", "video"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  console.log("(ffmpeg not installed: skipped the real audio mux test)");
}

// the daily cap is shared by every instance: two handlers (each with its own counter client, as on two
// Cloud Run instances) on one Firestore, a cap of 4 between them
const fs = fakeFirestore();
const capGcs = fakeGcs({ "hasu-web-reader-assets/live/fes-20250629/index.json": "{}" });
const counterFor = () =>
  createFirestoreCounter({
    project: "p",
    database: "hasu-share",
    getAccessToken: async () => "tok",
    fetchImpl: fs.fetchImpl,
    clock: () => Date.UTC(2026, 11, 9, 12),
  });
const capped = () =>
  createShareHandler({
    assetBucket: "hasu-web-reader-assets",
    shareBucket: "hasu-web-reader-share",
    stagingBucket: "hasu-web-reader-share-staging",
    siteUrl: "https://mting314.github.io/hasu-web-reader/",
    signUrl: async (req) => `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?sig`,
    gcs: capGcs,
    checkOrigin: () => true,
    limits: { ...SHARE_LIMITS, sharesPerHour: 100, sharesPerDay: 4 },
    takeDailyShare: counterFor(),
    log: quiet,
  });
const [instA, instB] = [capped(), capped()];
const statuses = [];
for (let i = 0; i < 6; i++) {
  const h = i % 2 ? instB : instA;
  statuses.push((await invokeBody((req, res) => h(req, res, "/api/share"), { url: "/api/share", headers: site, body: goodShare })).status);
}
assert.deepEqual(statuses, [200, 200, 200, 200, 429, 429]);
// spread over the day's shards, which add up to the cap; each expires two days after its day starts
const shardDocs = [...fs.docs.entries()];
assert.ok(shardDocs.every(([name]) => /^projects\/p\/databases\/hasu-share\/documents\/shareQuota\/2026-12-09-[0-7]$/.test(name)));
assert.equal(shardDocs.reduce((n, [, d]) => n + d.count, 0), 4);
assert.ok(shardDocs.every(([, d]) => d.expireAt === "2026-12-11T00:00:00.000Z"));
// one batchGet of all 8 shards per create, and an increment transform (no read-modify-write)
const commit = fs.calls.find((c) => c.url.endsWith(":commit")).body.writes[0];
assert.deepEqual(commit.updateMask, { fieldPaths: ["expireAt"] });
assert.deepEqual(commit.updateTransforms, [{ fieldPath: "count", increment: { integerValue: "1" } }]);
assert.equal(fs.calls.find((c) => c.url.endsWith(":batchGet")).body.documents.length, 8);

// the bot check: reCAPTCHA's verdict, read strictly
const verdict = (over) => async () => ({
  ok: true,
  status: 200,
  json: async () => ({ tokenProperties: { valid: true, action: "share", hostname: "mting314.github.io" }, riskAnalysis: { score: 0.9 }, ...over }),
});
const verifier = (over, minScore = 0.5) =>
  createRecaptchaVerifier({ project: "p", siteKey: "k", minScore, hostnames: ["mting314.github.io", "localhost"], getAccessToken: async () => "tok", fetchImpl: verdict(over) });
assert.equal((await verifier({})("tok")).ok, true);
assert.equal((await verifier({})("")).ok, false); // no token: no assessment
assert.equal((await verifier({ riskAnalysis: { score: 0.1 } })("tok")).ok, false);
assert.equal((await verifier({ tokenProperties: { valid: false, invalidReason: "EXPIRED" } })("tok")).reason, "invalid token (EXPIRED)");
assert.equal((await verifier({ tokenProperties: { valid: true, action: "login", hostname: "mting314.github.io" } })("tok")).ok, false);
assert.equal((await verifier({ tokenProperties: { valid: true, action: "share", hostname: "evil.example.com" } })("tok")).ok, false);
// in the handler: refused with 403 before the daily cap is touched, and the token comes from the body
let capTaken = 0;
const botChecked = createShareHandler({
  assetBucket: "hasu-web-reader-assets",
  shareBucket: "hasu-web-reader-share",
  stagingBucket: "hasu-web-reader-share-staging",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  signUrl: async (req) => `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?sig`,
  gcs: capGcs,
  checkOrigin: () => true,
  takeDailyShare: async () => (capTaken++, true),
  log: quiet,
  verifyHuman: async (token) => (token === "human" ? { ok: true, score: 0.9 } : { ok: false, score: 0.1, reason: "looks automated" }),
});
const bc = (body) => invokeBody((req, res) => botChecked(req, res, "/api/share"), { url: "/api/share", headers: site, body });
assert.equal((await bc({ ...goodShare })).status, 403);
assert.equal((await bc({ ...goodShare, captcha: "bot" })).status, 403);
assert.equal(capTaken, 0);
assert.equal((await bc({ ...goodShare, captcha: "human" })).status, 200);
assert.equal(capTaken, 1);

// logging: every create and done outcome, refusals as WARNING with the reason, tied to the request trace
const okCreate = logged.find((l) => l.event === "share-create" && l.outcome === "ok" && l.id === "abcdefghi0");
assert.equal(okCreate.severity, "INFO");
assert.equal(okCreate.live, "fes-20250629");
const okDone = logged.find((l) => l.event === "share-done" && l.outcome === "ok" && l.id === "abcdefghi0");
assert.equal(okDone.bytes, gcs.store.get("hasu-web-reader-share/s/abcdefghi0.mp4").length);
assert.ok(typeof okDone.ms === "number");
const reasons = (event) => logged.filter((l) => l.event === event && l.outcome === "refused").map((l) => `${l.status} ${l.reason}`);
assert.ok(reasons("share-create").includes("404 unknown live"));
assert.ok(reasons("share-create").includes("400 bad JSON"));
assert.ok(reasons("share-create").includes("429 per-caller hourly limit"));
assert.ok(reasons("share-done").includes("409 upload missing"));
assert.ok(reasons("share-done").includes("400 not a video"));
assert.ok(logged.filter((l) => l.outcome === "refused").every((l) => l.severity === "WARNING"));
const notVideo = logged.find((l) => l.reason === "not a video");
assert.equal(notVideo.head, Buffer.from("<html>not a video</html>").subarray(0, 16).toString("hex"));
logged.length = 0;
await invokeBody(shareHandler, { url: "/api/share", headers: { ...site, "x-cloud-trace-context": "abc123/1;o=1", "x-forwarded-for": "192.0.2.77" }, body: goodShare });
assert.equal(logged[0]["logging.googleapis.com/trace"], "projects/p/traces/abc123");

// a failed mux: logged as an ERROR with ffmpeg's message, the caller gets a 502, nothing published
const failLogs = [];
const failGcs = fakeGcs({ "hasu-web-reader-assets/live/fes-20250629/index.json": "{}" });
const failing = createShareHandler({
  assetBucket: "hasu-web-reader-assets",
  shareBucket: "hasu-web-reader-share",
  stagingBucket: "hasu-web-reader-share-staging",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  signUrl: async (req) => `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?sig`,
  gcs: failGcs,
  checkOrigin: () => true,
  takeDailyShare: unlimited,
  muxAudio: async () => {
    throw new Error("ffmpeg: moov atom not found");
  },
  log: (severity, message, fields) => failLogs.push({ severity, message, ...fields }),
});
const fh = (url, body) => invokeBody((req, res) => failing(req, res, url), { url, headers: site, body });
const fc = JSON.parse((await fh("/api/share", { ...goodShare, addAudio: true })).body);
failGcs.store.set(`hasu-web-reader-share-staging/u/${fc.id}.mp4`, "\0\0\0\x18ftypisom video only");
failGcs.store.set(`hasu-web-reader-share-staging/u/${fc.id}.jpg`, "\xff\xd8\xff\xe0jpeg");
assert.equal((await fh(`/api/share/${fc.id}/done`)).status, 502);
const muxFail = failLogs.filter((l) => l.severity === "ERROR");
assert.equal(muxFail.length, 1); // once, by the mux, not again by the handler's catch
assert.equal(muxFail[0].event, "share-mux");
assert.equal(muxFail[0].error, "ffmpeg: moov atom not found");
assert.ok(!failGcs.store.has(`hasu-web-reader-share/s/${fc.id}.json`));
assert.ok(failGcs.store.has(`hasu-web-reader-share-staging/u/${fc.id}.mp4`)); // kept to retry by hand
// any other failure (GCS down, ...): one ERROR from the catch
failGcs.writeJson = async () => {
  throw new Error("GCS write u/x.json: HTTP 503");
};
failLogs.length = 0;
assert.equal((await fh("/api/share", goodShare)).status, 502);
assert.deepEqual(failLogs.map((l) => [l.severity, l.event, l.error]), [["ERROR", "share-create", "GCS write u/x.json: HTTP 503"]]);

// failures in the browser: reported, validated and logged, rate-limited per caller
failLogs.length = 0;
const rep = await fh("/api/share/report", {
  which: "preview", stage: "Rendering 3/8 s…", message: "VideoEncoder error:\nout of memory", live: "fes-20250629", t: 1062, seconds: 8, junk: "x".repeat(100),
});
assert.equal(rep.status, 204);
assert.equal(failLogs[0].severity, "WARNING");
assert.equal(failLogs[0].event, "share-client-failure");
assert.equal(failLogs[0].message, "share-client-failure (preview, Rendering 3/8 s…): VideoEncoder error: out of memory");
assert.equal(failLogs[0].junk, undefined);
assert.equal((await fh("/api/share/report", { message: "" })).status, 400);
assert.equal((await fh("/api/share/report", "{nope")).status, 400);
assert.equal(validateFailureReport({ message: "x".repeat(900), live: "../etc", id: "nope" }).message.length, 500);
assert.equal(validateFailureReport({ message: "m", live: "../etc" }).live, undefined);
const repStatuses = [];
for (let i = 0; i < SHARE_LIMITS.reportsPerHour + 1; i++) {
  repStatuses.push((await invokeBody((req, res) => failing(req, res, "/api/share/report"), {
    url: "/api/share/report", headers: { ...site, "x-forwarded-for": "198.51.100.5" }, body: { message: "m" },
  })).status);
}
assert.equal(repStatuses.at(-1), 429);
assert.equal(repStatuses.filter((s) => s === 204).length, SHARE_LIMITS.reportsPerHour);
// the report needs an allowed origin like the other API routes
assert.equal((await invokeBody(shareHandler, { url: "/api/share/report", headers: { origin: "https://evil.example.com" }, body: { message: "m" } })).status, 403);

// assets still go through the redirects untouched
assert.equal((await invoke(shareHandler, { url: "/3d/a.glb", headers: site })).status, 302);

console.log("All asset-signer tests passed.");
