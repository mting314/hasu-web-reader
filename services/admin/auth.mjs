// Sign in with Google for the admin site: the page gets an ID token from Google Identity Services, the
// server checks it (signature against Google's keys, audience, issuer, expiry, a verified email on the
// allowlist) and sets its own signed session cookie. No Google client library: node:crypto verifies
// RS256 against the JWKs directly.
import { createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify } from "node:crypto";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
export const SESSION_COOKIE = "hasu_admin";
export const SESSION_SECONDS = 7 * 24 * 3600;

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const unb64url = (s) => Buffer.from(s, "base64url");

/** "a@x.com, B@y.com" -> Set of lowercase addresses. */
export function parseAllowlist(csv) {
  return new Set(
    String(csv || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/** Google's signing keys, cached for as long as its Cache-Control says (they rotate every few days). */
export function createGoogleKeys({ fetchImpl = globalThis.fetch, clock = () => Date.now(), url = GOOGLE_JWKS_URL } = {}) {
  let keys = new Map();
  let until = 0;
  let inflight = null;
  async function refresh() {
    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`Google keys: HTTP ${res.status}`);
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1] || 3600);
    const { keys: jwks } = await res.json();
    keys = new Map(jwks.map((k) => [k.kid, createPublicKey({ key: k, format: "jwk" })]));
    until = clock() + Math.min(maxAge, 24 * 3600) * 1000;
  }
  return async function key(kid) {
    // an unknown kid may be a key Google just rotated in: refetch once
    if (clock() >= until || !keys.has(kid)) {
      inflight ??= refresh().finally(() => (inflight = null));
      await inflight;
    }
    return keys.get(kid) || null;
  };
}

/**
 * Check a Google ID token. Resolves to the lowercase email if it's valid, for `clientId`, verified and
 * on the allowlist; otherwise throws with the reason (logged, not shown).
 */
export async function verifyGoogleIdToken(token, { clientId, allowlist, getKey, clock = () => Date.now() }) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("not a JWT");
  const header = JSON.parse(unb64url(parts[0]));
  const claims = JSON.parse(unb64url(parts[1]));
  if (header.alg !== "RS256") throw new Error(`alg ${header.alg}`);
  const key = await getKey(header.kid);
  if (!key) throw new Error(`unknown key ${header.kid}`);
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!cryptoVerify("RSA-SHA256", signed, key, unb64url(parts[2]))) throw new Error("bad signature");
  const now = clock() / 1000;
  if (!GOOGLE_ISSUERS.has(claims.iss)) throw new Error(`issuer ${claims.iss}`);
  if (!clientId || claims.aud !== clientId) throw new Error("wrong audience");
  if (!(claims.exp > now - 60)) throw new Error("expired");
  if (claims.iat > now + 300) throw new Error("issued in the future");
  if (claims.email_verified !== true) throw new Error("email not verified");
  const email = String(claims.email || "").toLowerCase();
  if (!allowlist.has(email)) throw new Error(`not allowed: ${email}`);
  return email;
}

/** The session cookie's value: base64url JSON {email, exp} and its HMAC-SHA256. */
export function signSession(email, secret, { clock = () => Date.now(), seconds = SESSION_SECONDS } = {}) {
  const body = b64url(JSON.stringify({ email, exp: Math.floor(clock() / 1000) + seconds }));
  return `${body}.${b64url(createHmac("sha256", secret).update(body).digest())}`;
}

/** The session's email if the cookie is ours, unexpired and its email is still on the allowlist; else null. */
export function readSession(value, secret, allowlist, { clock = () => Date.now() } = {}) {
  const [body, mac] = String(value || "").split(".");
  if (!body || !mac || !secret) return null;
  const want = createHmac("sha256", secret).update(body).digest();
  const got = unb64url(mac);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let s;
  try {
    s = JSON.parse(unb64url(body));
  } catch {
    return null;
  }
  if (!(s.exp > clock() / 1000)) return null;
  // taking an address off ALLOWED_EMAILS ends its sessions at the next deploy, no cookie list needed
  return allowlist.has(s.email) ? s.email : null;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(value, { secure = true, maxAge = SESSION_SECONDS } = {}) {
  return [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
