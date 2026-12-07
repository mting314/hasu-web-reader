#!/usr/bin/env node
/**
 * Data-level check of the choreo viewer's DMX playback (src/live/dmx.ts) without a browser: plays a
 * live's fixture sequences (dmx.json from scripts/export_live_dmx.py) to the given video times and
 * prints what the fixtures hold there: how many are lit, the shader globals, and a few fixtures'
 * dimmer / colour / pan / tilt / zoom / gobo. With --cue it also checks, at times where a single
 * clip plays at full weight with no fades, that every value-layer property of that cue landed in
 * the programmer layer as the cue gives it (clamped to the fixture's range).
 *
 * --selftest adds two checks: a seek back (to the first given time, after playing the others) gives
 * the same fixture state as a fresh engine there, and some lit pool has an effect-driven _SrcBlend
 * above Zero (FixtureProperty 609 needs its range, 0..10, to survive the layer's clamp).
 *
 * Usage:
 *   node --experimental-strip-types scripts/check_live_dmx.mjs public/assets/live/fes-20260330 \
 *       [--fixtures 1,101,205,801] [--cue] [--selftest] 1271 1085 ...
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DmxEngine } from "../src/live/dmx.ts";

const args = process.argv.slice(2);
const dir = args.shift();
let ids = [1, 101, 205, 305, 801];
let checkCue = false;
let selftest = false;
const times = [];
while (args.length) {
  const a = args.shift();
  if (a === "--fixtures") ids = args.shift().split(",").map(Number);
  else if (a === "--cue") checkCue = true;
  else if (a === "--selftest") selftest = true;
  else times.push(Number(a));
}
if (!dir || !times.length) {
  console.error("usage: check_live_dmx.mjs <live dir> [--fixtures a,b] [--cue] <time> ...");
  process.exit(2);
}
const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
const data = JSON.parse(readFileSync(join(dir, "dmx.json"), "utf8"));
const load = async (path) => JSON.parse(readFileSync(join(dir, path), "utf8"));
const engine = new DmxEngine(data, index.timelines, load);
const fmt = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : String(x));
let failures = 0;

/** Bring an engine to t: timelines load asynchronously, so retry until it has the segment's data. */
async function goTo(e, t) {
  e.budgetMs = Infinity;
  for (let i = 0; i < 20; i++) {
    e.update(t);
    if (e.ready) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`engine not ready at ${t}`);
}
let srcAboveZero = 0;

for (const t of times) {
  await goTo(engine, t);
  let seg = null;
  for (const s of index.timelines) if (s.start <= t) seg = s;
  const lit = [...engine.fixtures.values()].filter((f) => f.s.dim > f.j.minimumDim);
  const blends = {};
  for (const f of lit) if (f.j.kind === "beam") blends[f.s.goboSrcBlend] = (blends[f.s.goboSrcBlend] ?? 0) + 1;
  srcAboveZero += lit.filter((f) => f.j.kind === "beam" && f.s.goboSrcBlend > 0 && f.s.goboAlpha > 0).length;
  console.log(`t=${t} ${seg?.label ?? "-"} (${seg?.timeline}, +${fmt(t - (seg?.start ?? 0), 1)} s): ` +
    `${lit.length}/${engine.fixtures.size} lit, global_BeamIntensity ${fmt(engine.beamIntensity)}, ` +
    `global_GoboIntensity ${fmt(engine.goboIntensity)}, lit pools by _SrcBlend ${JSON.stringify(blends)}`);
  for (const id of ids) {
    const f = engine.fixtures.get(id);
    if (!f) continue;
    const s = f.s;
    console.log(`  ${String(id).padStart(3)} ${f.j.path.split("/").pop().padEnd(22)} dim ${fmt(s.dim)} rgb ${fmt(s.r)},${fmt(s.g)},${fmt(s.b)} ` +
      `pan ${fmt(s.pan, 1)} tilt ${fmt(s.tilt, 1)} zoom ${fmt(s.beamScale[3], 1)} range ${fmt(s.beamScale[4], 1)} ` +
      `gobo ${s.goboTex ?? "-"} srcBlend ${s.goboSrcBlend} strobe ${fmt(s.strobeSwitch)}`);
  }
  if (checkCue && seg && data.timelines[seg.timeline]) {
    const tl = await load(data.timelines[seg.timeline]);
    const local = t - seg.start;
    for (const tr of tl.tracks) {
      const active = tr.clips.filter((c) => c[0] <= local && local <= c[1]);
      if (active.length !== 1) continue;
      const c = active[0];
      const clipTime = c[8] + (local - c[0]) * c[3] + c[2];
      const fades = Math.max(c[9], c[10], c[11], ...c[12].map((x) => x[2]), ...c[13].map((x) => x[2]), 0);
      const inMix = (c[4] > 0 && local < c[0] + c[4]) || (c[5] > 0 && local > c[1] - c[5]);
      if (inMix || clipTime < fades) continue;
      const cue = tr.cues[Math.max(0, Math.min(tr.cues.length - 1, c[6] - 1))];
      let n = 0, bad = 0;
      for (const [id, vals] of Object.entries(cue.values)) {
        const f = engine.fixtures.get(Number(id));
        if (!f) continue;
        for (const [p, v] of vals) {
          const [, min, len] = f.range(p);
          const want = Math.abs(len) < 1.1920929e-7 ? min : min + len * Math.min(1, Math.max(0, (v - min) / len));
          const got = f.prog.get(p);
          n++;
          if (Math.abs(got - want) > 1e-3 * Math.max(1, Math.abs(want))) {
            if (bad++ < 5) console.log(`    MISMATCH fixture ${id} prop ${p}: ${got} != ${want}`);
          }
        }
      }
      failures += bad;
      console.log(`  ${tr.name.split("/").slice(-2, -1)[0]}: cue "${cue.name}" ${n - bad}/${n} programmer values match`);
    }
  }
}
if (selftest) {
  const t0 = times[0];
  await goTo(engine, t0);
  const fresh = new DmxEngine(data, index.timelines, load);
  await goTo(fresh, t0);
  let diff = 0;
  for (const [id, f] of engine.fixtures) {
    const g = fresh.fixtures.get(id);
    for (const k of ["dim", "r", "g", "b", "pan", "tilt", "goboSrcBlend"]) {
      if (Math.abs(f.s[k] - g.s[k]) > 1e-4 && diff++ < 5) console.log(`  SEEK MISMATCH at ${t0}: fixture ${id} ${k} ${f.s[k]} != ${g.s[k]}`);
    }
  }
  console.log(`selftest: seek back to ${t0} ${diff ? `differs in ${diff} values` : "matches a fresh engine"}`);
  console.log(`selftest: ${srcAboveZero} lit pools with _SrcBlend > 0 over the checked times`);
  failures += diff + (srcAboveZero ? 0 : 1);
}
process.exit(failures ? 1 : 0);
