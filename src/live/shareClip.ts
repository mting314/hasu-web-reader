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
}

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
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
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
  const created = await postJson<{ id: string; url: string; clip: Target; thumb: Target }>("/api/share", {
    ...req,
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
