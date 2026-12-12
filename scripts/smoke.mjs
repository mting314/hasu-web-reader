// Headless smoke test for CI: one story line and one live render with real assets.
// Usage: node scripts/smoke.mjs [baseUrl]   (a `vite preview` or dev server; default http://localhost:4173)
// Passes when each page shows its content, every .glb it asked for loaded, the canvas has an image
// (not one flat colour), and the page threw no errors.
import { chromium } from "playwright";

const base = (process.argv[2] ?? "http://localhost:4173").replace(/\/$/, "");
const TIMEOUT = 120_000;

const checks = [
  {
    name: "story 103-ep1-part1 line 12",
    url: `${base}/?story=103-ep1-part1&line=12`,
    ready: (page) => page.getByText("12 / ", { exact: false }).first().waitFor({ timeout: TIMEOUT }),
    canvas: "canvas",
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
    canvas: "canvas",
  },
];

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
    let n = 0, sum = 0, sq = 0;
    for (let i = 0; i < d.length; i += 4) {
      const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      n++; sum += y; sq += y * y;
    }
    const mean = sum / n;
    return Math.sqrt(sq / n - mean * mean);
  }, png.toString("base64"));
}

async function run(browser, check) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  const glbs = new Map();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    const u = r.url();
    if (/\.glb(\?|$)/.test(u)) glbs.set(u.split("/").pop(), r.status());
  });
  page.on("requestfailed", (r) => {
    const u = r.url();
    if (/\.glb(\?|$)/.test(u)) glbs.set(u.split("/").pop(), r.failure()?.errorText ?? "failed");
  });
  try {
    await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    await check.ready(page);
    await page.waitForLoadState("networkidle", { timeout: TIMEOUT }).catch(() => {});
    await page.waitForTimeout(2000);
    const spread = await imageSpread(page, await page.locator(check.canvas).first().screenshot());
    const bad = [...glbs].filter(([, s]) => s !== 200 && s !== 302);
    const problems = [];
    if (glbs.size === 0) problems.push("no .glb was requested");
    if (bad.length) problems.push(`.glb not loaded: ${bad.map(([u, s]) => `${u} (${s})`).join(", ")}`);
    if (spread < 8) problems.push(`canvas looks blank (luminance spread ${spread.toFixed(1)})`);
    if (errors.length) problems.push(`page errors: ${errors.join(" | ")}`);
    return { problems, detail: `${glbs.size} .glb, spread ${spread.toFixed(1)}` };
  } catch (e) {
    return { problems: [String(e).split("\n")[0], ...errors.map((m) => `page error: ${m}`)], detail: "" };
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
let failed = 0;
for (const check of checks) {
  // the asset server is a network away: one retry before calling it a failure
  let result = await run(browser, check);
  if (result.problems.length) result = await run(browser, check);
  if (result.problems.length) {
    failed++;
    console.log(`FAIL ${check.name}\n  ${result.problems.join("\n  ")}`);
  } else {
    console.log(`ok   ${check.name} (${result.detail})`);
  }
}
await browser.close();
process.exit(failed ? 1 : 0);
