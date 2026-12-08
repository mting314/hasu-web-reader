/**
 * Cost of a frame-by-frame export (milestone 2 of practice-clip recording): instead of capturing the
 * canvas in real time (recorder.ts), step the stage through the clip at a fixed frame rate, draw each
 * frame at the output size and hand it to WebCodecs' VideoEncoder. No frame can be dropped, and the
 * output size and frame rate don't depend on the window or the GPU keeping up; the question is how
 * long it takes. Dev builds expose it as window.__liveBench (LiveViewer).
 *
 * Per frame it times: render (stage.update: posing, lighting, the draw calls submitted), capture
 * (new VideoFrame(canvas), which waits for the GPU to finish the frame) and encode (time blocked on
 * the encoder's queue, kept at most ENCODE_QUEUE frames deep). Nothing is muxed or saved.
 */
import type { LiveStage } from "./LiveStage";

export interface BenchConfig {
  width: number;
  height: number;
  fps: number;
  /** Seconds of the live to export. */
  seconds: number;
  /** Live time to start at (default: the playhead). */
  from?: number;
}

export interface BenchResult {
  config: string;
  codec: string;
  hardware: string;
  frames: number;
  /** Clip seconds per wall-clock second: >= 1 means faster than real time. */
  realtime: number;
  wallSeconds: number;
  renderMs: { mean: number; p95: number };
  captureMs: { mean: number; p95: number };
  encodeWaitMs: { mean: number; p95: number };
  /** Average time the encoder took to return each frame. */
  encodeLatencyMs: number;
  megabytes: number;
  mbitPerSecond: number;
}

const ENCODE_QUEUE = 4;

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const r = (v: number) => Math.round(v * 100) / 100;
  return { mean: r(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)), p95: r(s[Math.floor(s.length * 0.95)] ?? 0) };
};

/** H.264 High profile at a level that fits the size and rate, hardware if the browser has it. */
async function encoderConfig(c: BenchConfig): Promise<VideoEncoderConfig> {
  const mbps = (c.width * c.height * c.fps) / 1e6;
  // High 4.0 (1080p30) .. 5.2 (4K60)
  const level = mbps > 250 ? "34" : mbps > 125 ? "33" : mbps > 62 ? "32" : "28";
  const base = {
    width: c.width, height: c.height, framerate: c.fps,
    // ~0.1 bit per pixel: about 12 Mbit/s at 1080p60
    bitrate: Math.round(c.width * c.height * c.fps * 0.1),
    avc: { format: "annexb" as const },
  };
  for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as const) {
    for (const codec of [`avc1.6400${level}`, "avc1.640034", "vp09.00.51.08"]) {
      const cfg: VideoEncoderConfig = { ...base, codec, hardwareAcceleration };
      if (!codec.startsWith("avc1")) delete (cfg as { avc?: unknown }).avc;
      const { supported } = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
      if (supported) return cfg;
    }
  }
  throw new Error(`no encoder for ${c.width}x${c.height}@${c.fps}`);
}

async function waitReady(stage: LiveStage, t: number, fps: number) {
  const deadline = performance.now() + 30_000;
  while (!stage.readyAt(t) && performance.now() < deadline) {
    stage.update(t, 1 / fps); // starts the loads (motion chunks, costumes) for t
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function runOne(stage: LiveStage, c: BenchConfig, playhead: number): Promise<BenchResult> {
  const from = c.from ?? playhead;
  const frames = Math.round(c.seconds * c.fps);
  const cfg = await encoderConfig(c);
  stage.setRenderSize({ width: c.width, height: c.height });
  // everything the clip needs loaded first: loading isn't the cost being measured
  for (let t = from; t <= from + c.seconds; t += 15) await waitReady(stage, t, c.fps);
  await waitReady(stage, from + c.seconds, c.fps);
  await waitReady(stage, from, c.fps);

  let bytes = 0;
  const sentAt = new Map<number, number>();
  const latency: number[] = [];
  let failure: unknown = null;
  const encoder = new VideoEncoder({
    output: (chunk) => {
      bytes += chunk.byteLength;
      const t0 = sentAt.get(chunk.timestamp);
      if (t0 !== undefined) latency.push(performance.now() - t0);
    },
    error: (e) => (failure = e),
  });
  encoder.configure(cfg);

  const render: number[] = [];
  const capture: number[] = [];
  const wait: number[] = [];
  const canvas = stage.renderer.domElement;
  const start = performance.now();
  for (let i = 0; i < frames && !failure; i++) {
    const t = from + i / c.fps;
    const a = performance.now();
    stage.update(t, 1 / c.fps);
    const b = performance.now();
    const timestamp = Math.round((i * 1e6) / c.fps);
    const frame = new VideoFrame(canvas, { timestamp, duration: Math.round(1e6 / c.fps) });
    const d = performance.now();
    sentAt.set(timestamp, d);
    encoder.encode(frame, { keyFrame: i % (c.fps * 2) === 0 });
    frame.close();
    while (encoder.encodeQueueSize > ENCODE_QUEUE) {
      await new Promise((r) => encoder.addEventListener("dequeue", r, { once: true }));
    }
    if (i % 30 === 29) await new Promise((r) => setTimeout(r, 0)); // let outputs and the page run
    render.push(b - a);
    capture.push(d - b);
    wait.push(performance.now() - d);
  }
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;
  const wall = (performance.now() - start) / 1000;
  return {
    config: `${c.width}x${c.height}@${c.fps}`,
    codec: cfg.codec,
    hardware: cfg.hardwareAcceleration ?? "",
    frames,
    realtime: Math.round((c.seconds / wall) * 100) / 100,
    wallSeconds: Math.round(wall * 100) / 100,
    renderMs: stats(render),
    captureMs: stats(capture),
    encodeWaitMs: stats(wait),
    encodeLatencyMs: stats(latency).mean,
    megabytes: Math.round(bytes / 1e4) / 100,
    mbitPerSecond: Math.round(((bytes * 8) / c.seconds / 1e6) * 10) / 10,
  };
}

/** Run each configuration in turn with the stage's current view (camera, quality settings, venue). */
export async function benchmarkExport(stage: LiveStage, configs: BenchConfig[], playhead: number): Promise<BenchResult[]> {
  if (typeof VideoEncoder === "undefined") throw new Error("WebCodecs VideoEncoder isn't available here");
  const out: BenchResult[] = [];
  stage.exporting = true;
  try {
    for (const c of configs) out.push(await runOne(stage, c, playhead));
  } finally {
    stage.exporting = false;
    stage.setRenderSize(null);
  }
  console.table(out.map((r) => ({
    config: r.config, realtime: r.realtime, wall: r.wallSeconds, render: r.renderMs.mean, capture: r.captureMs.mean,
    encodeWait: r.encodeWaitMs.mean, latency: r.encodeLatencyMs, MB: r.megabytes, codec: r.codec, hw: r.hardware,
  })));
  return out;
}
