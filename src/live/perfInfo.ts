/**
 * Why the viewer is slow on a device: what the GPU is, how long frames take and how much of that is
 * the viewer's own work, and plain-language hints from those. Shown in the `?debug=1` panel, copied by
 * its "Copy report" button, logged once to the console, and kept in crash reports (diagnostics.ts).
 *
 * Frame timing: `work` is the time update() takes on the main thread (posing, faces, lighting, issuing
 * the draw calls); `interval` is the time between consecutive drawn frames, which also contains the
 * GPU (or software rasterizer) finishing the previous frame and the browser compositing it. A frame
 * much longer than its work means the GPU or browser is the bottleneck, not the viewer's code.
 */
import type * as THREE from "three";

export interface DeviceInfo {
  /** WebGL's unmasked renderer string (the GPU), where the browser exposes it. */
  gpu: string | null;
  vendor: string | null;
  /** A software rasterizer (SwiftShader, llvmpipe, ...): WebGL runs on the CPU. */
  software: boolean;
  astc: boolean;
  maxTextureSize: number;
  devicePixelRatio: number;
  /** CSS px of the window. */
  screen: string;
  touch: boolean;
  cores: number | null;
  /** navigator.deviceMemory (GB, rounded, Chrome only). */
  memoryGB: number | null;
  userAgent: string;
}

const SOFTWARE = /SwiftShader|llvmpipe|softpipe|Software Rasterizer|Microsoft Basic Render|Apple Software Renderer/i;

export function deviceInfo(renderer: THREE.WebGLRenderer): DeviceInfo {
  const gl = renderer.getContext();
  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : null;
  const vendor = dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) : null;
  const nav = navigator as Navigator & { deviceMemory?: number };
  return {
    gpu,
    vendor,
    software: SOFTWARE.test(`${gpu ?? ""} ${String(gl.getParameter(gl.RENDERER))}`),
    astc: renderer.extensions.has("WEBGL_compressed_texture_astc"),
    maxTextureSize: renderer.capabilities.maxTextureSize,
    devicePixelRatio: Math.round(devicePixelRatio * 1000) / 1000,
    screen: `${innerWidth}×${innerHeight}`,
    touch: matchMedia("(pointer: coarse)").matches,
    cores: nav.hardwareConcurrency ?? null,
    memoryGB: nav.deviceMemory ?? null,
    userAgent: navigator.userAgent,
  };
}

/** One line for the console and the panel header. */
export function deviceLine(d: DeviceInfo): string {
  return [
    d.gpu ?? "GPU not exposed",
    d.software ? "SOFTWARE RENDERER" : null,
    d.astc ? "ASTC" : "no ASTC",
    `DPR ${d.devicePixelRatio}`,
    d.screen,
    d.cores ? `${d.cores} cores` : null,
    d.memoryGB ? `${d.memoryGB} GB` : null,
  ].filter(Boolean).join(" · ");
}

export interface FrameSummary {
  /** Drawn frames in the window (the last FRAME_WINDOW consecutive ones). */
  frames: number;
  /** Frames per second over the window, from the intervals. */
  fps: number;
  intervalP50: number;
  intervalP95: number;
  intervalMax: number;
  workP50: number;
  workP95: number;
  /** Frames longer than LONG_FRAME_MS. */
  long: number;
}

const FRAME_WINDOW = 180;
const LONG_FRAME_MS = 50;

/** The last FRAME_WINDOW playback frames' timings (paused or loading frames don't count; see gap()). */
export class FrameStats {
  private intervals: number[] = [];
  private work: number[] = [];
  private lastDraw = 0;

  /** A frame that doesn't count (paused, loading): the next one starts a new interval. */
  gap() {
    this.lastDraw = 0;
  }

  /** After a playback draw at `now` (performance.now()) whose update() took `workMs`. */
  record(now: number, workMs: number) {
    // a gap over a second is idle (paused, hidden), not a slow frame
    if (this.lastDraw && now - this.lastDraw < 1000) {
      this.intervals.push(now - this.lastDraw);
      this.work.push(workMs);
      if (this.intervals.length > FRAME_WINDOW) {
        this.intervals.shift();
        this.work.shift();
      }
    }
    this.lastDraw = now;
  }

  summary(): FrameSummary | null {
    const n = this.intervals.length;
    if (n < 30) return null; // about half a second of playback at 60 fps
    const pct = (xs: number[], p: number) => {
      const s = [...xs].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(p * s.length))];
    };
    const total = this.intervals.reduce((a, b) => a + b, 0);
    const r = (x: number) => Math.round(x * 10) / 10;
    return {
      frames: n,
      fps: r((n * 1000) / total),
      intervalP50: r(pct(this.intervals, 0.5)),
      intervalP95: r(pct(this.intervals, 0.95)),
      intervalMax: r(Math.max(...this.intervals)),
      workP50: r(pct(this.work, 0.5)),
      workP95: r(pct(this.work, 0.95)),
      long: this.intervals.filter((x) => x > LONG_FRAME_MS).length,
    };
  }
}

/** What the device and frames looked like, for the panel, the report and crash reports. */
export interface PerfSnapshot {
  device: DeviceInfo | null;
  frames: FrameSummary | null;
  hints: string[];
}

/** What the numbers point at, most important first. */
export function perfHints(
  d: DeviceInfo,
  f: FrameSummary | null,
  canvas: { width: number; height: number },
  stats: { textureMB: number; rigs: number },
): string[] {
  const out: string[] = [];
  if (d.software) {
    out.push(
      `No GPU: WebGL runs on the CPU (${d.gpu?.match(SOFTWARE)?.[0] ?? "software renderer"}), so every pixel is drawn in software. ` +
        "On an Android emulator, start it with -gpu host (or Graphics: Hardware); a real phone has a GPU.",
    );
  }
  if (f) {
    const slow = f.fps < 45;
    const share = f.workP50 / Math.max(f.intervalP50, 0.001);
    if (slow && share < 0.4) {
      out.push(
        `Frames take ${f.intervalP50} ms (${f.fps} fps) but the viewer's own work is ${f.workP50} ms of that: the GPU or ` +
          "browser is the bottleneck. A lower resolution or quality preset helps most.",
      );
    } else if (slow) {
      out.push(
        `The viewer's own work takes ${f.workP50} ms of a ${f.intervalP50} ms frame (${f.fps} fps): ` +
          "fewer members drawn, faces off or the Minimal preset helps most.",
      );
    }
    if (f.long > f.frames / 10) out.push(`${f.long} of the last ${f.frames} frames took over ${LONG_FRAME_MS} ms (stutter).`);
  }
  const px = canvas.width * canvas.height;
  if (px > 2_000_000) {
    out.push(`Drawing ${canvas.width}×${canvas.height} px (${(px / 1e6).toFixed(1)} M) at DPR ${d.devicePixelRatio}: a lower resolution setting cuts that.`);
  }
  if (!d.astc && stats.textureMB > 400) {
    out.push(`No ASTC on this GPU: costumes use ${Math.round(stats.textureMB)} MB of uncompressed textures.`);
  }
  return out;
}
