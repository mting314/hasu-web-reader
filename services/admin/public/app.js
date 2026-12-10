// The admin page: sign in, then three tabs fed by the server's /api routes (server.mjs).
const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtInt = (n) => (n == null ? "–" : Number(n).toLocaleString());
const fmtBytes = (n) => {
  if (n == null) return "–";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) (n /= 1000), i++;
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
};
const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–");

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    showSignIn();
    throw new Error("signed out");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---- charts: plain SVG, enough for a few dozen bars or points ----

const COLORS = { ok: "var(--ok)", warn: "var(--warn)", bad: "var(--bad)", info: "var(--info)", pink: "var(--pink)", dim: "var(--dim)" };

/** Stacked daily bars. rows: [{ day, ...values }], series: [{ key, label, color }]. */
function barChart(rows, series, { height = 140, width = 600 } = {}) {
  const W = width;
  const pad = { l: 30, r: 6, t: 8, b: 18 };
  const max = Math.max(1, ...rows.map((r) => series.reduce((n, s) => n + (r[s.key] || 0), 0)));
  const bw = (W - pad.l - pad.r) / Math.max(1, rows.length);
  const y = (v) => pad.t + (height - pad.t - pad.b) * (1 - v / max);
  let out = `<svg viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" role="img">`;
  for (const v of [0, max / 2, max]) {
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${pad.l - 4}" y="${y(v) + 3}" text-anchor="end">${Math.round(v)}</text>`;
  }
  rows.forEach((r, i) => {
    let acc = 0;
    const x = pad.l + i * bw + bw * 0.12;
    const tip = [r.label ?? r.day, ...series.map((s) => `${s.label}: ${r[s.key] || 0}`)].join("\n");
    out += `<g><title>${esc(tip)}</title>`;
    for (const s of series) {
      const v = r[s.key] || 0;
      if (v) out += `<rect x="${x}" width="${bw * 0.76}" y="${y(acc + v)}" height="${y(acc) - y(acc + v)}" fill="${COLORS[s.color] || s.color}"/>`;
      acc += v;
    }
    out += `<rect x="${x}" width="${bw * 0.76}" y="${pad.t}" height="${height - pad.t - pad.b}" fill="transparent"/></g>`;
    if (i % Math.max(1, Math.ceil((rows.length * 44) / W)) === 0) {
      out += `<text x="${x + bw * 0.38}" y="${height - 5}" text-anchor="middle">${esc(r.label ?? r.day.slice(5))}</text>`;
    }
  });
  return out + "</svg>" + legend(series);
}

/** Lines over time. lines: [{ label, color, points: [[ms, v], ...] }]. */
function lineChart(lines, { height = 140, unit = "", width = 600 } = {}) {
  const W = width;
  const pad = { l: 40, r: 6, t: 8, b: 18 };
  const all = lines.flatMap((l) => l.points);
  if (!all.length) return `<p class="dim">No data.</p>`;
  const t0 = Math.min(...all.map((p) => p[0]));
  const t1 = Math.max(...all.map((p) => p[0]));
  const max = Math.max(1e-9, ...all.map((p) => p[1]));
  const x = (t) => pad.l + (W - pad.l - pad.r) * ((t - t0) / Math.max(1, t1 - t0));
  const y = (v) => pad.t + (height - pad.t - pad.b) * (1 - v / max);
  const num = (v) => (max >= 100 ? Math.round(v).toLocaleString() : +v.toFixed(2));
  let out = `<svg viewBox="0 0 ${W} ${height}" width="${W}" height="${height}" role="img">`;
  for (const v of [0, max / 2, max]) {
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${pad.l - 4}" y="${y(v) + 3}" text-anchor="end">${num(v)}${unit}</text>`;
  }
  for (const t of [t0, (t0 + t1) / 2, t1]) {
    out += `<text x="${x(t)}" y="${height - 5}" text-anchor="middle">${esc(new Date(t).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit" }))}</text>`;
  }
  for (const l of lines) {
    const d = l.points.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    out += `<path d="${d}" fill="none" stroke="${COLORS[l.color] || l.color}" stroke-width="1.6"><title>${esc(l.label)}</title></path>`;
  }
  return out + "</svg>" + legend(lines);
}

/**
 * Charts are drawn at their panel's real width (an SVG scaled to fit would scale its text too):
 * chart(draw) leaves a placeholder, drawCharts() fills them in once the panels are laid out.
 */
const pending = new Map();
let chartSeq = 0;
function chart(draw) {
  const id = `c${chartSeq++}`;
  pending.set(id, draw);
  return `<div class="chart" data-chart="${id}"></div>`;
}
function drawCharts(root) {
  for (const el of root.querySelectorAll(".chart[data-chart]")) {
    const draw = pending.get(el.dataset.chart);
    if (draw) el.innerHTML = draw(Math.max(240, Math.floor(el.clientWidth)));
  }
}
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => drawCharts(document), 150);
});

const legend = (series) =>
  `<div class="legend">${series.map((s) => `<span><i style="background:${COLORS[s.color] || s.color}"></i>${esc(s.label)}</span>`).join("")}</div>`;

/** A ranked table with inline bars: entries of { label: count }. */
function rankTable(counts, { limit = 12, head = "", empty = "None." } = {}) {
  const rows = Object.entries(counts || {}).sort((a, b) => b[1] - a[1]).slice(0, limit);
  if (!rows.length) return `<p class="dim">${esc(empty)}</p>`;
  const max = rows[0][1];
  return `<table>${head ? `<tr><th>${esc(head)}</th><th class="num">#</th><th style="width:35%"></th></tr>` : ""}${rows
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${fmtInt(v)}</td><td><div class="bar" style="width:${(100 * v) / max}%"></div></td></tr>`)
    .join("")}</table>`;
}

const failed = (part) => part && !Array.isArray(part) && part.error;
const partError = (part) => `<p class="error">Couldn't read this: ${esc(part.error)}</p>`;

// ---- Overview ----

let overviewDays = 14;
async function renderOverview() {
  const el = $("#overview");
  pending.clear();
  el.innerHTML = `<div class="toolbar">Last <select id="days">${[1, 3, 7, 14, 30].map((d) => `<option ${d === overviewDays ? "selected" : ""}>${d}</option>`).join("")}</select> days <button id="reload">Reload</button><span id="gen"></span></div><p class="dim">Loading…</p>`;
  $("#days").onchange = (e) => ((overviewDays = Number(e.target.value)), renderOverview());
  $("#reload").onclick = renderOverview;
  let o;
  try {
    o = await api(`/api/overview?days=${overviewDays}`);
  } catch (e) {
    el.querySelector("p").outerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  $("#gen").textContent = `as of ${fmtTime(o.generatedAt)} (cached 2 min)`;
  const s = o.shares;
  const totals = failed(s) ? {} : s.days.reduce((t, d) => {
    for (const k of ["created", "published", "refused", "failed", "clientFailures"]) t[k] = (t[k] || 0) + d[k];
    return t;
  }, {});
  const q = o.quota;
  const panels = [];
  panels.push(`<div class="panel wide"><div class="stats">
    <div class="stat"><b>${failed(q) ? "?" : `${fmtInt(q.used)} / ${fmtInt(q.cap)}`}</b><span>shares today (UTC), daily cap</span>
      ${failed(q) ? "" : `<div class="meter"><div style="width:${Math.min(100, (100 * q.used) / q.cap)}%;background:${q.used >= q.cap ? "var(--bad)" : q.used > q.cap * 0.8 ? "var(--warn)" : "var(--ok)"}"></div></div>`}</div>
    <div class="stat"><b>${fmtInt(totals.published)}</b><span>clips published</span></div>
    <div class="stat"><b>${fmtInt(totals.refused)}</b><span>refused</span></div>
    <div class="stat"><b class="${totals.failed ? "sev-ERROR" : ""}">${fmtInt(totals.failed)}</b><span>server failures</span></div>
    <div class="stat"><b class="${totals.clientFailures ? "sev-WARNING" : ""}">${fmtInt(totals.clientFailures)}</b><span>browser failures</span></div>
    <div class="stat"><b>${failed(s) || s.medians.doneMs == null ? "–" : `${(s.medians.doneMs / 1000).toFixed(1)} s`}</b><span>median publish time</span></div>
    <div class="stat"><b>${failed(s) ? "–" : fmtBytes(s.medians.bytes)}</b><span>median clip size</span></div>
  </div></div>`);
  if (failed(s)) panels.push(`<div class="panel wide">${partError(s)}</div>`);
  else {
    panels.push(`<div class="panel wide"><h2>Share links per day</h2>${chart((width) => barChart(s.days, [
      { key: "published", label: "published", color: "ok" },
      { key: "refused", label: "refused", color: "warn" },
      { key: "failed", label: "server failure", color: "bad" },
      { key: "clientFailures", label: "browser failure", color: "pink" },
    ], { width }))}</div>`);
    panels.push(`<div class="panel"><h2>Refusals by reason</h2>${rankTable(s.refusals, { empty: "No refusals." })}</div>`);
    panels.push(`<div class="panel"><h2>Browser failures by step</h2>${rankTable(s.clientStages, { empty: "No browser failures." })}
      <h2 style="margin-top:0.8rem">…by browser</h2>${rankTable(s.clientBrowsers, { empty: "–" })}</div>`);
    const scoreRows = s.scores.map((n, i) => ({ day: "", label: (i / 10).toFixed(1), n }));
    panels.push(`<div class="panel"><h2>reCAPTCHA scores (creates)</h2>${chart((width) => barChart(scoreRows, [{ key: "n", label: "creates by score (0 = bot, 1 = person; < 0.5 refused)", color: "info" }], { width, height: 120 }))}</div>`);
  }
  const lo = o.liveOpens;
  if (failed(lo)) panels.push(`<div class="panel wide"><h2>Lives opened</h2>${partError(lo)}</div>`);
  else {
    panels.push(`<div class="panel"><h2>Lives opened per day (not localhost)</h2>${chart((width) => barChart(lo.days, [{ key: "opens", label: "viewer loads of a live's index.json", color: "pink" }], { width, height: 120 }))}</div>`);
    panels.push(`<div class="panel"><h2>Most opened lives</h2>${rankTable(lo.lives, { empty: "No opens." })}</div>`);
    panels.push(`<div class="panel"><h2>Opened from</h2>${rankTable(lo.sites, { empty: "–" })}</div>`);
  }
  const reqColor = { "2xx": "ok", "3xx": "info", "4xx": "warn", "5xx": "bad" };
  panels.push(`<div class="panel wide"><h2>Signer requests (${overviewDays > 2 ? "per 6 h" : "per hour"}, by status class)</h2>${
    failed(o.requests) ? partError(o.requests)
      : chart((width) => lineChart(o.requests.map((r) => ({ label: r.labels.response_code_class || "?", color: reqColor[r.labels.response_code_class] || "dim", points: r.points })), { width }))
  }</div>`);
  panels.push(`<div class="panel"><h2>Signer latency, p95</h2>${failed(o.latency) ? partError(o.latency) : chart((width) => lineChart(o.latency.map((l) => ({ label: "p95", color: "info", points: l.points })), { width, unit: " ms" }))}</div>`);
  panels.push(`<div class="panel"><h2>Signer instances (max)</h2>${failed(o.instances) ? partError(o.instances) : chart((width) => lineChart(o.instances.map((l) => ({ label: l.labels.state || "instances", color: l.labels.state === "idle" ? "dim" : "ok", points: l.points })), { width }))}</div>`);
  panels.push(`<div class="panel"><h2>Bucket sizes</h2>${
    failed(o.storage) ? partError(o.storage)
      : `<table>${Object.entries(o.storage).filter(([b]) => b.startsWith("hasu-")).sort().map(([b, n]) => `<tr><td>${esc(b)}</td><td class="num">${fmtBytes(n)}</td></tr>`).join("")}</table><p class="dim">Measured once a day by Cloud Storage.</p>`
  }</div>`);
  el.innerHTML = el.querySelector(".toolbar").outerHTML + `<div class="grid">${panels.join("")}</div>`;
  drawCharts(el);
  $("#days").onchange = (e) => ((overviewDays = Number(e.target.value)), renderOverview());
  $("#reload").onclick = renderOverview;
}

// ---- Shares ----

let sharesNext = null;
async function renderShares(append = false) {
  const el = $("#shares");
  if (!append) {
    el.innerHTML = `<div class="toolbar"><span id="share-count"></span><button id="share-reload">Reload</button></div><div class="cards"></div><p id="share-more"></p>`;
    $("#share-reload").onclick = () => renderShares();
    sharesNext = null;
  }
  let data;
  try {
    data = await api(`/api/shares?limit=48${append && sharesNext ? `&before=${encodeURIComponent(sharesNext)}` : ""}`);
  } catch (e) {
    $("#share-more").innerHTML = `<span class="error">${esc(e.message)}</span>`;
    return;
  }
  $("#share-count").textContent = `${fmtInt(data.total)} shares, newest first (a takedown moves a share to the top)`;
  const cards = el.querySelector(".cards");
  for (const s of data.items) cards.insertAdjacentHTML("beforeend", shareCard(s));
  sharesNext = data.next;
  $("#share-more").innerHTML = sharesNext ? `<button id="more">Older</button>` : "";
  if (sharesNext) $("#more").onclick = () => renderShares(true);
}

function shareCard(s) {
  const removed = s.status === "removed";
  const media = s.clipUrl
    ? `<video src="${esc(s.clipUrl)}" poster="${esc(s.thumbUrl)}" controls preload="none" playsinline></video>`
    : `<div class="blank">${removed ? "removed" : esc(s.status || "no meta")}</div>`;
  const facts = [
    s.live && `${esc(s.live)} @ ${fmtClock(Number(s.t) || 0)}`,
    s.seconds && `${esc(s.seconds)} s`,
    s.width && `${esc(s.width)}×${esc(s.height)}`,
    s.bytes && fmtBytes(s.bytes),
    s.addAudio ? "offline render" : s.mime && "recorded",
    s.cast && `cast ${esc(s.cast)}`,
  ].filter(Boolean).join(" · ");
  return `<div class="card ${removed ? "removed" : ""}" data-id="${esc(s.id)}">${media}<div class="body">
    <div class="title">${esc(s.title || s.id)} <span class="pill ${esc(s.status)}">${esc(s.status || "?")}</span></div>
    <div class="meta">${facts}</div>
    <div class="meta">${removed ? `removed ${fmtTime(s.removedAt)}${s.removedBy ? ` by ${esc(s.removedBy)}` : ""}${s.reason ? `: ${esc(s.reason)}` : ""}` : `shared ${fmtTime(s.created || s.objectCreated)}`} · <code>${esc(s.id)}</code></div>
    <div class="actions">
      ${removed ? "" : `<a href="${esc(s.shareUrl)}" target="_blank" rel="noopener">share link</a>`}
      <a href="${esc(s.viewerUrl)}" target="_blank" rel="noopener">viewer</a>
      ${removed ? "" : `<button class="danger" data-takedown="${esc(s.id)}">Take down</button>`}
    </div></div></div>`;
}

document.addEventListener("click", async (e) => {
  const id = e.target?.dataset?.takedown;
  if (!id) return;
  const reason = prompt(`Take down share ${id}? Its clip and thumbnail are deleted and the link shows "This clip was removed".\n\nReason (kept in the tombstone and the audit log):`);
  if (reason === null) return;
  e.target.disabled = true;
  try {
    await api(`/api/shares/${id}/takedown`, { method: "POST", body: { reason } });
    const card = document.querySelector(`.card[data-id="${id}"]`);
    card.classList.add("removed");
    card.querySelector("video")?.replaceWith(Object.assign(document.createElement("div"), { className: "blank", textContent: "removed" }));
    e.target.replaceWith(Object.assign(document.createElement("span"), { className: "dim", textContent: "taken down" }));
  } catch (err) {
    e.target.disabled = false;
    alert(`Takedown failed: ${err.message}`);
  }
});

// ---- Events ----

async function renderEvents() {
  const el = $("#events");
  const sev = el.dataset.sev || "WARNING";
  const hours = el.dataset.hours || "72";
  el.innerHTML = `<div class="toolbar">
    <select id="ev-sev">${["WARNING", "ERROR", "INFO"].map((s) => `<option value="${s}" ${s === sev ? "selected" : ""}>${s === "INFO" ? "everything" : `${s} and up`}</option>`).join("")}</select>
    in the last <select id="ev-hours">${[24, 72, 168, 720].map((h) => `<option value="${h}" ${String(h) === hours ? "selected" : ""}>${h < 168 ? `${h} h` : `${h / 24} days`}</option>`).join("")}</select>
    <button id="ev-reload">Reload</button></div><p class="dim">Loading…</p>`;
  $("#ev-sev").onchange = (e) => ((el.dataset.sev = e.target.value), renderEvents());
  $("#ev-hours").onchange = (e) => ((el.dataset.hours = e.target.value), renderEvents());
  $("#ev-reload").onclick = renderEvents;
  let data;
  try {
    data = await api(`/api/events?severity=${sev}&hours=${hours}`);
  } catch (e) {
    el.querySelector("p").outerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  const rows = data.events.map((ev) => {
    const { timestamp, severity, trace, message, ...rest } = ev;
    return `<tr><td class="dim" style="white-space:nowrap">${fmtTime(timestamp)}</td><td class="sev-${esc(severity)}">${esc(severity)}</td>
      <td><details><summary>${esc(message || ev.event)}</summary><pre>${esc(JSON.stringify(rest, null, 2))}</pre></details></td></tr>`;
  });
  el.querySelector("p").outerHTML = rows.length
    ? `<table><tr><th>When</th><th>Severity</th><th>What</th></tr>${rows.join("")}</table>`
    : `<p class="dim">Nothing in this window.</p>`;
}

// ---- sign-in and tabs ----

const RENDER = { overview: renderOverview, shares: renderShares, events: renderEvents };
const loaded = new Set();
function showTab(tab) {
  for (const b of document.querySelectorAll("nav button")) b.classList.toggle("on", b.dataset.tab === tab);
  for (const t of Object.keys(RENDER)) $(`#${t}`).hidden = t !== tab;
  if (!loaded.has(tab)) loaded.add(tab), RENDER[tab]();
  history.replaceState(null, "", `#${tab}`);
}
for (const b of document.querySelectorAll("nav button")) b.onclick = () => showTab(b.dataset.tab);

function showSignIn(error = "") {
  $("nav").hidden = true;
  $("#who").innerHTML = "";
  for (const t of Object.keys(RENDER)) $(`#${t}`).hidden = true;
  loaded.clear();
  $("#signin").hidden = false;
  $("#signin-error").textContent = error;
  const { clientId, devLogin } = document.body.dataset;
  if (devLogin) {
    $("#gsi").innerHTML = `<button id="dev">Dev sign-in (localhost only)</button>`;
    $("#dev").onclick = () => signIn("/auth/dev", {});
    return;
  }
  if (!clientId) {
    $("#gsi").innerHTML = `<p class="error">GOOGLE_CLIENT_ID isn't set on the service.</p>`;
    return;
  }
  const start = () => {
    google.accounts.id.initialize({ client_id: clientId, callback: (r) => signIn("/auth/google", { credential: r.credential }), auto_select: true });
    google.accounts.id.renderButton($("#gsi"), { theme: "filled_black", size: "large", text: "signin_with" });
    google.accounts.id.prompt();
  };
  if (window.google?.accounts?.id) start();
  else window.addEventListener("load", start, { once: true });
}

async function signIn(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showSignIn(data.error || `HTTP ${res.status}`);
  start();
}

async function start() {
  let me;
  try {
    me = await api("/api/me");
  } catch {
    return; // api() showed the sign-in
  }
  $("#signin").hidden = true;
  $("nav").hidden = false;
  $("#who").innerHTML = `<span>${esc(me.email)}</span><button id="out">Sign out</button>`;
  $("#out").onclick = async () => {
    window.google?.accounts?.id?.disableAutoSelect();
    await fetch("/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    showSignIn();
  };
  const tab = location.hash.slice(1);
  showTab(RENDER[tab] ? tab : "overview");
}

start();
