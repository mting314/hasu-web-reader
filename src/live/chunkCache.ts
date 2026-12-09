/**
 * The per-chunk loader behind the motion, lip and sub-bone stores: it keeps the chunks around the
 * playhead and drops far ones, and stays cheap while scrubbing. Before, every prefetch (each frame of
 * a drag, each click on the timeline) started the chunks around that time and never cancelled them,
 * so a fast scrub piled up dozens of downloads, and their parsed copies, at once: enough to run an
 * iPhone out of memory. Now:
 * - only the chunk under the playhead and its neighbours are wanted; a download for any other is aborted;
 * - nothing new starts until the playhead has stayed on a chunk for SETTLE_MS (a drag starts nothing
 *   until it pauses), then at most MAX_INFLIGHT at once, the playhead's chunk first;
 * - a chunk that arrives after the playhead moved away is dropped, and ready chunks further than
 *   KEEP away are evicted;
 * - a failed download is retried after RETRY_MS; a missing lip or sub-bone chunk (404: a live exported
 *   without that data, or past its last chunk) isn't asked for again.
 */
export const RETRY_MS = 3000;
const SETTLE_MS = 100;
const MAX_INFLIGHT = 2;
const KEEP = 3;

export interface ChunkCacheStats {
  ready: number;
  inflight: number;
  /** Bytes of the downloaded chunks held (parsed tracks are views onto them). */
  bytes: number;
  aborted: number;
}

export class ChunkCache<T> {
  private ready = new Map<number, { value: T; bytes: number }>();
  private inflight = new Map<number, AbortController>();
  private failedUntil = new Map<number, number>();
  private center = Number.NaN;
  private centerSince = 0;
  private abortedCount = 0;
  /** Counts chunks that finished loading (the viewer redraws when one lands while paused). */
  version = 0;

  /**
   * missingIsFinal: a 404 means the chunk doesn't exist (lip and sub-bone URLs are guessed; a live may
   * have none). Motion chunks are listed in the index, so a 404 there is retried like any other error.
   */
  constructor(
    private name: string,
    private urlFor: (i: number) => string | null,
    private parse: (buf: ArrayBuffer) => T,
    private missingIsFinal = true,
  ) {}

  get(i: number): T | undefined {
    return this.ready.get(i)?.value;
  }

  has(i: number): boolean {
    return this.ready.has(i);
  }

  /** Called every frame with the chunk under the playhead. */
  prefetch(i: number) {
    const now = performance.now();
    if (i !== this.center) {
      this.center = i;
      this.centerSince = now;
      for (const [j, ac] of this.inflight) {
        if (Math.abs(j - i) > 1) {
          ac.abort();
          this.inflight.delete(j);
          this.abortedCount++;
        }
      }
      for (const j of [...this.ready.keys()]) if (Math.abs(j - i) > KEEP) this.ready.delete(j);
    }
    if (now - this.centerSince < SETTLE_MS) return;
    for (const j of [i, i + 1, i - 1]) {
      if (this.inflight.size >= MAX_INFLIGHT) break;
      this.start(j, now);
    }
  }

  private start(j: number, now: number) {
    if (j < 0 || this.ready.has(j) || this.inflight.has(j) || (this.failedUntil.get(j) ?? 0) > now) return;
    const url = this.urlFor(j);
    if (!url) return;
    const ac = new AbortController();
    this.inflight.set(j, ac);
    fetch(url, { signal: ac.signal })
      .then((r) => {
        if (r.status === 404 && this.missingIsFinal) {
          this.failedUntil.set(j, Infinity);
          return null;
        }
        return r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`));
      })
      .then((buf) => {
        if (this.inflight.get(j) !== ac) return; // aborted meanwhile
        this.inflight.delete(j);
        if (!buf) return; // missing
        if (Math.abs(j - this.center) > KEEP) return; // the playhead moved on
        this.ready.set(j, { value: this.parse(buf), bytes: buf.byteLength });
        this.version++;
      })
      .catch((e: unknown) => {
        if (this.inflight.get(j) === ac) this.inflight.delete(j);
        if (ac.signal.aborted) return;
        console.warn(`[live] ${this.name} chunk ${j}:`, e);
        this.failedUntil.set(j, performance.now() + RETRY_MS);
      });
  }

  stats(): ChunkCacheStats {
    let bytes = 0;
    for (const r of this.ready.values()) bytes += r.bytes;
    return { ready: this.ready.size, inflight: this.inflight.size, bytes, aborted: this.abortedCount };
  }
}
