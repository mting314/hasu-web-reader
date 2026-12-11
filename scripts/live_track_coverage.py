#!/usr/bin/env python3
"""Which kinds of Timeline tracks a live's 3d_timelines use, and whether any exporter reads them.

The live exporters each port one part of the timelines and pass over every other track type silently
(export_live_dmx.py reads FixtureSequenceTracks and LightLookAtTracks, export_live_lighting.py the renderer
tracks, ...). A type nothing reads is a part of the show the viewer doesn't play; LightLookAtTrack (lights
turned onto members) went unnoticed that way until a spotlight missed its member. This lists, for every
track type in the live's timelines (sub-timelines and groups expanded, muted tracks left out), how many
tracks and clips it has, in how many timelines, and the exporter that reads it, if any.

Usage (main checkout's uv environment):
  uv run python -I scripts/live_track_coverage.py public/assets/live/fes-20260330 [--stand-in-stages 37,39,38]
The dump is untrusted input: always run with `python -I`.
"""
from __future__ import annotations

import argparse
import collections
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I leaves the script dir off sys.path
import unity_assets as UA  # noqa: E402
from export_live_dmx import find_main  # noqa: E402
from export_live_lighting import STAND_IN_HELP, TimelineReader, stand_in, stand_in_stages  # noqa: E402

# Track type -> the exporter that reads it. Keep this in step with the exporters: a type missing here is
# reported as unread.
READ_BY = {
    "FixtureSequenceTrack": "export_live_dmx.py",
    "LightLookAtTrack": "export_live_dmx.py",
    "RendererTrack": "export_live_lighting.py",
    "AvatarRendererTrack": "export_live_lighting.py",
    "ActiveCameraTrack": "export_live_timeline_camera.py",
    "AnimationTrack": "export_live_timeline_camera.py (camera rigs), export_live_timed.py (timed props), "
                      "export_live_lighting.py (reflection probe intensity); not every target (BGP's monita)",
    "ControlTrack": "(sub-timelines: every exporter follows them)",
}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("live_dir", type=Path, help="live folder with index.json")
    ap.add_argument("--stand-in-stages", type=stand_in_stages, default=[], metavar="NN,NN", help=STAND_IN_HELP)
    a = ap.parse_args()
    main_dir = find_main(Path(__file__).resolve().parent)
    index = UA.BundleIndex(main_dir / ".inspect-tmp" / "ios_index.jsonl")
    live = json.loads((a.live_dir / "index.json").read_text())

    tracks, clips, timelines = collections.Counter(), collections.Counter(), collections.defaultdict(set)
    missing = []
    for tl in sorted({t["timeline"] for t in live["timelines"]}):
        src = stand_in(index, tl, a.stand_in_stages)
        if src is None:
            missing.append(tl)
            continue
        env, _ = index.load_closure(src)
        rd = TimelineReader(env)
        for tl_tt, _offset, _end in rd.sub_timelines():
            for o, tt in rd.tracks(tl_tt):
                cls = rd.script(o) or o.type.name
                tracks[cls] += 1
                clips[cls] += len(tt.get("m_Clips", []))
                timelines[cls].add(tl)

    width = max((len(c) for c in tracks), default=10)
    print(f"{'track type':<{width}}  tracks  clips  timelines  read by")
    for cls, n in tracks.most_common():
        print(f"{cls:<{width}}  {n:6d}  {clips[cls]:5d}  {len(timelines[cls]):9d}  {READ_BY.get(cls, 'NOTHING')}")
    unread = [c for c in tracks if c not in READ_BY]
    if missing:
        print(f"\nnot in the dump: {', '.join(missing)}")
    print(f"\n{len(unread)} track types no exporter reads: {', '.join(sorted(unread)) or '-'}")


if __name__ == "__main__":
    main()
