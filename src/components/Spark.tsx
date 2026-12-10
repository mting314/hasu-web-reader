import { useState } from "react";

const SPARK_COLOR = "#3987e5"; // the reference palette's slot 1, dark mode (validated on the panel's surface)

/**
 * One metric over the diagnostics panels' timeline (a sample every 500 ms), like Activity Monitor's graphs:
 * an area from a zero baseline, the current value and the peak in the header, and a crosshair with the value
 * at that moment on hover. Used by the choreo viewer's and the story reader's diagnostics panels.
 */
export function Spark<T extends { at: number }>({ label, history, pick, format }: {
  label: string;
  /** Samples, oldest first; `at` is performance.now(). */
  history: T[];
  pick: (s: T) => number;
  format: (v: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 100;
  const H = 30;
  const values = history.map(pick);
  const max = Math.max(1e-9, ...values) * 1.1;
  const n = values.length;
  const x = (i: number) => (n <= 1 ? W : (i / (n - 1)) * W);
  const y = (v: number) => H - (v / max) * (H - 2) - 1;
  const line = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join("");
  const area = n ? `${line}L${x(n - 1).toFixed(2)},${H}L${x(0).toFixed(2)},${H}Z` : "";
  const shown = hover !== null && hover < n ? hover : n - 1;
  const ago = hover !== null && n ? Math.round((history[n - 1].at - history[shown].at) / 1000) : 0;
  return (
    <div>
      <div className="flex justify-between gap-1 text-[10px] text-slate-400">
        <span className="truncate">{label}</span>
        <span className="shrink-0 font-mono text-slate-200">
          {n ? format(values[shown]) : "–"}
          {hover !== null && n ? <span className="text-slate-500"> {ago} s ago</span> : n ? <span className="text-slate-500"> · peak {format(Math.max(...values))}</span> : null}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="h-[30px] w-full touch-pan-y rounded-sm bg-slate-900/80"
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setHover(Math.round(((e.clientX - r.left) / r.width) * (n - 1)));
        }}
        onPointerLeave={() => setHover(null)}
        role="img"
        aria-label={`${label}: ${n ? format(values[n - 1]) : "no data yet"}`}
      >
        {n > 1 && <path d={area} fill={SPARK_COLOR} fillOpacity={0.25} />}
        {n > 1 && <path d={line} fill="none" stroke={SPARK_COLOR} strokeWidth={2} vectorEffect="non-scaling-stroke" />}
        {hover !== null && n > 1 && (
          <line x1={x(shown)} x2={x(shown)} y1={0} y2={H} stroke="#cbd5e1" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        )}
      </svg>
    </div>
  );
}
