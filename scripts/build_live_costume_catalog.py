#!/usr/bin/env python3
"""Build the costume catalog behind the choreo viewer's cast editor (src/live/CastEditor.tsx).

Every costume model in the game's masterdata, with whether the viewer can load it and where it was
worn. The editor lists a character's costumes from it, greys out the ones that aren't exported for the
viewer yet, and labels each with its masterdata series name (`ライブ衣装01`, "Live costume 01"). The
data has no costume's own title or song, so the editor doesn't make one up.

Inputs:
  .inspect-tmp/gam0454/dl/masterdata-decoded/costumemodels.tsv
      one row per model (3d_costume_<id>): id, Japanese name (`ライブ衣装01_日野下花帆`),
      character id, series id, hairstyle variant (plus EXTRA_COSTUMES below: story costumes it omits)
  .inspect-tmp/gam0454/dl/masterdata-decoded/costumes.tsv
      series id -> Japanese series name (`ライブ衣装01`); SERIES_EN below has the English
  gs://hasu-web-reader-assets/live/costume/<id>/<id>_avatar.json and live/face/<id>_face.json
      what the viewer needs to draw a costume with its face (export_live_costume.py,
      export_live_avatar.py, export_live_face.py)
  gs://hasu-web-reader-assets/live/*/index.json (or public/assets/live with --local)
      the costumes each live's members wore
  gs://hasu-web-reader-assets/live/costume-thumb/<id>.webp
      the editor's thumbnails, where rendered (costume_thumbs_driver.js, costume_thumbs_receiver.py)

Writes public/data/live_costumes.json. Re-run after exporting costumes or lives.

Usage:
  uv run scripts/build_live_costume_catalog.py
  uv run scripts/build_live_costume_catalog.py --local     # exported lives and costumes from public/assets/live
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_live_index import BUCKET, DATA, LOCAL_LIVE, ROOT, exported_lives  # noqa: E402

MASTERDATA = DATA / ".inspect-tmp" / "gam0454" / "dl" / "masterdata-decoded"
OUT_JSON = ROOT / "public" / "data" / "live_costumes.json"

# costumes.tsv's series names in English (the editor's labels; the Japanese name is kept too).
SERIES_EN = {
    1001: "Winter uniform (indoor shoes)",
    1002: "Summer uniform (indoor shoes)",
    1003: "Summer uniform (loafers)",
    1004: "Gym clothes (winter)",
    1005: "Gym clothes (summer)",
    1006: "Winter uniform (loafers)",
    1007: "School coat",
    1008: "Winter uniform (no armband)",
    1009: "Mizukawa High uniform",
    1010: "Mizukawa High uniform (coat)",
    1011: "Hoodie uniform (indoor shoes)",
    1012: "Hoodie uniform (loafers)",
    2001: "Skating wear (practice)",
    2002: "Helper's outfit (winter)",
    2003: "Bath",
    2004: "Loungewear (spring/summer)",
    2006: "Skating wear",
    2007: "Casual wear, no bag (spring/summer)",
    2008: "Loungewear (autumn/winter)",
    2009: "Skating wear (performance)",
    2014: "Swimsuit",
    2015: "Tsuzuri's borrowed pajamas",
    2016: "Helper's outfit (summer)",
    2017: "Loungewear without hair ornament (spring/summer)",
    2019: "Yunokuni Tenshō kimono",
    2020: "Casual wear, no coat (autumn/winter)",
    2021: "Casual wear with coat (autumn/winter)",
    2022: "Casual wear, no hat (spring/summer)",
    2023: "Casual wear, university (autumn/winter)",
    2024: "Casual wear, university (autumn/winter, story hat)",
    3001: "Live costume 01",
    3002: "Live costume 02",
    3003: "Live costume 03",
    3004: "Live costume 04",
    3005: "Live costume 05",
    3006: "Live costume 06",
    3007: "Live costume 07",
    3008: "Unit's traditional costume",
    3009: "Training wear (spring/summer)",
    3010: "Live costume 08",
    3011: "Live costume 09",
    3012: "Live costume 10",
    3013: "Live costume 11 (no jacket)",
    3014: "Live costume 11 (jacket)",
    3015: "Training wear (autumn/winter)",
    3016: "Live costume 12",
    3017: "Live costume 13",
    3018: "Live costume 14",
    3019: "Live costume 15",
    3020: "Live costume 18",
    3021: "Live costume 19",
    3022: "Live costume 20 (no chest or waist ribbons)",
    3023: "Live costume 20 (no waist ribbon)",
    3024: "Live costume 20",
    3025: "Live costume 21",
    3026: "Live costume 22",
    3027: "Live costume 23",
    3028: "Live costume 24",
    3029: "Live costume 25",
    3030: "Live costume 26",
    3031: "Live costume 27",
    3032: "Fes winter uniform (loafers)",
    3033: "Live costume 28",
}

# Costume models the story uses that costumemodels.tsv doesn't list, as its rows (id, name, character,
# series, hairstyle): the 106th-term members' uniforms, filed under NPC character ids in the costume id
# (9012 Maika = masterdata character 1054, 9013 Aoi = 1055; story part 10501291).
EXTRA_COSTUMES = [
    ["1001901201", "制服(冬)_上靴_錦上マイカ", "9012", "1001", "1"],
    ["1001901301", "制服(冬)_上靴_令沢葵", "9013", "1001", "1"],
]


def read_tsv(path: Path) -> list[list[str]]:
    """decode_masterdata.py's TSV: a header of column hashes, then one row per record."""
    if not path.exists():
        sys.exit(f"{path} not found (decode the masterdata with .inspect-tmp/tools/decode_masterdata.py)")
    return [line.split("\t") for line in path.read_text(encoding="utf-8").splitlines()[1:] if line]


def exported_costumes(local: bool) -> tuple[set[str], set[str]]:
    """Costume ids the viewer can draw (model, avatar and face exported: what LiveStage.loadRig needs), and
    those with a thumbnail."""
    if local:
        costume = LOCAL_LIVE / "costume"
        models = {p.parent.name for p in costume.glob("*/*.glb") if p.name == f"{p.parent.name}.glb"}
        avatars = {p.parent.name for p in costume.glob("*/*_avatar.json")}
        faces = {p.name.removesuffix("_face.json") for p in (LOCAL_LIVE / "face").glob("*_face.json")}
        thumbs = {p.stem for p in (LOCAL_LIVE / "costume-thumb").glob("*.webp")}
    else:
        def ls(pattern: str) -> list[str]:
            r = subprocess.run(["gcloud", "storage", "ls", f"{BUCKET}/live/{pattern}"], capture_output=True, text=True)
            if r.returncode and "matched no objects" not in r.stderr:
                sys.exit(f"gcloud storage ls {pattern} failed (not writing a catalog without the bucket):\n{r.stderr}")
            return r.stdout.split()

        models = {url.split("/")[-2] for url in ls("costume/*/*.glb") if url.endswith(f"/{url.split('/')[-2]}.glb")}
        avatars = {url.split("/")[-2] for url in ls("costume/*/*_avatar.json")}
        faces = {url.split("/")[-1].removesuffix("_face.json") for url in ls("face/*_face.json")}
        thumbs = {url.split("/")[-1].removesuffix(".webp") for url in ls("costume-thumb/*.webp")}
    return models & avatars & faces, thumbs


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--local", action="store_true", help="read costumes and lives from public/assets/live")
    ap.add_argument("--masterdata", type=Path, default=MASTERDATA, help="decoded masterdata folder")
    args = ap.parse_args()

    series = {int(r[0]): r[1] for r in read_tsv(args.masterdata / "costumes.tsv")}
    exported, thumbs = exported_costumes(args.local)

    lives = exported_lives(args.local)
    worn: dict[str, list[str]] = {}
    titles: dict[str, str] = {}
    for live_id, index in lives.items():
        titles[live_id] = index.get("title", live_id)
        for m in index.get("members", []):
            for c in m.get("costumes", []):
                uses = worn.setdefault(c["costume"], [])
                if live_id not in uses:
                    uses.append(live_id)

    costumes = []
    models = read_tsv(args.masterdata / "costumemodels.tsv")
    listed = {r[0] for r in models}
    stale = [r[0] for r in EXTRA_COSTUMES if r[0] in listed]
    if stale:
        print(f"note: costumemodels.tsv now lists {', '.join(stale)}; drop them from EXTRA_COSTUMES", file=sys.stderr)
    for r in models + [r for r in EXTRA_COSTUMES if r[0] not in listed]:
        model_id, name, cid, series_id, hair = r[0], r[1], int(r[2]), int(r[3]), int(r[4])
        cid_name = f"3d_costume_{model_id}"
        costumes.append({
            "id": cid_name,
            "characterId": cid,
            "seriesId": series_id,
            "hair": hair,
            "nameJa": name,
            "exported": cid_name in exported,
            "thumb": cid_name in thumbs,
            "wornIn": sorted(worn.get(cid_name, [])),
        })
    missing = sorted(set(worn) - {c["id"] for c in costumes})
    if missing:
        print(f"warning: worn but not in costumemodels.tsv: {', '.join(missing)}", file=sys.stderr)
    costumes.sort(key=lambda c: (c["characterId"], c["seriesId"], c["hair"]))
    used = {c["seriesId"] for c in costumes}
    out = {
        "source": "scripts/build_live_costume_catalog.py",
        "series": {str(k): {"ja": v, "en": SERIES_EN.get(k, v)} for k, v in sorted(series.items()) if k in used},
        "lives": dict(sorted(titles.items())),
    }
    # one costume per line: small, and diffs stay readable
    head = json.dumps(out, ensure_ascii=False, indent=1)[:-2]
    rows = ",\n".join("  " + json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in costumes)
    OUT_JSON.write_text(f'{head},\n "costumes": [\n{rows}\n ]\n}}\n', encoding="utf-8")
    n_exp = sum(c["exported"] for c in costumes)
    print(f"{OUT_JSON.relative_to(ROOT)}: {len(costumes)} costumes, {n_exp} exported, {len(worn)} worn in a live")


if __name__ == "__main__":
    main()
