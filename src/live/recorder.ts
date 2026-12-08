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
 * MP4 first (plays on phones and in QuickTime), then WebM. avc3 before avc1: avc3 carries the codec
 * description in the stream, so the clip survives a canvas resize (window resized while recording),
 * which breaks an avc1 recording in Chrome.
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

  constructor(canvas: HTMLCanvasElement, audio: HTMLAudioElement | null, fps = 60) {
    const stream = canvas.captureStream(fps);
    const audioTracks = (audio as CapturableAudio | null)?.captureStream?.().getAudioTracks() ?? [];
    for (const t of audioTracks) stream.addTrack(t);
    this.hasAudio = audioTracks.length > 0;
    const mimeType = MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
    // Chromium's H.264 comes out at about twice the requested rate (measured on a 1408x1320 stage:
    // 4 -> 8, 12 -> 24 Mbit/s), so this gives ~12 Mbit/s (~90 MB a minute): clean for fast choreo
    this.recorder = new MediaRecorder(stream, { mimeType: mimeType || undefined, videoBitsPerSecond: 6_000_000 });
    this.mimeType = this.recorder.mimeType || mimeType || "video/webm";
    this.recorder.onerror = (e) => {
      this.error = (e as Event & { error?: DOMException }).error?.message ?? "encoder error";
    };
    this.recorder.ondataavailable = (e) => {
      if (e.data.size) this.chunks.push(e.data);
    };
    this.done = new Promise((resolve) => {
      this.recorder.onstop = () => {
        for (const t of stream.getTracks()) t.stop();
        resolve(new Blob(this.chunks, { type: this.mimeType }));
      };
    });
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
