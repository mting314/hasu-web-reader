import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { Readable } from "node:stream";
import {
  SESSION_COOKIE,
  createGoogleKeys,
  parseAllowlist,
  parseCookies,
  readSession,
  signSession,
  verifyGoogleIdToken,
} from "./auth.mjs";
import { browserOf, countLiveOpens, createAdminHandler, dayRange, summarizeShareLogs } from "./server.mjs";

const NOW = Date.UTC(2026, 11, 10, 12);
const clock = () => NOW;
const CLIENT_ID = "123-abc.apps.googleusercontent.com";
const allowlist = parseAllowlist(" Me@Example.com, other@example.com ,");
assert.deepEqual([...allowlist], ["me@example.com", "other@example.com"]);

// ---- ID tokens: a fake Google key pair and JWKS ----
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
let jwksFetches = 0;
const getKey = createGoogleKeys({
  clock,
  fetchImpl: async () => {
    jwksFetches++;
    return { ok: true, headers: new Headers({ "cache-control": "public, max-age=20000" }), json: async () => ({ keys: [jwk] }) };
  },
});
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(over = {}, { kid = "k1", alg = "RS256", key = privateKey } = {}) {
  const claims = {
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    sub: "1",
    email: "me@example.com",
    email_verified: true,
    iat: NOW / 1000 - 10,
    exp: NOW / 1000 + 3600,
    ...over,
  };
  const head = `${b64({ alg, kid, typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${sign("RSA-SHA256", Buffer.from(head), key).toString("base64url")}`;
}
const check = (token) => verifyGoogleIdToken(token, { clientId: CLIENT_ID, allowlist, getKey, clock });

assert.equal(await check(idToken()), "me@example.com");
assert.equal(await check(idToken({ email: "OTHER@example.com" })), "other@example.com");
await assert.rejects(check(idToken({ email: "intruder@example.com" })), /not allowed/);
await assert.rejects(check(idToken({ aud: "someone-elses-client" })), /audience/);
await assert.rejects(check(idToken({ iss: "https://evil.example.com" })), /issuer/);
await assert.rejects(check(idToken({ exp: NOW / 1000 - 3600 })), /expired/);
await assert.rejects(check(idToken({ email_verified: false })), /verified/);
await assert.rejects(check(idToken({}, { alg: "HS256" })), /alg/);
const { privateKey: otherKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
await assert.rejects(check(idToken({}, { key: otherKey })), /signature/);
// a signed token whose payload was edited afterwards
const [h, , sig] = idToken().split(".");
await assert.rejects(check(`${h}.${b64({ email: "intruder@example.com", aud: CLIENT_ID })}.${sig}`), /signature/);
await assert.rejects(check("nope"), /JWT/);
const before = jwksFetches;
await assert.rejects(check(idToken({}, { kid: "rotated" })), /unknown key/); // refetched once for it
assert.equal(jwksFetches, before + 1);

// ---- sessions ----
const SECRET = "s".repeat(40);
const cookie = signSession("me@example.com", SECRET, { clock });
assert.equal(readSession(cookie, SECRET, allowlist, { clock }), "me@example.com");
assert.equal(readSession(cookie, "t".repeat(40), allowlist, { clock }), null); // another secret
assert.equal(readSession(cookie, SECRET, parseAllowlist("other@example.com"), { clock }), null); // taken off the list
assert.equal(readSession(cookie, SECRET, allowlist, { clock: () => NOW + 8 * 86_400_000 }), null); // expired
const [body, mac] = cookie.split(".");
const forged = Buffer.from(JSON.stringify({ email: "other@example.com", exp: NOW / 1000 + 999 })).toString("base64url");
assert.equal(readSession(`${forged}.${mac}`, SECRET, allowlist, { clock }), null);
assert.equal(readSession(`${body}.`, SECRET, allowlist, { clock }), null);
assert.deepEqual(parseCookies("a=1; hasu_admin=x.y; b=2"), { a: "1", hasu_admin: "x.y", b: "2" });

// ---- log summaries ----
assert.deepEqual(dayRange(3, NOW), ["2026-12-08", "2026-12-09", "2026-12-10"]);
const shareLog = (ts, p) => ({ timestamp: ts, jsonPayload: p });
const sum = summarizeShareLogs(
  [
    shareLog("2026-12-10T01:00:00Z", { event: "share-create", outcome: "ok", score: 0.9 }),
    shareLog("2026-12-10T01:00:05Z", { event: "share-done", outcome: "ok", ms: 4000, muxMs: 900, bytes: 3e6 }),
    shareLog("2026-12-10T02:00:00Z", { event: "share-create", outcome: "refused", reason: "bot check: looks automated", score: 0.1 }),
    shareLog("2026-12-09T02:00:00Z", { event: "share-done", outcome: "refused", reason: "not a video" }),
    shareLog("2026-12-09T03:00:00Z", { event: "share-mux", outcome: "failed" }),
    shareLog("2026-12-09T04:00:00Z", { event: "share-client-failure", stage: "Uploading 3.2 MB…", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1" }),
    shareLog("2026-11-01T04:00:00Z", { event: "share-create", outcome: "ok" }), // outside the window
  ],
  2,
  NOW
);
assert.deepEqual(sum.days, [
  { day: "2026-12-09", created: 0, published: 0, refused: 1, failed: 1, clientFailures: 1 },
  { day: "2026-12-10", created: 1, published: 1, refused: 1, failed: 0, clientFailures: 0 },
]);
assert.deepEqual(sum.refusals, { "create: bot check": 1, "done: not a video": 1 });
assert.deepEqual(sum.clientStages, { "Uploading …": 1 });
assert.deepEqual(sum.clientBrowsers, { "Safari · iOS": 1 });
assert.equal(sum.scores[9], 1);
assert.equal(sum.scores[1], 1);
assert.deepEqual(sum.medians, { doneMs: 4000, muxMs: 900, bytes: 3e6 });
assert.equal(browserOf("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36"), "Chrome · Android");

const req = (ts, live, referer) => ({ timestamp: ts, httpRequest: { requestUrl: `https://x.run.app/live/${live}/index.json?v=1`, referer } });
const opens = countLiveOpens(
  [
    req("2026-12-10T01:00:00Z", "fes-20250629", "https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629"),
    req("2026-12-10T02:00:00Z", "fes-20250629", "https://mting314.github.io/"),
    req("2026-12-09T02:00:00Z", "wm-20251124", "https://mting314.github.io/"),
    req("2026-12-10T03:00:00Z", "fes-20250629", "http://localhost:5242/live.html"), // dev traffic: counted by site only
  ],
  2,
  NOW
);
assert.deepEqual(opens.lives, { "fes-20250629": 2, "wm-20251124": 1 });
assert.deepEqual(opens.sites, { "mting314.github.io": 3, "local dev (localhost)": 1 });
assert.deepEqual(opens.days.map((d) => d.opens), [1, 2]);

// ---- the handler ----
function fakeGcs(objects = {}) {
  const store = new Map(Object.entries(objects));
  return {
    store,
    async list(bucket, prefix) {
      return [...store.keys()]
        .filter((k) => k.startsWith(`${bucket}/${prefix}`) && k.endsWith(".json"))
        .map((k, i) => ({ name: k.slice(bucket.length + 1), timeCreated: `2026-12-0${i + 1}T00:00:00Z`, updated: `u${i}` }));
    },
    async readJson(bucket, key) {
      const v = store.get(`${bucket}/${key}`);
      return v ? JSON.parse(v) : null;
    },
    async writeJson(bucket, key, value, cacheControl) {
      store.set(`${bucket}/${key}`, JSON.stringify(value));
      store.set(`${bucket}/${key}#cache`, cacheControl);
    },
    async remove(bucket, key) {
      store.delete(`${bucket}/${key}`);
    },
  };
}
const ready = { status: "ready", live: "fes-20250629", t: 1062.4, seconds: 8, mime: "video/mp4", title: "撫子祭 · 17:42", cast: "301g1", created: "2026-12-01T00:00:00Z" };
const gcs = fakeGcs({
  "share/s/aaaaaaaaa1.json": JSON.stringify(ready),
  "share/s/aaaaaaaaa1.mp4": "video",
  "share/s/aaaaaaaaa1.jpg": "jpeg",
  "share/s/bbbbbbbbb2.json": JSON.stringify({ ...ready, title: "two" }),
  "staging/u/aaaaaaaaa1.json": "{}",
});
const handler = createAdminHandler({
  project: "p",
  clientId: CLIENT_ID,
  allowlist,
  sessionSecret: SECRET,
  shareBucket: "share",
  stagingBucket: "staging",
  sharePageBase: "https://signer.run.app",
  siteUrl: "https://mting314.github.io/hasu-web-reader/",
  gcs,
  logEntries: async () => [],
  series: async () => [],
  shareQuota: async () => 12,
  getKey,
  clock,
});

function invoke({ method = "GET", url = "/", headers = {}, body } = {}) {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  Object.assign(r, { method, url, headers: { host: "admin.run.app", ...headers } });
  let status = 200;
  let hdrs = {};
  let out = "";
  const res = {
    headersSent: false,
    writeHead(code, h2 = {}) {
      status = code;
      hdrs = Object.fromEntries(Object.entries(h2).map(([k, v]) => [k.toLowerCase(), String(v)]));
      this.headersSent = true;
    },
    end(chunk = "") {
      out += chunk;
    },
  };
  return handler(r, res).then(() => ({ status, headers: hdrs, body: out, json: () => JSON.parse(out) }));
}
const json = { "content-type": "application/json" };

// the page is public (it's only the sign-in), with a strict CSP and the client id filled in
const page = await invoke({ url: "/" });
assert.equal(page.status, 200);
assert.ok(page.body.includes(`data-client-id="${CLIENT_ID}"`));
assert.ok(page.body.includes('data-dev-login=""'));
assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");

// everything under /api needs a session
for (const url of ["/api/me", "/api/overview", "/api/shares", "/api/events"]) assert.equal((await invoke({ url })).status, 401, url);
assert.equal((await invoke({ method: "POST", url: "/api/shares/aaaaaaaaa1/takedown", headers: json, body: {} })).status, 401);

// sign-in: a good token for an allowed address sets a Secure, HttpOnly, SameSite=Strict cookie
const bad = await invoke({ method: "POST", url: "/auth/google", headers: json, body: { credential: idToken({ email: "intruder@example.com" }) } });
assert.equal(bad.status, 403);
assert.equal(bad.headers["set-cookie"], undefined);
assert.equal((await invoke({ method: "POST", url: "/auth/google", headers: { ...json, origin: "https://evil.example.com" }, body: { credential: idToken() } })).status, 403);
assert.equal((await invoke({ method: "POST", url: "/auth/google", headers: { "content-type": "text/plain" }, body: { credential: idToken() } })).status, 403);
const good = await invoke({ method: "POST", url: "/auth/google", headers: { ...json, origin: "https://admin.run.app" }, body: { credential: idToken() } });
assert.equal(good.status, 200);
const setCookie = good.headers["set-cookie"];
for (const attr of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) assert.ok(setCookie.includes(attr), attr);
const session = { cookie: setCookie.split(";")[0] };
assert.ok(session.cookie.startsWith(`${SESSION_COOKIE}=`));
// the dev sign-in doesn't exist unless enabled, and never off localhost
assert.equal((await invoke({ method: "POST", url: "/auth/dev", headers: json, body: {} })).status, 404);

const me = await invoke({ url: "/api/me", headers: session });
assert.equal(me.json().email, "me@example.com");
const ov = (await invoke({ url: "/api/overview?days=2", headers: session })).json();
assert.deepEqual(ov.quota, { used: 12, cap: 300 });
assert.equal(ov.shares.days.length, 2);

// the gallery: newest first, with public clip URLs and the share / viewer links (cast kept)
const list = (await invoke({ url: "/api/shares", headers: session })).json();
assert.deepEqual(list.items.map((s) => s.id), ["bbbbbbbbb2", "aaaaaaaaa1"]);
const a = list.items[1];
assert.equal(a.clipUrl, "https://storage.googleapis.com/share/s/aaaaaaaaa1.mp4");
assert.equal(a.shareUrl, "https://signer.run.app/live.html?live=fes-20250629&t=1062&cast=301g1&clip=aaaaaaaaa1");
assert.equal(a.viewerUrl, "https://mting314.github.io/hasu-web-reader/live.html?live=fes-20250629&t=1062&cast=301g1");

// takedowns: JSON from our origin only, then delete-share.sh's tombstone
assert.equal((await invoke({ method: "POST", url: "/api/shares/aaaaaaaaa1/takedown", headers: { ...session, "content-type": "text/plain" }, body: "{}" })).status, 403);
assert.equal((await invoke({ method: "POST", url: "/api/shares/aaaaaaaaa1/takedown", headers: { ...session, ...json, origin: "https://evil.example.com" }, body: {} })).status, 403);
assert.equal((await invoke({ method: "POST", url: "/api/shares/zzzzzzzzz9/takedown", headers: { ...session, ...json }, body: {} })).status, 404);
const td = await invoke({ method: "POST", url: "/api/shares/aaaaaaaaa1/takedown", headers: { ...session, ...json, origin: "https://admin.run.app" }, body: { reason: "test" } });
assert.equal(td.status, 200);
assert.ok(!gcs.store.has("share/s/aaaaaaaaa1.mp4") && !gcs.store.has("share/s/aaaaaaaaa1.jpg") && !gcs.store.has("staging/u/aaaaaaaaa1.json"));
const tomb = JSON.parse(gcs.store.get("share/s/aaaaaaaaa1.json"));
assert.equal(tomb.status, "removed");
assert.equal(tomb.reason, "test");
assert.equal(tomb.removedBy, "me@example.com");
assert.equal(tomb.live, "fes-20250629");
assert.equal(gcs.store.get("share/s/aaaaaaaaa1.json#cache"), "no-cache");
const after = (await invoke({ url: "/api/shares", headers: session })).json().items.find((s) => s.id === "aaaaaaaaa1");
assert.equal(after.status, "removed");
assert.equal(after.clipUrl, null);

// sign-out clears the cookie
const out = await invoke({ method: "POST", url: "/auth/logout", headers: { ...session, ...json }, body: {} });
assert.match(out.headers["set-cookie"], /Max-Age=0/);

console.log("All hasu-admin tests passed.");
