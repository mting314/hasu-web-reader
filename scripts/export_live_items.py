#!/usr/bin/env python3
"""Export the Fes×LIVE hand props (microphones, fans, ...) the lives use, for the choreo viewer.

Reads each live folder's items.json (scripts/alst_export.py --items), exports every item it names
as 3d_item_<ItemId:D9> with export_costume.py (the prefab bundle: its root keeps the grip offset,
which the game keeps too: ItemManipulator.CreateItemObject instantiates the prefab under the
manipulator, and ItemSyncTransform moves only the manipulator), and writes <out>/items.json, the
item records the viewer needs: {"format", "items": {id: {"label", "bone" (Unity HumanBodyBones:
10 Head, 17 LeftHand, 18 RightHand), "pose" (liveposes id or null)}}}.

The records come from data_cache/live_items.json, the game's masterdata liveitems table. Rebuild
it from the raw dump with --from-tsv: decrypt liveitems.tsv with .inspect-tmp/tools/hailstorm
(label liveitems.tsv in the R2606002 manifest.sqlite) and decode the table with
.inspect-tmp/tools/decode_masterdata.py; its columns are id, label, bind bone, pose id
(4294967295 = none).

Usage:
  uv run scripts/export_live_items.py public/assets/live/fes-20251031 [...] --out public/assets/live/item
  uv run scripts/export_live_items.py --from-tsv <decoded liveitems.tsv>
"""
from __future__ import annotations

import argparse
import csv
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TABLE = HERE.parent / "data_cache" / "live_items.json"
NO_POSE = 4294967295


def table_from_tsv(path: Path) -> dict:
    with open(path, encoding="utf-8") as f:
        rows = list(csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE))[1:]
    return {r[0]: {"label": r[1], "bone": int(r[2]), "pose": None if int(r[3]) == NO_POSE else int(r[3])}
            for r in rows}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("lives", nargs="*", type=Path, help="live folders with items.json")
    ap.add_argument("--out", type=Path, default=Path("public/assets/live/item"))
    ap.add_argument("--index", help="bundle index (export_costume.py's default if omitted)")
    ap.add_argument("--from-tsv", type=Path, help="rebuild data_cache/live_items.json from a decoded liveitems.tsv")
    a = ap.parse_args()

    if a.from_tsv:
        table = table_from_tsv(a.from_tsv)
        TABLE.write_text(json.dumps(table, ensure_ascii=False, indent=1) + "\n")
        print(f"wrote {TABLE} ({len(table)} items)")
        if not a.lives:
            return
    table = json.loads(TABLE.read_text())

    used: set[int] = set()
    for live in a.lives:
        items = json.loads((live / "items.json").read_text())
        used |= {e["item"] for entries in items["members"].values() for e in entries}
    missing = sorted(i for i in used if str(i) not in table)
    if missing:
        sys.exit(f"items not in {TABLE.name}: {missing}")

    ids = [f"3d_item_{i:09d}" for i in sorted(used)]
    cmd = [sys.executable, str(HERE / "export_costume.py"), *ids, "--out", str(a.out)]
    if a.index:
        cmd += ["--index", a.index]
    subprocess.run(cmd, check=True)

    manifest_path = a.out / "items.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {"format": "live-item-table/1", "items": {}}
    manifest["items"].update({str(i): table[str(i)] for i in sorted(used)})
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")))
    print(f"wrote {manifest_path} ({len(manifest['items'])} items)")


if __name__ == "__main__":
    main()
