// Headless smoke test for CI: one story line and one live render with real assets.
// Usage: node scripts/smoke.mjs [baseUrl]   (a `vite preview` or dev server; default http://localhost:4173)
// Passes when each page shows its content, every .glb it asked for loaded, the canvas itself (overlays
// hidden) has an image rather than one flat colour, and the page logged no errors or failed loads.
import { chromium } from "playwright";

const base = (process.argv[2] ?? "http://localhost:4173").replace(/\/$/, "");
const TIMEOUT = 120_000;
/** For every .glb to arrive: the live page loads ~50 models (cold on CI). */
const SETTLE = 180_000;

const checks = [
  {
    name: "story 103-ep1-part1 line 12",
    url: `${base}/?story=103-ep1-part1&line=12`,
    ready: (page) => page.getByText(/^12 \/ \d+$/).first().waitFor({ timeout: TIMEOUT }),
  },
  {
    name: "live fes-20260330 at 21:11",
    url: `${base}/live.html?live=fes-20260330&t=1271`,
    ready: (page) =>
      page.waitForFunction(
        () => {
          const s = window.__liveStage;
          return !!s && s.rigsLoading() === 0 && (window.__liveReport?.().stats?.rigs ?? 0) > 0;
        },
        null,
        { timeout: TIMEOUT, polling: 500 },
      ),
  },
];

/** What the app logs when a model, motion or prop doesn't load or a shader doesn't compile. */
const isAppFailure = (type, text) =>
  (type === "error" && !text.startsWith("Failed to load resource")) || // resources: checked through the .glb statuses
  (type === "warning" && /^\[(StageCanvas|live)\]/.test(text) && !text.includes("using the plain GLB"));

/** Standard deviation of the luminance of a screenshot, measured in the page (no image library). */
async function imageSpread(page, png) {
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = 160;
    c.height = Math.max(1, Math.round((160 * img.height) / img.width));
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const ys = [];
    for (let i = 0; i < d.length; i += 4) ys.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    const mean = ys.reduce((a, y) => a + y, 0) / ys.length;
    return Math.sqrt(ys.reduce((a, y) => a + (y - mean) ** 2, 0) / ys.length);
  }, png.toString("base64"));
}

async function run(browser, check) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  if (check.init) await page.addInitScript(check.init);
  const problems = [];
  /** Every .glb by full URL: "pending", its HTTP status, or why it failed (a failure is never overwritten). */
  const glbs = new Map();
  const isGlb = (u) => /\.glb(\?|$)/.test(u);
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => isAppFailure(m.type(), m.text()) && problems.push(`console ${m.type()}: ${m.text().slice(0, 300)}`));
  page.on("request", (r) => isGlb(r.url()) && !glbs.has(r.url()) && glbs.set(r.url(), "pending"));
  page.on("response", (r) => {
    if (!isGlb(r.url())) return;
    const prev = glbs.get(r.url());
    if (prev === "pending" || prev === undefined || prev === 200 || prev === 302) glbs.set(r.url(), r.status());
  });
  page.on("requestfailed", (r) => isGlb(r.url()) && glbs.set(r.url(), r.failure()?.errorText ?? "failed"));
  let timedOut = false;
  try {
    await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    await check.ready(page);
    // settled: some model loaded and none still downloading, for 2 s in a row
    const deadline = Date.now() + SETTLE;
    let quietSince = 0;
    while (Date.now() < deadline) {
      const pending = [...glbs.values()].filter((s) => s === "pending").length;
      const quiet = glbs.size > 0 && pending === 0;
      quietSince = quiet ? quietSince || Date.now() : 0;
      if (quietSince && Date.now() - quietSince > 2000) break;
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(1000);
    // the canvas alone: subtitles, pills and panels drawn over it mustn't count as a picture
    await page.addStyleTag({ content: "* { visibility: hidden !important } canvas { visibility: visible !important }" });
    // the biggest canvas is the stage; a clip, not locator.screenshot, which waits for the element to sit still
    const clip = await page.evaluate(() => {
      const r = [...document.querySelectorAll("canvas")].map((c) => c.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0];
      return r && { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!clip?.width) throw new Error("no canvas on the page");
    const spread = await imageSpread(page, await page.screenshot({ clip, timeout: TIMEOUT }));
    const bad = [...glbs].filter(([, s]) => s !== 200 && s !== 302);
    if (glbs.size === 0) problems.push("no .glb was requested");
    if (bad.length) problems.push(`.glb not loaded: ${bad.map(([u, s]) => `${u.split("/").pop()} (${s})`).join(", ")}`);
    if (!(spread >= 8)) problems.push(`canvas looks blank (luminance spread ${spread.toFixed(1)})`);
    return { problems, timedOut, detail: `${glbs.size} .glb, spread ${spread.toFixed(1)}` };
  } catch (e) {
    timedOut = true;
    problems.unshift(String(e).split("\n")[0]);
    return { problems, timedOut, detail: "" };
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
let failed = 0;
for (const check of checks) {
  let result = await run(browser, check);
  // the asset server is a network away: a timeout or a model that didn't arrive gets one more try
  // (shown, not hidden); app errors don't
  const network = result.timedOut || result.problems.every((p) => p.startsWith(".glb not loaded"));
  if (result.problems.length && network) {
    console.log(`retry ${check.name}\n  ${result.problems.join("\n  ")}`);
    result = await run(browser, check);
  }
  if (result.problems.length) {
    failed++;
    console.log(`FAIL ${check.name}\n  ${result.problems.join("\n  ")}`);
  } else {
    console.log(`ok   ${check.name} (${result.detail})`);
  }
}
// The control: the same story page with every WebGL draw call turned off in this browser (the app is
// untouched), which must come out blank; if it doesn't, the blank-canvas check above proves nothing.
const control = await run(browser, {
  ...checks[0],
  init: () => {
    for (const C of [WebGLRenderingContext, WebGL2RenderingContext]) {
      for (const m of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "drawRangeElements"]) {
        if (m in C.prototype) C.prototype[m] = () => {};
      }
    }
  },
});
if (control.problems.some((p) => p.startsWith("canvas looks blank"))) {
  console.log("ok   control: nothing drawn is caught as a blank canvas");
} else {
  failed++;
  console.log(`FAIL control: a page with no draw calls wasn't caught (${control.detail || control.problems.join("; ")})`);
}
await browser.close();
process.exit(failed ? 1 : 0);
