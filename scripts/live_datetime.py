#!/usr/bin/env python3
"""Write a live's wall clock into its index.json (`dateTime`), from the recording's DateTimeReceiver.

Venues with time-driven objects (Inspix.TimedAsset: DigitalClock, AnalogClock,
PlayableDirectorTimedTrigger; 3d_stage_02's fountain clocks and Shinkansen) run on the time the stream
sends: Prefabs/TimedAsset/DateTimeReceiver -> DateTimeProvider (AtelierDateTimeProvider's useDummyTime is
off in the shipped scene) -> the observers. That time is the broadcast's own clock (JST):
- MRS recordings: a payload type 10 RPC `ReceiveTime` with one byte[4] (day of month, hour, minute,
  second; e.g. 1f 14 00 25 = the 31st, 20:00:37), once a second. Against the export's clock (index.json
  `clock`: send ms at timeline 0, video - timeline per probe) it runs 0.2-1.2 s behind over all of
  104期 TWINKLE STAR FESTIVAL!! (4,766 samples): whole seconds, truncated, plus ~0.2 s latency.
- ALST recordings: a 16-byte DateTimeConvert update (DateTime ticks, double SyncTime). Not needed yet.

Writes index.json `dateTime`: {"epochMsAtVideo0": the wall clock at video time 0 (ms since the epoch),
"utcOffsetMinutes": 540}, fitted as the median of (stream time + 0.5 s - video time) over the samples
(the +0.5 s centres the truncated seconds). The viewer adds the playhead to it.

Usage:
  uv run python -I scripts/live_datetime.py <mrs dir> public/assets/live/<live>
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import statistics
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mrs_export import records  # noqa: E402

JST = dt.timezone(dt.timedelta(hours=9))
RECEIVE_TIME = b"ReceiveTime"


def video_seconds(timeline_s: float, sync: list[list[float]]) -> float:
    """index.json clock.sync: [[timeline s, video - timeline s], ...] probes, interpolated (held at the ends)."""
    if not sync:
        return timeline_s
    if timeline_s <= sync[0][0]:
        return timeline_s + sync[0][1]
    for (t0, d0), (t1, d1) in zip(sync, sync[1:]):
        if timeline_s <= t1:
            return timeline_s + d0 + (d1 - d0) * (timeline_s - t0) / (t1 - t0)
    return timeline_s + sync[-1][1]


def mrs_samples(mrs_dir: Path, year: int, month: int) -> list[tuple[float, dt.datetime]]:
    """-> [(timeline s, stream wall time)] from the ReceiveTime RPCs (RPC name, u32 data length, object[] count,
    0xc7 byte[] tag, u32 length 4, then day, hour, minute, second)."""
    out = []
    for seg in sorted(mrs_dir.glob("segment_*.ias")):
        for t_ms, ptype, body in records(seg.read_bytes())[1]:
            if ptype != 10 or RECEIVE_TIME not in body:
                continue
            i = body.index(RECEIVE_TIME) + len(RECEIVE_TIME) + 4 + 4 + 1 + 4
            if len(body) < i + 4:
                continue
            day, hh, mm, ss = body[i:i + 4]
            try:
                out.append((t_ms / 1000, dt.datetime(year, month, day, hh, mm, ss, tzinfo=JST)))
            except ValueError:
                continue
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("recording", type=Path, help="the MRS recording folder (segment_*.ias)")
    ap.add_argument("live", type=Path, help="the exported live folder (its index.json gets dateTime)")
    a = ap.parse_args()
    index_path = a.live / "index.json"
    index = json.loads(index_path.read_text())
    start = dt.datetime.fromisoformat(index["liveStart"].replace("Z", "+00:00")).astimezone(JST)
    samples = mrs_samples(a.recording, start.year, start.month)
    if not samples:
        sys.exit("no ReceiveTime in the recording")
    sync = (index.get("clock") or {}).get("sync") or []
    epochs = [(w.timestamp() + 0.5 - video_seconds(t, sync)) * 1000 for t, w in samples]
    epoch = statistics.median(epochs)
    spread = (max(epochs) - min(epochs)) / 1000
    index["dateTime"] = {"epochMsAtVideo0": round(epoch), "utcOffsetMinutes": 540}
    index_path.write_text(json.dumps(index, indent=1, ensure_ascii=False))
    at0 = dt.datetime.fromtimestamp(epoch / 1000, JST)
    print(f"{len(samples)} ReceiveTime samples (spread {spread:.2f} s): video 0 = {at0.isoformat(timespec='milliseconds')}")


if __name__ == "__main__":
    main()
