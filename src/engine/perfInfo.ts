/**
 * Why a 3D view is slow on a device: what the GPU is, how long frames take and how much of that is the
 * page's own work, and plain-language hints from those. Shown in the `?debug=1` panels of the choreo
 * viewer (LiveViewer, which also logs it and keeps it in crash reports, live/diagnostics.ts) and the
 * story reader (StoryDiagnostics), and copied by their "Copy report" buttons.
 *
 * Frame timing: `work` is the render-loop tick on the main thread (posing, faces, lighting, issuing the
 * draw calls, UI state); `interval` is the time between consecutive drawn frames, which also contains the
 * GPU (or software rasterizer) finishing the previous frame, the browser compositing it and React
 * re-rendering. A frame much longer than its work means the GPU or browser is the bottleneck.
 */
import * as THREE from "three";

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

/** A mesh's materials (one or an array); none for anything that isn't a mesh. */
export function objectMaterials(o: THREE.Object3D): THREE.Material[] {
  const mat = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).material : null;
  return Array.isArray(mat) ? mat : mat ? [mat] : [];
}

/** The textures a material uses: its own texture properties and, for shader materials, its uniforms. */
export function materialTextures(mat: THREE.Material): THREE.Texture[] {
  const out: THREE.Texture[] = [];
  for (const v of Object.values(mat)) if (v instanceof THREE.Texture) out.push(v);
  const uniforms = (mat as THREE.ShaderMaterial).uniforms;
  if (uniforms) for (const u of Object.values(uniforms)) if (u?.value instanceof THREE.Texture) out.push(u.value);
  return out;
}

/**
 * Estimated GPU bytes of textures (no browser reports GPU memory to pages): KTX2 ones (compressed or raw
 * RGBA) as the levels they carry, in the GPU format's own bytes; images as w × h × 4, + ⅓ for mipmaps.
 */
export function texturesBytes(textures: Iterable<THREE.Texture>): number {
  let bytes = 0;
  for (const tex of textures) {
    const mips = (tex as THREE.CompressedTexture).mipmaps as { data?: ArrayBufferView }[] | undefined;
    if (mips?.length && mips[0]?.data) {
      for (const m of mips) bytes += (m as { data: ArrayBufferView }).data.byteLength;
      continue;
    }
    const img = tex.image as { width?: number; height?: number } | null;
    const mip = tex.generateMipmaps && tex.minFilter !== THREE.NearestFilter && tex.minFilter !== THREE.LinearFilter;
    bytes += (img?.width ?? 0) * (img?.height ?? 0) * 4 * (mip ? 4 / 3 : 1);
  }
  return bytes;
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
    const iv = [...this.intervals].sort((a, b) => a - b);
    const wk = [...this.work].sort((a, b) => a - b);
    const at = (s: number[], p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    const total = this.intervals.reduce((a, b) => a + b, 0);
    const r = (x: number) => Math.round(x * 10) / 10;
    return {
      frames: n,
      fps: r((n * 1000) / total),
      intervalP50: r(at(iv, 0.5)),
      intervalP95: r(at(iv, 0.95)),
      intervalMax: r(iv[n - 1]),
      workP50: r(at(wk, 0.5)),
      workP95: r(at(wk, 0.95)),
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

/** What to try, per viewer: when the GPU is the bottleneck, and when the page's own work is. */
export interface PerfAdvice {
  gpu: string;
  work: string;
}

const LIVE_ADVICE: PerfAdvice = {
  gpu: "A lower resolution or quality preset helps most.",
  work: "fewer members drawn, faces off or the Minimal preset helps most.",
};

/**
 * What the numbers point at, most important first. fpsCap is the viewer's frame-rate setting (0 = none):
 * a frame rate at the cap isn't slow. The resolution and ASTC hints only come with slow frames.
 */
export function perfHints(
  d: DeviceInfo,
  f: FrameSummary | null,
  canvas: { width: number; height: number; pixelRatio: number },
  stats: { textureMB: number; rigs: number; astcRigs: number },
  fpsCap: number,
  advice: PerfAdvice = LIVE_ADVICE,
): string[] {
  const out: string[] = [];
  if (d.software) {
    out.push(
      `No GPU: WebGL runs on the CPU (${d.gpu?.match(SOFTWARE)?.[0] ?? "software renderer"}), so every pixel is drawn in software. ` +
        "On an Android emulator, start it with -gpu host -feature -Vulkan (plain -gpu host can leave WebGL blank); a real phone has a GPU.",
    );
  }
  let slow = false;
  if (f) {
    const target = fpsCap || 60;
    const share = f.workP50 / Math.max(f.intervalP50, 0.001);
    // steady frames at a common refresh rate with little work: the browser or display caps the rate
    // (iOS Low Power Mode, a 30/50 Hz screen), the device isn't struggling
    const steady = f.intervalP95 < f.intervalP50 * 1.1 && share < 0.4;
    slow = f.fps < target * 0.75 && !steady;
    if (f.fps < target * 0.75 && steady) {
      out.push(`Frames are a steady ${f.fps} fps with little work: the browser or display caps the frame rate (e.g. Low Power Mode).`);
    } else if (slow && share < 0.4) {
      out.push(
        `Frames take ${f.intervalP50} ms (${f.fps} fps) but the viewer's own work is ${f.workP50} ms of that: the GPU or ` +
          `browser is the bottleneck. ${advice.gpu}`,
      );
    } else if (slow) {
      out.push(`The viewer's own work takes ${f.workP50} ms of a ${f.intervalP50} ms frame (${f.fps} fps): ${advice.work}`);
    }
    if (f.long > f.frames / 10) out.push(`${f.long} of the last ${f.frames} frames took over ${LONG_FRAME_MS} ms (stutter).`);
  }
  const px = canvas.width * canvas.height;
  if (slow && px > 2_000_000) {
    out.push(
      `Drawing ${canvas.width}×${canvas.height} px (${(px / 1e6).toFixed(1)} M, pixel ratio ${canvas.pixelRatio})` +
        (canvas.pixelRatio > 1 ? ": a lower resolution setting cuts that." : "."),
    );
  }
  if (slow && stats.astcRigs < stats.rigs && stats.textureMB > 400) {
    out.push(
      `${d.astc ? "Costumes loaded without ASTC" : "No ASTC on this GPU"}: ${Math.round(stats.textureMB)} MB of uncompressed textures.`,
    );
  }
  return out;
}
