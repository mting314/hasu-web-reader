import assert from "node:assert/strict";
import {
  checkRequestOrigin,
  createSignerHandler,
  encodeGcsPath,
  extractAuthAndPathname,
  prepareV4SignInput,
  validateObjectPath,
  verifyDevKey,
  parseVersion,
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

const seen = [];
const stable = createSignerHandler({
  signUrl: async (req) => {
    seen.push(req);
    return `https://storage.googleapis.com/${req.bucket}/${req.objectKey}?d=${req.now?.toISOString() ?? "now"}&v=${req.extraQuery?.[0]?.[1] ?? ""}`;
  },
});
const sv1 = await invoke(stable, { url: "/live/x/index.json?v=aaaa1111", headers: { origin: "https://mting314.github.io" } });
const sv1b = await invoke(stable, { url: "/live/x/index.json?v=aaaa1111", headers: { origin: "https://mting314.github.io" } });
assert.equal(sv1.headers.location, sv1b.headers.location);
assert.equal(seen.length, 1);
assert.equal(seen[0].expiresSec, 604800);
assert.deepEqual(seen[0].extraQuery, [["v", "aaaa1111"]]);
assert.equal(seen[0].now.getTime(), stableWindow(Date.now()).start);
const maxAge = Number(/max-age=(\d+)/.exec(sv1.headers["cache-control"])[1]);
const linkLeft = (stableWindow(Date.now()).start + 604800_000 - Date.now()) / 1000;
assert.ok(maxAge <= 86400 && maxAge <= linkLeft - 3600 + 1 && maxAge > 0, `302 max-age ${maxAge}`);
const unv = await invoke(stable, { url: "/live/x/other.json", headers: { origin: "https://mting314.github.io" } });
assert.equal(unv.headers["cache-control"], "private, max-age=900");
assert.equal(seen[1].now, undefined); // unversioned: signed as of now, default (1 h) expiry

console.log("All asset-signer tests passed.");
