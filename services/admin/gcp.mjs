// The Google APIs the admin site reads (and, for takedowns, writes), over plain REST with the service
// account's token from the metadata server (or GCP_ACCESS_TOKEN for local runs).
import { randomBytes } from "node:crypto";

export function createMetadataAuth({ fetchImpl = globalThis.fetch, localToken = process.env.GCP_ACCESS_TOKEN || "" } = {}) {
  let token = "";
  let until = 0;
  let inflight = null;
  return async function getAccessToken() {
    if (localToken) return localToken;
    if (token && Date.now() < until) return token;
    inflight ??= (async () => {
      const res = await fetchImpl("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
        headers: { "Metadata-Flavor": "Google" },
      });
      if (!res.ok) throw new Error(`metadata token HTTP ${res.status}`);
      const data = await res.json();
      token = data.access_token;
      until = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 300) * 1000;
      return token;
    })().finally(() => (inflight = null));
    return inflight;
  };
}

async function call(fetchImpl, getAccessToken, url, { method = "GET", body, headers = {} } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${await getAccessToken()}`, ...(body && typeof body === "string" ? { "Content-Type": "application/json" } : {}), ...headers },
    body,
  });
  return res;
}

async function callJson(fetchImpl, getAccessToken, url, opts) {
  const res = await call(fetchImpl, getAccessToken, url, opts);
  if (!res.ok) throw new Error(`${opts?.method || "GET"} ${url.split("?")[0]}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export function createGcs({ getAccessToken, fetchImpl = globalThis.fetch }) {
  const api = "https://storage.googleapis.com";
  const obj = (bucket, key) => `${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}`;
  return {
    /** Every object matching `glob` under `prefix`: [{ name, timeCreated, updated, size }]. */
    async list(bucket, prefix, glob) {
      const out = [];
      let pageToken = "";
      do {
        const q = new URLSearchParams({ prefix, fields: "items(name,timeCreated,updated,size),nextPageToken", maxResults: "1000" });
        if (glob) q.set("matchGlob", glob);
        if (pageToken) q.set("pageToken", pageToken);
        const page = await callJson(fetchImpl, getAccessToken, `${api}/storage/v1/b/${encodeURIComponent(bucket)}/o?${q}`);
        out.push(...(page.items || []));
        pageToken = page.nextPageToken || "";
      } while (pageToken);
      return out;
    },
    async readJson(bucket, key) {
      const res = await call(fetchImpl, getAccessToken, `${api}/download/storage/v1/b/${obj(bucket, key)}?alt=media`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`GCS read ${key}: HTTP ${res.status}`);
      return res.json();
    },
    async writeJson(bucket, key, value, cacheControl = "no-cache") {
      const boundary = `admin${randomBytes(8).toString("hex")}`;
      const meta = JSON.stringify({ name: key, contentType: "application/json", cacheControl });
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}\r\n--${boundary}--`;
      const res = await call(fetchImpl, getAccessToken, `${api}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=multipart`, {
        method: "POST",
        body: Buffer.from(body),
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      });
      if (!res.ok) throw new Error(`GCS write ${key}: HTTP ${res.status}`);
    },
    /** Delete; a missing object is fine. */
    async remove(bucket, key) {
      const res = await call(fetchImpl, getAccessToken, `${api}/storage/v1/b/${obj(bucket, key)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`GCS delete ${key}: HTTP ${res.status}`);
    },
  };
}

/** Cloud Logging entries:list, newest first, up to `max` entries over as many pages as that takes. */
export function createLogging({ project, getAccessToken, fetchImpl = globalThis.fetch }) {
  return async function entries(filter, { max = 1000, order = "timestamp desc" } = {}) {
    const out = [];
    let pageToken;
    do {
      const page = await callJson(fetchImpl, getAccessToken, "https://logging.googleapis.com/v2/entries:list", {
        method: "POST",
        body: JSON.stringify({ resourceNames: [`projects/${project}`], filter, orderBy: order, pageSize: Math.min(1000, max - out.length), pageToken }),
      });
      out.push(...(page.entries || []));
      pageToken = page.nextPageToken;
    } while (pageToken && out.length < max);
    return out;
  };
}

/** Cloud Monitoring timeSeries.list for one metric filter, aligned into `alignSec` buckets and summed by `groupBy`. */
export function createMonitoring({ project, getAccessToken, fetchImpl = globalThis.fetch, clock = () => Date.now() }) {
  return async function series(filter, { hours = 24, alignSec = 3600, aligner = "ALIGN_DELTA", reducer = "REDUCE_SUM", groupBy = [] } = {}) {
    const end = new Date(clock());
    const start = new Date(end.getTime() - hours * 3600_000);
    const q = new URLSearchParams({
      filter,
      "interval.startTime": start.toISOString(),
      "interval.endTime": end.toISOString(),
      "aggregation.alignmentPeriod": `${alignSec}s`,
      "aggregation.perSeriesAligner": aligner,
      "aggregation.crossSeriesReducer": reducer,
    });
    for (const g of groupBy) q.append("aggregation.groupByFields", g);
    const out = [];
    let pageToken = "";
    do {
      if (pageToken) q.set("pageToken", pageToken);
      const page = await callJson(fetchImpl, getAccessToken, `https://monitoring.googleapis.com/v3/projects/${project}/timeSeries?${q}`);
      out.push(...(page.timeSeries || []));
      pageToken = page.nextPageToken || "";
    } while (pageToken);
    // -> [{ labels: {..metric and resource labels..}, points: [[ms, value], ...] oldest first }]
    return out.map((s) => ({
      labels: { ...s.resource?.labels, ...s.metric?.labels },
      points: (s.points || [])
        .map((p) => [Date.parse(p.interval.endTime), Number(p.value.int64Value ?? p.value.doubleValue ?? 0)])
        .reverse(),
    }));
  };
}

/** Today's (UTC) share count from the signer's sharded Firestore counter (share.mjs createFirestoreCounter). */
export function createShareQuota({ project, database, getAccessToken, fetchImpl = globalThis.fetch, shards = 8, clock = () => Date.now() }) {
  const root = `projects/${project}/databases/${database}/documents`;
  return async function used(day = new Date(clock()).toISOString().slice(0, 10)) {
    const names = Array.from({ length: shards }, (_, i) => `${root}/shareQuota/${day}-${i}`);
    const rows = await callJson(fetchImpl, getAccessToken, `https://firestore.googleapis.com/v1/${root}:batchGet`, {
      method: "POST",
      body: JSON.stringify({ documents: names }),
    });
    return rows.reduce((n, r) => n + Number(r.found?.fields?.count?.integerValue ?? 0), 0);
  };
}
