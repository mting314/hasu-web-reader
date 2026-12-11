/**
 * Share links with a video preview (Discord and other chat apps): the viewer records a short clip of
 * the stage (ShareButton -> LiveViewer's recordPreview), and this uploads it with a thumbnail through
 * the asset signer's share routes (services/asset-signer/share.mjs). The link it returns,
 * `live.html?live=<id>&t=<s>&clip=<id>` on the signer (the viewer's own query plus the clip), carries the og:video tags chat crawlers read and sends people on to the viewer at `t`.
 *
 * Clips go to the public share bucket: once shared, anyone with the link can watch the clip, but the
 * models and the rest of the live stay behind the signer.
 */

const SHARE_BASE = String(import.meta.env.VITE_SHARE_BASE_URL ?? import.meta.env.VITE_ASSET_BASE_URL ?? "").replace(/\/+$/, "");
/** reCAPTCHA Enterprise site key (public, like every page that uses reCAPTCHA): the bot check on creates. */
const RECAPTCHA_SITE_KEY = String(import.meta.env.VITE_RECAPTCHA_SITE_KEY ?? "");

type Grecaptcha = { enterprise: { ready: (cb: () => void) => void; execute: (key: string, opts: { action: string }) => Promise<string> } };
let recaptcha: Promise<Grecaptcha> | null = null;

/**
 * A fresh reCAPTCHA token for one create ("share" action; the signer scores it, share.mjs
 * createRecaptchaVerifier). The script is loaded the first time someone makes a preview, not with the
 * page, and its badge is hidden: the Share popover shows the notice Google asks for instead.
 */
export async function botCheckToken(): Promise<string | undefined> {
  if (!RECAPTCHA_SITE_KEY) return undefined;
  recaptcha ??= new Promise<Grecaptcha>((resolve, reject) => {
    const style = document.createElement("style");
    style.textContent = ".grecaptcha-badge { visibility: hidden; }";
    document.head.appendChild(style);
    const script = document.createElement("script");
    script.src = `https://www.google.com/recaptcha/enterprise.js?render=${encodeURIComponent(RECAPTCHA_SITE_KEY)}`;
    script.async = true;
    script.onload = () => {
      const g = (window as unknown as { grecaptcha?: Grecaptcha }).grecaptcha;
      if (g) g.enterprise.ready(() => resolve(g));
      else reject(new Error("reCAPTCHA didn't load"));
    };
    script.onerror = () => reject(new Error("couldn't load the bot check (reCAPTCHA): is it blocked?"));
    document.head.appendChild(script);
  }).catch((e) => {
    recaptcha = null; // let a later share try again
    throw e;
  });
  // reCAPTCHA's own timeout is 30 s, with a token the signer then refuses: give up sooner, and say why
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("couldn't reach reCAPTCHA (the bot check): check your connection or blockers, then try again")), BOT_CHECK_TIMEOUT_MS),
  );
  const g = await Promise.race([recaptcha, timeout]);
  return Promise.race([g.enterprise.execute(RECAPTCHA_SITE_KEY, { action: "share" }), timeout]);
}

const BOT_CHECK_TIMEOUT_MS = 15_000;

export const botCheckEnabled = (): boolean => RECAPTCHA_SITE_KEY !== "";

/** Requested bitrate: Chromium doubles it, so ~4 Mbit/s, i.e. ~4 MB for 8 s. */
export const PREVIEW_BITRATE = 2_000_000;
export const PREVIEW_LENGTHS = [5, 8, 15] as const;

export function shareSupported(): boolean {
  return SHARE_BASE !== "";
}

export interface PreviewClip {
  blob: Blob;
  mime: string;
  width: number;
  height: number;
}

export interface ShareRequest {
  live: string;
  t: number;
  seconds: number;
  title: string;
  /** How it was filmed (camera, follow, ...), kept with the share so it could be re-rendered later. */
  view: Record<string, unknown>;
  /** The clip is video only (rendered offline): the signer adds the live's audio for [t, t + seconds). */
  addAudio?: boolean;
  /** The cast as in the page's `cast` parameter (wardrobe.ts), so the link opens the same members. */
  cast?: string;
  /** The hidden members as in the page's `hide` parameter (wardrobe.ts), so the link leaves the same slots empty. */
  hide?: string;
  /** The page's `stage=1` and `view` parameters, so the link opens the venue and camera the clip was filmed with. */
  stage?: boolean;
  cameraView?: string;
}

/** The cast the page is showing (wardrobe.writeCast keeps it in the address bar), or undefined. */
export const currentCast = (): string | undefined => new URLSearchParams(window.location.search).get("cast") || undefined;
/** The members the page hides (wardrobe.writeHidden keeps them in the address bar), or undefined. */
export const currentHide = (): string | undefined => new URLSearchParams(window.location.search).get("hide") || undefined;
/** The page's `stage` and `view` parameters (LiveViewer keeps them in the address bar), for a share request. */
export const currentLook = (): { stage?: boolean; cameraView?: string } => {
  const q = new URLSearchParams(window.location.search);
  return { ...(q.get("stage") === "1" ? { stage: true } : {}), ...(q.get("view") ? { cameraView: q.get("view")! } : {}) };
};

/**
 * A JPEG of the clip's first moments for the embed's still: the recorded clip is decoded in a detached
 * <video>, since the stage's WebGL canvas can't be read back after it's shown (no preserveDrawingBuffer).
 */
export async function makeThumbnail(blob: Blob): Promise<{ jpeg: Blob; width: number; height: number }> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("couldn't read the clip for its thumbnail")), 10_000);
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error("couldn't read the clip for its thumbnail"));
      };
      video.onloadeddata = () => {
        // a moment in, past a fade from the previous frame; a WebM without an index may refuse to seek,
        // in which case the first frame does
        video.onseeked = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
        } catch {
          clearTimeout(timer);
          resolve();
        }
        setTimeout(() => {
          clearTimeout(timer);
          resolve();
        }, 2000);
      };
      video.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")!.drawImage(video, 0, 0);
    const jpeg = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (!jpeg) throw new Error("couldn't encode the thumbnail");
    // the encoder's size (even numbers) rather than the canvas's: the embed's og:video:width/height
    return { jpeg, width: video.videoWidth, height: video.videoHeight };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function postJson<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${SHARE_BASE}${path}`, {
    method: "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  // the signer logged its refusal already (reportShareFailure skips these)
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { fromSigner: true });
  return data as T;
}

/**
 * Tell the signer a preview failed on this side (rendering, encoding, the upload to the bucket, the bot
 * check, the network), so it shows up in its logs beside the server's own failures. Fire and forget.
 */
export function reportShareFailure(report: {
  which: "replay" | "preview";
  stage?: string | null;
  error: unknown;
  live: string;
  t: number;
  seconds?: number;
}): void {
  if (!shareSupported() || (report.error as { fromSigner?: boolean })?.fromSigner) return;
  const e = report.error;
  const message = e instanceof Error ? `${e.name === "Error" ? "" : `${e.name}: `}${e.message}` : String(e);
  fetch(`${SHARE_BASE}/api/share/report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ which: report.which, stage: report.stage ?? undefined, message, live: report.live, t: report.t, seconds: report.seconds }),
    keepalive: true,
  }).catch(() => {});
}

async function put(target: { url: string; headers: Record<string, string> }, blob: Blob) {
  const res = await fetch(target.url, { method: "PUT", headers: target.headers, body: blob });
  if (!res.ok) throw new Error(`upload failed (HTTP ${res.status})`);
}

/** Upload a recorded preview; resolves to the share link. */
export async function uploadShare(req: ShareRequest, clip: PreviewClip, onStage?: (stage: string) => void): Promise<string> {
  onStage?.("Preparing…");
  const t0 = performance.now();
  const thumb = await makeThumbnail(clip.blob);
  const tThumb = performance.now();
  // the upload is signed for one exact type: "video/mp4;codecs=avc1,..." -> "video/mp4"
  const mime = clip.mime.split(";")[0].trim();
  type Target = { url: string; headers: Record<string, string> };
  // tokens expire after two minutes, so it's fetched right before the create, not ahead of the render
  if (botCheckEnabled()) onStage?.("Checking you're not a bot…");
  const captcha = await botCheckToken();
  const created = await postJson<{ id: string; url: string; clip: Target; thumb: Target }>("/api/share", {
    ...req,
    captcha,
    mime,
    bytes: clip.blob.size,
    width: thumb.width || clip.width,
    height: thumb.height || clip.height,
  });
  const tCreate = performance.now();
  onStage?.(`Uploading ${(clip.blob.size / 1e6).toFixed(1)} MB…`);
  await Promise.all([put(created.clip, clip.blob), put(created.thumb, thumb.jpeg)]);
  const tUpload = performance.now();
  onStage?.("Finishing…");
  const done = await postJson<{ url: string }>(`/api/share/${created.id}/done`);
  const ms = (a: number, b: number) => Math.round(b - a);
  console.info(
    "[share] uploaded",
    JSON.stringify({
      thumbnailMs: ms(t0, tThumb), createMs: ms(tThumb, tCreate), uploadMs: ms(tCreate, tUpload),
      finishMs: ms(tUpload, performance.now()), mb: +(clip.blob.size / 1e6).toFixed(2),
    }),
  );
  return done.url;
}
