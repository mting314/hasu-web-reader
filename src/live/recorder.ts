/**
 * Practice-clip recording for the choreo viewer: the stage canvas as it is drawn plus the live's
 * audio, through the browser's MediaRecorder (canvas.captureStream + audio.captureStream). It records
 * in real time, so what you see is what you get: slow-mo, mirror, split view and fan cam included,
 * and frames the GPU drops are dropped from the clip too. The DOM overlays (minimap, move cues,
 * labels) aren't part of the canvas and aren't recorded.
 *
 * audio.captureStream (Chrome, Edge) taps the element before its volume and mute, so the clip has
 * sound even with the viewer muted. Firefox only has mozCaptureStream, which silences the page's own
 * playback while it records, and Safari has neither, so there clips are video only. The audio must be
 * CORS-enabled (crossOrigin="anonymous"), or the captured track is silent.
 */

/**
 * MP4 first, then WebM. avc3 before avc1: avc3 repeats the codec description in the stream, so the
 * clip survives a canvas resize mid-recording (window resized, DevTools docked, moved to another
 * screen). An avc1 recording in Chrome keeps the first size in its header and the frames after a
 * resize decode as garbage (measured: 262 decode errors in a 6 s test clip; avc3 and VP9 had none).
 * But QuickTime / AVFoundation won't play avc3 in an MP4 (audio only), so a clip whose canvas never
 * changed size is relabelled avc1 on save (see quickTimeTag); its stream is valid avc1 as it is.
 */
const MIME_TYPES = [
  "video/mp4;codecs=avc3.640028,mp4a.40.2",
  "video/mp4;codecs=avc1.640028,mp4a.40.2",
  "video/mp4;codecs=avc1,mp4a",
  "video/mp4",
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

type CapturableAudio = HTMLAudioElement & { captureStream?: () => MediaStream };

export function recordingSupported(): boolean {
  return typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function";
}

export class ClipRecorder {
  private recorder: MediaRecorder;
  private chunks: Blob[] = [];
  private done: Promise<Blob>;
  readonly mimeType: string;
  readonly hasAudio: boolean;
  /** Set when the browser reported an error; it then stops the recorder by itself (state "inactive"). */
  error: string | null = null;
  /** Seconds actually recorded (excludes time spent paused). */
  private recorded = 0;
  private resumedAt: number | null = null;
  /** The canvas changed size while recording (its width/height attributes): window resized, a quality preset changed. */
  resized = false;
  /** Set on save when the MP4's H.264 entry was relabelled avc3 -> avc1 (quickTimeTag). */
  private relabelled = false;
  private sizeWatch: MutationObserver | null = null;

  /**
   * videoBitsPerSecond: Chromium's H.264 comes out at about twice the requested rate (measured on a
   * 1408x1320 stage: 4 -> 8, 12 -> 24 Mbit/s), so the default gives ~12 Mbit/s (~90 MB a minute): clean
   * for fast choreo. Share previews ask for less, to stay a few MB (shareClip.ts).
   */
  constructor(canvas: HTMLCanvasElement, audio: HTMLAudioElement | null, fps = 60, videoBitsPerSecond = 6_000_000) {
    const stream = canvas.captureStream(fps);
    const audioTracks = (audio as CapturableAudio | null)?.captureStream?.().getAudioTracks() ?? [];
    for (const t of audioTracks) stream.addTrack(t);
    this.hasAudio = audioTracks.length > 0;
    const mimeType = MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
    this.recorder = new MediaRecorder(stream, { mimeType: mimeType || undefined, videoBitsPerSecond });
    this.mimeType = this.recorder.mimeType || mimeType || "video/webm";
    // watch the size only once the recorder exists (its constructor can throw, and the canvas outlives us)
    const size = `${canvas.width}x${canvas.height}`;
    this.sizeWatch = new MutationObserver(() => {
      if (`${canvas.width}x${canvas.height}` !== size) this.resized = true;
    });
    this.sizeWatch.observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });
    this.recorder.onerror = (e) => {
      this.error = (e as Event & { error?: DOMException }).error?.message ?? "encoder error";
    };
    this.recorder.ondataavailable = (e) => {
      if (e.data.size) this.chunks.push(e.data);
    };
    this.done = new Promise((resolve) => {
      this.recorder.onstop = () => {
        for (const t of stream.getTracks()) t.stop();
        this.sizeWatch?.disconnect();
        const blob = new Blob(this.chunks, { type: this.mimeType });
        if (this.resized || !/avc3/.test(this.mimeType)) return resolve(blob);
        // a failed read just saves the clip as recorded
        quickTimeTag(blob).then(
          (patched) => {
            this.relabelled = patched !== null;
            resolve(patched ?? blob);
          },
          () => resolve(blob),
        );
      };
    });
  }

  /**
   * What's wrong with the saved clip, if anything, for the "Saved" note (read after stop()): an avc3
   * MP4 that couldn't be relabelled won't play in QuickTime, and an avc1 one (a browser without avc3)
   * whose canvas changed size has broken frames after the change.
   */
  get problem(): string | null {
    if (this.extension !== "mp4") return null;
    if (/avc3/.test(this.mimeType)) {
      if (this.relabelled) return null;
      return this.resized
        ? "The canvas changed size while recording (window resized or quality changed), so it plays in Chrome and VLC but not QuickTime"
        : "It plays in Chrome and VLC but not QuickTime (the MP4 couldn't be relabelled)";
    }
    return this.resized ? "The canvas changed size while recording, so the video after that point may be broken" : null;
  }

  get extension(): string {
    return this.mimeType.startsWith("video/mp4") ? "mp4" : "webm";
  }

  get state(): RecordingState {
    return this.recorder.state;
  }

  get seconds(): number {
    return this.recorded + (this.resumedAt === null ? 0 : (performance.now() - this.resumedAt) / 1000);
  }

  start() {
    this.recorder.start(1000);
    this.resumedAt = performance.now();
  }

  /** Follow the viewer's play/pause, so a paused viewer doesn't fill the clip with a still frame. */
  setPaused(paused: boolean) {
    if (paused && this.recorder.state === "recording") {
      this.recorder.pause();
      this.recorded = this.seconds;
      this.resumedAt = null;
    } else if (!paused && this.recorder.state === "paused") {
      this.recorder.resume();
      this.resumedAt = performance.now();
    }
  }

  stop(): Promise<Blob> {
    if (this.recorder.state !== "inactive") this.recorder.stop();
    return this.done;
  }
}

/**
 * Relabel an MP4's H.264 sample entry from avc3 to avc1: walk moov > trak > mdia > minf > stbl > stsd
 * in the file's head (Chrome writes the moov first, under 1 KB) and change the 4-byte type of the
 * video track's entry, whichever track comes first. Chrome fills the avcC box either way, so with no
 * resize the stream is valid avc1. Returns null if there was no avc3 entry to change.
 */
export async function quickTimeTag(blob: Blob): Promise<Blob | null> {
  const HEAD = 64 * 1024;
  const head = new Uint8Array(await blob.slice(0, HEAD).arrayBuffer());
  const view = new DataView(head.buffer);
  const type = (at: number) => String.fromCharCode(...head.subarray(at, at + 4));
  const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
  let found = -1;
  const walk = (start: number, end: number) => {
    for (let at = start; at + 8 <= end && found < 0; ) {
      const size = view.getUint32(at);
      const t = type(at + 4);
      const boxEnd = size === 0 ? end : at + size;
      if (size !== 0 && size < 8) return; // 64-bit sizes and garbage: Chrome's header uses neither
      if (CONTAINERS.has(t)) walk(at + 8, Math.min(boxEnd, end));
      // stsd: full-box header (4), entry count (4), then entries of (size, type)
      else if (t === "stsd" && at + 24 <= end && type(at + 20) === "avc3") found = at + 20;
      at = boxEnd;
    }
  };
  walk(0, head.length);
  if (found < 0) return null;
  head.set([..."avc1"].map((c) => c.charCodeAt(0)), found);
  return new Blob([head, blob.slice(HEAD)], { type: blob.type.replace("avc3", "avc1") });
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
