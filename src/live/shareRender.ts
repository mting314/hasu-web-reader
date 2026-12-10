/**
 * A share preview rendered offline: the stage is posed and drawn frame by frame for each clip time
 * (LiveStage.update(t) is a pure function of t) and encoded with WebCodecs through Mediabunny, so a
 * clip takes as long as the GPU needs rather than its own length. The clip is video only: the signer
 * adds the live's audio for that stretch (share.mjs, `addAudio`).
 *
 * The viewer doesn't show the render: freezeFrame covers the stage with the frame at the share time.
 *
 * GPU load: frames are paced by requestAnimationFrame. Each display frame renders as many clip
 * frames as fit in FRAME_BUDGET_MS and always at least one, so a slow device renders one per display
 * frame, i.e. no more than playing the live, and a fast one finishes sooner. Each frame is copied
 * into a canvas of at most MAX_EDGE px before encoding, which keeps the encoder and the file small.
 */
import type { LiveStage } from "./LiveStage";

const MAX_EDGE = 1280;
const FPS = 30;
/** Clip frames rendered per display frame stop once this much of it is used (60 Hz = 16.7 ms). */
const FRAME_BUDGET_MS = 10;
const BITRATE = 2_500_000;

export interface RenderStats {
  frames: number;
  /** Frames drawn before the clip (not encoded) so the camera starts settled. */
  prerollFrames: number;
  totalMs: number;
  /** Clip seconds per wall second: 2 = twice as fast as real time. */
  speed: number;
  /** Pose + render + copy per clip frame, main thread (the GPU finishes inside the copy). */
  frameMs: { avg: number; p95: number; max: number };
  /** Clip frames drawn per display frame, on average. */
  perDisplayFrame: number;
  /** Time spent waiting for motion or models mid-clip. */
  waitedMs: number;
  /** Waiting on the encoder (Mediabunny's add: backpressure and its own work), per frame. */
  encodeWaitMs: number;
  /** Wall time between display frames (the page's other work, vsync), on average. */
  displayFrameMs: number;
  width: number;
  height: number;
  codec: string;
}

export interface RenderedClip {
  blob: Blob;
  width: number;
  height: number;
  stats: RenderStats;
}

/** Whether this browser can encode an H.264 MP4 with WebCodecs (else the viewer records in real time). */
export async function offlineRenderSupported(): Promise<boolean> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return false;
  try {
    const { canEncodeVideo } = await import("mediabunny");
    return await canEncodeVideo("avc", { width: 1280, height: 720, bitrate: BITRATE });
  } catch {
    return false;
  }
}

const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));

/**
 * Hide the render: draw live time t once more and lay a copy of it over the stage canvas, so the
 * viewer shows that still frame while renderClip draws the clip's frames underneath (instead of the
 * view racing through the stretch). Call remove() once the stage is back at t (after a frame).
 */
export function freezeFrame(stage: LiveStage, t: number): { remove: () => Promise<void> } {
  const src = stage.renderer.domElement;
  stage.update(t); // the drawing buffer isn't kept between frames: draw one to copy, now
  const cover = document.createElement("canvas");
  cover.width = src.width;
  cover.height = src.height;
  cover.getContext("2d")!.drawImage(src, 0, 0);
  Object.assign(cover.style, { position: "absolute", inset: "0", width: "100%", height: "100%", pointerEvents: "none" });
  src.after(cover); // inside the stage's container, under the camera buttons and minimap
  return {
    remove: async () => {
      // two frames: the render loop has redrawn t by then, so nothing flashes
      await nextFrame();
      await nextFrame();
      cover.remove();
    },
  };
}

/**
 * Render [from, from + seconds) of stage time (motion time: the viewer adds its audio offset) and
 * encode it. ready(t) says whether motion and models for t are loaded; mid-clip it waits for them.
 */
export async function renderClip(
  stage: LiveStage,
  opts: {
    from: number;
    seconds: number;
    /**
     * Seconds drawn before `from` and not encoded, so a camera that eases (the On air timeline
     * cameras' SmoothDamp, which snaps after a jump; follow and fan cam) starts the clip settled, as it
     * would be in playback, instead of snapping on its first frame.
     */
    preroll?: number;
    ready: (t: number) => boolean;
    onProgress?: (done: number) => void;
    cancelled?: () => boolean;
  },
): Promise<RenderedClip> {
  const { Output, Mp4OutputFormat, BufferTarget, CanvasSource } = await import("mediabunny");
  const src = stage.renderer.domElement;
  const scale = Math.min(1, MAX_EDGE / Math.max(src.width, src.height));
  // H.264 wants even dimensions
  const width = Math.max(2, Math.floor((src.width * scale) / 2) * 2);
  const height = Math.max(2, Math.floor((src.height * scale) / 2) * 2);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  ctx.imageSmoothingQuality = "high";

  let codec = "";
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  const source = new CanvasSource(canvas, {
    codec: "avc",
    bitrate: BITRATE,
    keyFrameInterval: 1,
    onEncoderConfig: (c) => (codec = c.codec),
  });
  output.addVideoTrack(source, { frameRate: FPS });
  await output.start();

  const frames = Math.round(opts.seconds * FPS);
  // the pre-roll: drawn under the frozen frame at the clip's own frame rate, never encoded
  const prerollFrames = Math.round(Math.max(0, Math.min(opts.preroll ?? 0, opts.from)) * FPS);
  for (let k = prerollFrames; k > 0; k--) {
    const t = opts.from - k / FPS;
    while (!opts.ready(t)) await new Promise((r) => setTimeout(r, 50));
    stage.update(t);
    if (k % 4 === 0) await nextFrame(); // keep the page responsive
  }
  const frameMs: number[] = [];
  let waitedMs = 0;
  let encodeWaitMs = 0;
  let displayFrames = 0;
  const t0 = performance.now();
  try {
    let i = 0;
    while (i < frames) {
      await nextFrame();
      displayFrames++;
      const slot = performance.now();
      do {
        if (opts.cancelled?.()) throw new Error("Cancelled");
        const t = opts.from + i / FPS;
        if (!opts.ready(t)) {
          // a chunk or costume still loading (e.g. the next minute's motion): wait, don't render gaps
          const w = performance.now();
          const deadline = w + 15_000;
          while (!opts.ready(t) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
          waitedMs += performance.now() - w;
          break; // start a fresh display frame
        }
        const f = performance.now();
        stage.update(t);
        // the copy reads the frame back, so it also waits for the GPU to finish drawing it
        ctx.drawImage(src, 0, 0, width, height);
        frameMs.push(performance.now() - f);
        const e = performance.now();
        await source.add(i / FPS, 1 / FPS);
        encodeWaitMs += performance.now() - e;
        i++;
        opts.onProgress?.(i / frames);
      } while (i < frames && performance.now() - slot < FRAME_BUDGET_MS);
    }
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
  const totalMs = performance.now() - t0;
  const buffer = (output.target as InstanceType<typeof BufferTarget>).buffer!;
  const sorted = [...frameMs].sort((a, b) => a - b);
  const stats: RenderStats = {
    frames,
    prerollFrames,
    totalMs: Math.round(totalMs),
    speed: +((opts.seconds * 1000) / totalMs).toFixed(2),
    frameMs: {
      avg: +(frameMs.reduce((a, b) => a + b, 0) / Math.max(1, frameMs.length)).toFixed(1),
      p95: +(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(1),
      max: +(sorted.at(-1) ?? 0).toFixed(1),
    },
    perDisplayFrame: +(frames / Math.max(1, displayFrames)).toFixed(2),
    waitedMs: Math.round(waitedMs),
    encodeWaitMs: +(encodeWaitMs / frames).toFixed(1),
    displayFrameMs: +(totalMs / Math.max(1, displayFrames)).toFixed(1),
    width,
    height,
    codec,
  };
  return { blob: new Blob([buffer], { type: "video/mp4" }), width, height, stats };
}
