/**
 * A venue's time-driven objects (Inspix.TimedAsset), on the stream's wall clock: 3d_stage_02's fountain
 * clocks (DigitalClock) and Shinkansen (PlayableDirectorTimedTrigger). Data: live/stage/<stage>_timed.json
 * and _timed.glb (scripts/export_live_timed.py), the live's index.json dateTime (scripts/live_datetime.py).
 *
 * - A clock shows hour % 12 and the minutes (no leading zero on the hours), each digit a ParticleSystem
 *   emitting from its digit mesh: here every slot keeps up to `max` particles at random points of its
 *   digit's surface samples, born at `rate` per second, living 0.5-1 s, 0.05-0.1 m billboards. Each is
 *   a water splash: the material's 4×4 flipbook (pt_funsui_ClockWater) played once over its life, times
 *   a start colour between the two, times the colour over lifetime (black in, white, black out), added.
 * - A timed timeline plays from each trigger time of day for its duration (or from the offset into it when
 *   the playhead lands inside, as StartTimelineIfWithinDuration does), showing its train (the
 *   ActivationTrack) at the AnimationTrack's localPosition; outside those windows the train is hidden.
 */
import * as THREE from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";

export interface TimedJson {
  format: string;
  stage: string;
  clocks: {
    name: string;
    use24Hour: boolean;
    roots: number[][];
    digits: Record<string, { matrix: number[]; points: number[] }>;
    colon: { matrix: number[]; points: number[]; max: number } | null;
    particles: Particles;
  }[];
  triggers: {
    name: string;
    timeline: string;
    duration: number;
    times: number[];
    parent: number[];
    node: string;
    rest: number[];
    curve: { times: number[]; position: number[][] };
  }[];
}

/** A digit's ParticleSystem (export_live_timed.py particle_params). */
interface Particles {
  lifetime: [number, number];
  size: [number, number];
  colors: [number[], number[]];
  rate: number;
  max: number;
  /** Colour over lifetime: [[t, r, g, b]] keys (Gradient blend mode). */
  colorOverLifetime?: number[][];
  /** Texture sheet animation: tiles x/y, cycles, frame over time [[t, value]] (linear keys). */
  sheet?: { tiles: [number, number]; cycles: number; frameOverTime: number[][] };
  /** The material's _BaseMap, a file beside the JSON. */
  texture?: string;
}

const SPARK_VERT = /* glsl */ `
attribute float aSize;
attribute float aFrame;
attribute vec3 aColor;
varying float vFrame;
varying vec3 vColor;
uniform float uScale;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aSize * uScale / max(-mv.z, 0.01); // world-size billboards
  vFrame = aFrame;
  vColor = aColor;
}`;

// URP Particles/Unlit, additive (SrcAlpha, One): texture × particle colour. Without a texture, a soft round dot.
const SPARK_FRAG = /* glsl */ `
uniform sampler2D uTex;
uniform vec2 uTiles;
uniform bool uTextured;
varying float vFrame;
varying vec3 vColor;
void main() {
  vec2 pc = gl_PointCoord; // y down, like the sheet's rows
  if (uTextured) {
    vec2 tile = vec2(mod(vFrame, uTiles.x), floor(vFrame / uTiles.x));
    vec4 t = texture2D(uTex, vec2((tile.x + pc.x) / uTiles.x, 1.0 - (tile.y + pc.y) / uTiles.y));
    gl_FragColor = vec4(t.rgb * vColor, t.a);
  } else {
    vec2 d = pc - 0.5;
    float r = dot(d, d) * 4.0;
    if (r > 1.0) discard;
    gl_FragColor = vec4(vColor, 1.0 - r);
  }
}`;

/** Piecewise-linear lookup in [[t, ...values]] keys (held at the ends). */
function keyed(keys: number[][], t: number, out: number[]): number[] {
  let i = 0;
  while (i < keys.length - 2 && keys[i + 1][0] <= t) i++;
  const a = keys[i], b = keys[Math.min(i + 1, keys.length - 1)];
  const k = b[0] > a[0] ? Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0]))) : 0;
  for (let j = 1; j < a.length; j++) out[j - 1] = a[j] + (b[j] - a[j]) * k;
  return out;
}

/** One digit slot: a pool of particles on the current digit's surface samples. */
class Sparkles {
  readonly points: THREE.Points;
  private readonly max: number;
  private readonly p: Particles;
  private readonly geom = new THREE.BufferGeometry();
  private readonly pos: Float32Array;
  private readonly size: Float32Array;
  private readonly frame: Float32Array;
  private readonly color: Float32Array;
  private readonly start: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly tmp = [0, 0, 0];
  private samples: number[] | null = null;
  private debt = 0;

  constructor(max: number, p: Particles, material: THREE.ShaderMaterial) {
    this.max = max;
    this.p = p;
    this.pos = new Float32Array(max * 3);
    this.size = new Float32Array(max);
    this.frame = new Float32Array(max);
    this.color = new Float32Array(max * 3);
    this.start = new Float32Array(max * 3);
    this.age = new Float32Array(max).fill(Infinity);
    this.life = new Float32Array(max).fill(1);
    this.geom.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    this.geom.setAttribute("aSize", new THREE.BufferAttribute(this.size, 1));
    this.geom.setAttribute("aFrame", new THREE.BufferAttribute(this.frame, 1));
    this.geom.setAttribute("aColor", new THREE.BufferAttribute(this.color, 3));
    this.points = new THREE.Points(this.geom, material);
    this.points.matrixAutoUpdate = false;
    this.points.frustumCulled = false;
  }

  /** Emit from these surface samples (null = the slot shows nothing; live sparkles fade out). */
  setSamples(samples: number[] | null, matrix: THREE.Matrix4) {
    this.samples = samples;
    this.points.matrix.copy(matrix);
    this.points.matrixWorldNeedsUpdate = true;
  }

  step(dt: number) {
    const { lifetime, size, colors, rate, colorOverLifetime, sheet } = this.p;
    const frames = sheet ? sheet.tiles[0] * sheet.tiles[1] : 1;
    if (this.samples) this.debt += rate * dt;
    for (let i = 0; i < this.max; i++) {
      this.age[i] += dt;
      if (this.age[i] >= this.life[i] && this.samples && this.debt >= 1) {
        this.debt -= 1;
        const k = Math.floor(Math.random() * (this.samples.length / 3)) * 3;
        this.pos.set([this.samples[k], this.samples[k + 1], this.samples[k + 2]], i * 3);
        this.age[i] = 0;
        this.life[i] = lifetime[0] + Math.random() * (lifetime[1] - lifetime[0]);
        this.size[i] = size[0] + Math.random() * (size[1] - size[0]);
        const c = Math.random(); // start colour: random between the two
        for (let j = 0; j < 3; j++) this.start[i * 3 + j] = colors[0][j] + (colors[1][j] - colors[0][j]) * c;
      }
      const u = this.age[i] / this.life[i];
      // colour over lifetime (dead particles: black, which adds nothing); without one, fade in and out
      const col = u >= 1 ? this.tmp.fill(0) : colorOverLifetime ? keyed(colorOverLifetime, u, this.tmp) : this.tmp.fill(Math.sin(Math.PI * u));
      for (let j = 0; j < 3; j++) this.color[i * 3 + j] = this.start[i * 3 + j] * col[j];
      if (sheet && u < 1) this.frame[i] = Math.floor(keyed(sheet.frameOverTime, u, this.tmp)[0] * sheet.cycles * frames) % frames;
    }
    this.debt = Math.min(this.debt, this.max);
    for (const n of ["position", "aSize", "aFrame", "aColor"]) (this.geom.getAttribute(n) as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose() {
    this.geom.dispose();
  }
}

const mat4 = (a: number[]) => new THREE.Matrix4().fromArray(a);

export class TimedAssets {
  readonly group = new THREE.Group();
  private readonly material: THREE.ShaderMaterial;
  private readonly clocks: { json: TimedJson["clocks"][number]; slots: Sparkles[]; roots: THREE.Matrix4[]; colon: Sparkles | null; shown: string }[] = [];
  private readonly trains: { json: TimedJson["triggers"][number]; obj: THREE.Object3D; rest: THREE.Matrix4 }[] = [];
  private lastWall = NaN;

  /** texture: the clocks' particle texture (particles.texture), when it loaded. */
  constructor(json: TimedJson, glb: GLTF | null, renderer: THREE.WebGLRenderer, texture: THREE.Texture | null) {
    this.group.name = "timedAssets";
    const sheet = json.clocks[0]?.particles.sheet;
    this.material = new THREE.ShaderMaterial({
      vertexShader: SPARK_VERT, fragmentShader: SPARK_FRAG, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, // SrcAlpha, One
      uniforms: {
        uScale: { value: renderer.getSize(new THREE.Vector2()).y },
        uTex: { value: texture },
        uTiles: { value: new THREE.Vector2(...(sheet?.tiles ?? [1, 1])) },
        uTextured: { value: !!texture },
      },
    });
    for (const c of json.clocks) {
      const slots = c.roots.map(() => new Sparkles(c.particles.max, c.particles, this.material));
      for (const s of slots) this.group.add(s.points);
      let colon: Sparkles | null = null;
      if (c.colon) {
        colon = new Sparkles(c.colon.max, c.particles, this.material);
        colon.setSamples(c.colon.points, mat4(c.colon.matrix));
        this.group.add(colon.points);
      }
      this.clocks.push({ json: c, slots, roots: c.roots.map(mat4), colon, shown: "" });
    }
    for (const t of json.triggers) {
      const src = glb?.scene.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(t.node)); // GLTFLoader drops the "/"
      if (!src) continue;
      const holder = new THREE.Group();
      holder.matrixAutoUpdate = false;
      holder.matrix.copy(mat4(t.parent));
      const obj = src.clone();
      obj.matrixAutoUpdate = false;
      obj.visible = false;
      holder.add(obj);
      this.group.add(holder);
      this.trains.push({ json: t, obj, rest: mat4(t.rest) });
    }
  }

  /** Point sprites are sized in pixels: keep them world-sized when the canvas changes. */
  resize(heightPx: number, fovDeg: number) {
    this.material.uniforms.uScale.value = heightPx / (2 * Math.tan((fovDeg * Math.PI) / 360));
  }

  /** wallSeconds: the stream's time of day (JST seconds since midnight); dt: real seconds since the last frame. */
  update(wallSeconds: number, dt: number) {
    for (const c of this.clocks) {
      const total = Math.floor(wallSeconds / 60);
      const h24 = Math.floor(total / 60) % 24;
      const h = c.json.use24Hour ? h24 : h24 % 12;
      const m = total % 60;
      const text = `${h}:${m}`;
      if (text !== c.shown) {
        c.shown = text;
        const digits = [h >= 10 ? Math.floor(h / 10) : null, h % 10, Math.floor(m / 10), m % 10];
        digits.forEach((d, i) => {
          const g = d === null ? null : c.json.digits[String(d)];
          c.slots[i].setSamples(g ? g.points : null, g ? c.roots[i].clone().multiply(mat4(g.matrix)) : c.roots[i]);
        });
      }
      for (const s of c.slots) s.step(dt);
      c.colon?.step(dt);
    }
    for (const tr of this.trains) {
      const { times, duration, curve } = tr.json;
      const start = times.find((t0) => wallSeconds >= t0 && wallSeconds < t0 + duration);
      tr.obj.visible = start !== undefined;
      if (start === undefined) continue;
      const local = wallSeconds - start;
      const ts = curve.times;
      let i = 0;
      while (i < ts.length - 2 && ts[i + 1] <= local) i++;
      const k = Math.min(1, Math.max(0, (local - ts[i]) / Math.max(1e-6, ts[i + 1] - ts[i])));
      const a = curve.position[i], b = curve.position[i + 1] ?? a;
      tr.obj.matrix.copy(tr.rest).setPosition(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k);
      tr.obj.matrixWorldNeedsUpdate = true;
    }
    this.lastWall = wallSeconds;
  }

  /** Sparkles move on their own: keep drawing while the clocks are on screen. */
  get animating(): boolean {
    return this.clocks.length > 0 && Number.isFinite(this.lastWall);
  }

  dispose() {
    for (const c of this.clocks) {
      for (const s of c.slots) s.dispose();
      c.colon?.dispose();
    }
    (this.material.uniforms.uTex.value as THREE.Texture | null)?.dispose();
    this.material.dispose();
  }
}

/** The stream's JST time of day at video time t (index.json dateTime), in seconds since midnight. */
export function wallSecondsAt(dateTime: { epochMsAtVideo0: number; utcOffsetMinutes: number }, t: number): number {
  const s = (dateTime.epochMsAtVideo0 + t * 1000) / 1000 + dateTime.utcOffsetMinutes * 60;
  return ((s % 86400) + 86400) % 86400;
}
