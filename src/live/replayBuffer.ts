/**
 * Instant replay for share previews: while the live plays at 1×, the stage is encoded in the
 * background (WebCodecs H.264, 30 fps, at most MAX_EDGE px) into a rolling buffer of the last
 * SECONDS_KEPT seconds, a key frame every second. "Share the last N s" then only muxes packets that
 * already exist (Mediabunny, no re-encode) and the signer adds the audio (share.mjs, addAudio).
 *
 * The buffer follows live time, not wall time: pausing keeps it (watch, pause on the moment, share),
 * and the next frame continues it if playback resumes where it stopped; a seek or any other speed
 * starts it over, so a clip is always one contiguous stretch whose audio is [t0, t0 + seconds).
 *
 * Cost control:
 * - Hardware encoders only. Measured on an emulated low-end phone (2 cores, SwiftShader GPU, no
 *   hardware encoder): software H.264 took playback from 5.0 to 3.8 fps and still dropped 45% of
 *   frames, so without a hardware encoder the buffer stays off and costs nothing. Nearly every
 *   real phone (MediaCodec) and desktop has one; there it cost ~5% (94.7 -> 90.3 fps, 0.1 ms a frame).
 * - A frame is dropped rather than queued when the encoder is behind (encodeQueueSize).
 * - Every GUARD_SECONDS it checks the main-thread cost and the drop rate, and turns itself off
 *   (onDisable) if this device can't afford it.
 */

const SECONDS_KEPT = 16;
const FPS = 30;
const MAX_EDGE = 960;
const BITRATE = 1_500_000;
const MAX_QUEUE = 3;
/** Live-time jump (seconds) between captures taken as a seek the viewer didn't report. */
const MAX_GAP = 2;
/** Canvas aspect change that gets a new encode size (smaller ones are scaled into the current one). */
const MAX_ASPECT_DRIFT = 0.05;
/** Every this many seconds (with at least GUARD_MIN_CAPTURES), turn off above these averages. */
const GUARD_SECONDS = 3;
const GUARD_MIN_CAPTURES = 10;
const GUARD_MAIN_MS = 4;
const GUARD_DROP_RATE = 0.3;

interface BufferedFrame {
  chunk: EncodedVideoChunk;
  /** Live (audio clock) time of the frame, seconds. */
  t: number;
  key: boolean;
}

export interface ReplayStats {
  captured: number;
  dropped: number;
  /** Main-thread cost per captured frame (copy + VideoFrame + encode call), ms. */
  mainMs: { avg: number; max: number };
  /** Encoder latency (submit to output), ms. */
  encodeLatencyMs: number;
  maxQueue: number;
  bufferedSeconds: number;
  bufferedMB: number;
  codec: string;
  acceleration: string;
  size: string;
  disabled: string | null;
}

export interface ReplayClip {
  blob: Blob;
  /** Live time of the clip's first frame (its audio starts here). */
  t0: number;
  seconds: number;
  width: number;
  height: number;
}

/** The first H.264 configuration this browser can encode in hardware (software is too slow to run all the time). */
async function pickConfig(width: number, height: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined") return null;
  for (const codec of ["avc1.42E01F", "avc1.4D401F", "avc1.640028"]) {
    const config: VideoEncoderConfig = {
      codec, width, height, bitrate: BITRATE, framerate: FPS, latencyMode: "realtime",
      hardwareAcceleration: "prefer-hardware", avc: { format: "avc" },
    };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
    } catch {
      // an unknown option on an older browser: try the next one
    }
  }
  return null;
}

export class ReplayBuffer {
  private encoder: VideoEncoder | null = null;
  private config: VideoEncoderConfig | null = null;
  private configuring: Promise<void> | null = null;
  private decoderConfig: VideoDecoderConfig | null = null;
  private frames: BufferedFrame[] = [];
  private canvas = document.createElement("canvas");
  private ctx = this.canvas.getContext("2d", { alpha: false })!;
  private lastT = -1;
  private nextAt = 0;
  private sinceKey = 0;
  private submitted = new Map<number, number>(); // timestamp -> performance.now() at submit
  private disabledReason: string | null = null;
  // stats
  private captured = 0;
  private dropped = 0;
  private mainTotal = 0;
  private mainMax = 0;
  private latencyTotal = 0;
  private latencyCount = 0;
  private maxQueue = 0;
  private windowMain = 0;
  private windowCaptures = 0;
  private windowDrops = 0;
  private windowStart = 0;

  constructor(private onDisable?: (reason: string) => void) {}

  static supported(): boolean {
    return typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
  }

  get disabled(): string | null {
    return this.disabledReason;
  }

  /** Seconds of contiguous replay a clip can start from (from the oldest key frame). */
  get availableSeconds(): number {
    const first = this.frames.find((f) => f.key);
    const last = this.frames.at(-1);
    return first && last ? last.t - first.t + 1 / FPS : 0;
  }

  /**
   * Called by the render loop right after the stage drew live time t while playing at 1×. Copies
   * every 30th of a second into the encoder; a seek (t not following on from the last frame) starts
   * the buffer over.
   */
  capture(src: HTMLCanvasElement, t: number) {
    if (this.disabledReason) return;
    // The viewer resets on every seek (reset()); this only catches a jump it missed. A render hitch
    // (0.3 s while a chunk loads) must not count: frames carry their live time, so the clip just holds a
    // frame there and stays in step with the audio.
    if (this.lastT >= 0 && (t < this.lastT - 1e-3 || t - this.lastT > MAX_GAP)) this.reset();
    if (t < this.nextAt) {
      this.lastT = t;
      return;
    }
    this.nextAt = this.nextAt + 1 / FPS > t ? this.nextAt + 1 / FPS : t + 1 / FPS;
    this.lastT = t;

    const scale = Math.min(1, MAX_EDGE / Math.max(src.width, src.height));
    const width = Math.max(2, Math.floor((src.width * scale) / 2) * 2);
    const height = Math.max(2, Math.floor((src.height * scale) / 2) * 2);
    // One encode size for the buffer's life: the stage's canvas changes by a few pixels as the layout
    // under it does (measured: 960x818 <-> 960x822 while playing), and every reconfigure throws the
    // buffer away. So small changes are scaled into the current size; only a different shape (a
    // rotated phone, split view) gets a new one, which starts the buffer over.
    const drift = this.config ? Math.abs(width / height / (this.config.width / this.config.height) - 1) : Infinity;
    if (drift > MAX_ASPECT_DRIFT) {
      if (!this.configuring) this.configuring = this.configure(width, height).finally(() => (this.configuring = null));
      return;
    }
    const encoder = this.encoder;
    if (!encoder || encoder.state !== "configured") return;
    this.windowCaptures++;
    if (encoder.encodeQueueSize >= MAX_QUEUE) {
      // behind: skip this frame rather than queue work (the clip just has a repeated frame there)
      this.dropped++;
      this.windowDrops++;
      this.guard();
      return;
    }
    const start = performance.now();
    this.ctx.drawImage(src, 0, 0, this.canvas.width, this.canvas.height);
    const timestamp = Math.round(t * 1e6);
    const frame = new VideoFrame(this.canvas, { timestamp, duration: Math.round(1e6 / FPS) });
    const key = this.sinceKey === 0 || this.sinceKey >= FPS;
    if (key) this.sinceKey = 0;
    this.sinceKey++;
    this.submitted.set(timestamp, performance.now());
    encoder.encode(frame, { keyFrame: key });
    frame.close();
    const cost = performance.now() - start;
    this.captured++;
    this.mainTotal += cost;
    this.mainMax = Math.max(this.mainMax, cost);
    this.windowMain += cost;
    this.maxQueue = Math.max(this.maxQueue, encoder.encodeQueueSize);
    this.guard();
  }

  /** Forget the buffered frames (a seek, a new size); the next frame is a key frame. */
  reset() {
    this.frames = [];
    this.lastT = -1;
    this.nextAt = 0;
    this.sinceKey = 0;
    this.submitted.clear();
  }

  /** The last `seconds` (from a key frame, so up to a second less) as an MP4. */
  async clip(seconds: number): Promise<ReplayClip> {
    if (!this.encoder || !this.decoderConfig || !this.config) throw new Error("Nothing to replay yet");
    await this.encoder.flush();
    this.sinceKey = 0; // after a flush the encoder starts a new group
    const frames = this.frames;
    const last = frames.at(-1);
    if (!last) throw new Error("Nothing to replay yet");
    const from = last.t - seconds + 1 / FPS;
    // the first key frame at or after `from` (so the clip is at most `seconds`, up to a second
    // shorter), else the oldest one when less than that is buffered
    let start = frames.findIndex((f) => f.key && f.t >= from - 1e-3);
    if (start < 0) start = frames.findIndex((f) => f.key);
    if (start < 0) throw new Error("Nothing to replay yet");
    const picked = frames.slice(start);
    const t0 = picked[0].t;

    const { Output, Mp4OutputFormat, BufferTarget, EncodedVideoPacketSource, EncodedPacket } = await import("mediabunny");
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    const source = new EncodedVideoPacketSource("avc");
    output.addVideoTrack(source, { frameRate: FPS });
    await output.start();
    for (let i = 0; i < picked.length; i++) {
      const f = picked[i];
      const packet = EncodedPacket.fromEncodedChunk(f.chunk).clone({ timestamp: f.t - t0, duration: 1 / FPS });
      await source.add(packet, i === 0 ? { decoderConfig: this.decoderConfig } : undefined);
    }
    await output.finalize();
    const buffer = (output.target as InstanceType<typeof BufferTarget>).buffer!;
    return {
      blob: new Blob([buffer], { type: "video/mp4" }),
      t0,
      seconds: last.t - t0 + 1 / FPS,
      width: this.config.width,
      height: this.config.height,
    };
  }

  get stats(): ReplayStats {
    const bytes = this.frames.reduce((n, f) => n + f.chunk.byteLength, 0);
    return {
      captured: this.captured,
      dropped: this.dropped,
      mainMs: { avg: +(this.mainTotal / Math.max(1, this.captured)).toFixed(2), max: +this.mainMax.toFixed(1) },
      encodeLatencyMs: +(this.latencyTotal / Math.max(1, this.latencyCount)).toFixed(1),
      maxQueue: this.maxQueue,
      bufferedSeconds: +this.availableSeconds.toFixed(1),
      bufferedMB: +(bytes / 1e6).toFixed(2),
      codec: this.config?.codec ?? "",
      acceleration: this.config?.hardwareAcceleration ?? "",
      size: this.config ? `${this.config.width}x${this.config.height}` : "",
      disabled: this.disabledReason,
    };
  }

  dispose() {
    this.reset();
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.encoder = null;
  }

  private async configure(width: number, height: number) {
    const config = await pickConfig(width, height);
    if (!config) return this.disable("no hardware video encoder here (encoding in software would slow playback)");
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.reset();
    this.decoderConfig = null;
    this.canvas.width = width;
    this.canvas.height = height;
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta?.decoderConfig) this.decoderConfig = meta.decoderConfig;
        const sent = this.submitted.get(chunk.timestamp);
        if (sent !== undefined) {
          this.latencyTotal += performance.now() - sent;
          this.latencyCount++;
          this.submitted.delete(chunk.timestamp);
        }
        this.frames.push({ chunk, t: chunk.timestamp / 1e6, key: chunk.type === "key" });
        this.trim();
      },
      error: (e) => this.disable(`encoder error: ${e.message}`),
    });
    this.encoder.configure(config);
    this.config = config;
  }

  /** Keep SECONDS_KEPT seconds, cutting at a key frame so the rest still decodes. */
  private trim() {
    const last = this.frames.at(-1);
    if (!last) return;
    const cutoff = last.t - SECONDS_KEPT;
    let cut = 0;
    for (let i = 1; i < this.frames.length && this.frames[i].t <= cutoff; i++) if (this.frames[i].key) cut = i;
    if (cut > 0) this.frames.splice(0, cut);
  }

  private guard() {
    const now = performance.now();
    if (!this.windowStart) this.windowStart = now;
    if (now - this.windowStart < GUARD_SECONDS * 1000 || this.windowCaptures < GUARD_MIN_CAPTURES) return;
    const encoded = this.windowCaptures - this.windowDrops;
    const mainAvg = encoded ? this.windowMain / encoded : 0;
    const dropRate = this.windowDrops / this.windowCaptures;
    this.windowCaptures = this.windowDrops = this.windowMain = 0;
    this.windowStart = now;
    if (mainAvg > GUARD_MAIN_MS) this.disable(`too slow here (${mainAvg.toFixed(1)} ms a frame)`);
    else if (dropRate > GUARD_DROP_RATE) this.disable(`the encoder can't keep up here (${Math.round(dropRate * 100)}% of frames dropped)`);
  }

  private disable(reason: string) {
    if (this.disabledReason) return;
    this.disabledReason = reason;
    this.dispose();
    this.onDisable?.(reason);
  }
}
