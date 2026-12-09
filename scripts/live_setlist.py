#!/usr/bin/env python3
"""Label the setlist in a live's index.json from the iOS bundle index.

alst_export.py records which stage timeline (3d_timeline_NNNNNNNNNN) the TimelineReceiver started
and when. A timeline bundle's dependencies are Timeline playables named after the song or
segment, e.g. `__aishii_2603root_copied_aishii_2603.playable`, so the label is the common stem
(`aishii_2603`). Timelines with cameras/animators are songs; the small ones are talk/MC parts.

Afterwards run live_song_titles.py for the songs' official Japanese/English titles (llernote's).

Usage: live_setlist.py <index.json> [--bundle-index <ios_index.jsonl>]
"""
from __future__ import annotations

import argparse
import collections
import json
import re
from pathlib import Path

# The bundle index lives in the main checkout: this checkout, or the one a worktree hangs under.
DEFAULT_INDEX = next(
    (p / ".inspect-tmp" / "ios_index.jsonl" for p in Path(__file__).resolve().parents
     if (p / ".inspect-tmp" / "ios_index.jsonl").exists()),
    Path(".inspect-tmp/ios_index.jsonl"),
)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("index", type=Path)
    ap.add_argument("--bundle-index", type=Path, default=DEFAULT_INDEX)
    a = ap.parse_args()

    rows = [json.loads(l) for l in a.bundle_index.open()]
    by_cab = {c.split(".")[0]: r for r in rows for c in r["cabs"]}
    by_container = {c: r for r in rows for c in r["containers"]}

    live = json.loads(a.index.read_text())
    for tl in live["timelines"]:
        old_label = tl.get("label")
        rec = by_container.get(tl["timeline"])
        if not rec:
            tl["label"], tl["kind"] = tl["timeline"], "unknown"
            continue
        stems = collections.Counter()
        for dep in rec["deps"]:
            for c in by_cab.get(dep, {}).get("containers", []):
                m = re.match(r"__(.+?)(?:root|common|ch|cam|bg|fs|mfs|effect|audience|pinspot|screen)?_copied_(.+)\.playable$", c)
                if m:
                    stems[m.group(2)] += 1
        song = rec["types"].get("Camera", 0) > 0
        tl["label"] = stems.most_common(1)[0][0] if stems else tl["timeline"]
        tl["kind"] = "song" if song else "talk"
        if tl["label"] != old_label or not song:
            for k in ("songId", "titleJa", "titleEn"):
                tl.pop(k, None)  # live_song_titles.py sets them again
    a.index.write_text(json.dumps(live, indent=1, ensure_ascii=False))
    for tl in live["timelines"]:
        m, s = divmod(int(max(0, tl["start"])), 60)
        title = f"{tl['titleEn']} / {tl.get('titleJa', '')}" if tl.get("titleEn") else ("(run live_song_titles.py)" if tl["kind"] == "song" else "")
        print(f"{m:3d}:{s:02d}  {tl['kind']:5s} {tl['label']:28s} {title}")


if __name__ == "__main__":
    main()
