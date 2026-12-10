#!/usr/bin/env python3
"""Build the live index behind the choreo viewer's Fes×LIVE browser, modelled on the game's archive list.

The game's archive tab (スクールアイドルコネクト → アーカイブ, `Tecotec.SchoolIdolMeetUI` screen
ArchiveList; `SchoolConnectArchiveListPresenter` / `View` / `ViewModel` in the 5.1.0 dump) lists the
API's `get_archive_list` entries (`LiveInfo`) two to a row (`LiveArchiveRowItem`). Each cell
(`LiveArchiveItem.UpdateVisual`) shows the server's thumbnail, the name and the playing time; the
list is filtered by live type and per-character casting and sorted by a server-given field. See
the "Fes×LIVE archive list" notes in CLAUDE.md.

Inputs (all git-ignored):
  .inspect-tmp/llll-alfa/chocoie/archive.json   the API's archive list (all 398 archives: live_type
                                                1 = Fes×LIVE, 2 = With×MEETS)
  data-inspect/mega-metadata/archives/archives_metadata/<archives_id>.json
                                                `get_fes_archive_data` per archive: characters,
                                                live_location_id
  .inspect-tmp/gam0454/dl/masterdata-decoded/livelocations.tsv
                                                venue names by live_location_id
  the feslive thumbnails: MEGA `Assets/llll-assets-feslive.7z` (the asset server's
  /feslive/thumbnail_image/, 29 JPEGs), as the .7z or an extracted folder (--thumbs), and the
  With×MEETS ones: `Assets/llll-assets-with_meets.7z` (/with_meets/thumbnail_image/, 368; --wm-thumbs)
  (the two neither archive has get a stand-in frame from the archive video: withmeets_frame_thumbnail.py)
  the exported lives: gs://hasu-web-reader-assets/live/*/index.json (or public/assets/live with
                                                --local); each is matched to its archive by
                                                `liveStart` = the archive's live_start_time

Writes public/data/live_index.json and public/assets/live/thumbnails/<uuid>.webp. Upload the
thumbnails with `scripts/upload_assets_gcs.sh live/thumbnails`. Re-run after exporting a live.

Usage:
  uv run --group data scripts/build_live_index.py
  uv run --group data scripts/build_live_index.py --local          # exported lives from public/assets/live
  uv run --group data scripts/build_live_index.py --force          # re-encode every thumbnail
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def data_root() -> Path:
    """Where the git-ignored inputs live: this checkout, or the main one when run from a worktree."""
    if (ROOT / ".inspect-tmp").exists():
        return ROOT
    common = subprocess.run(
        ["git", "-C", str(ROOT), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True, text=True,
    ).stdout.strip()
    return Path(common).parent if common else ROOT


DATA = data_root()
ARCHIVE_LIST = DATA / ".inspect-tmp" / "llll-alfa" / "chocoie" / "archive.json"
DETAILS_DIR = DATA / "data-inspect" / "mega-metadata" / "archives" / "archives_metadata"
LOCATIONS = DATA / ".inspect-tmp" / "gam0454" / "dl" / "masterdata-decoded" / "livelocations.tsv"
THUMBS_DEFAULT = DATA / ".inspect-tmp" / "feslive-thumbs" / "dl" / "llll-assets-feslive.7z"
WM_THUMBS_DEFAULT = DATA / ".inspect-tmp" / "withmeets-thumbs" / "dl" / "llll-assets-with_meets.7z"
LOCAL_LIVE = ROOT / "public" / "assets" / "live"
BUCKET = "gs://hasu-web-reader-assets"
OUT_JSON = ROOT / "public" / "data" / "live_index.json"
THUMB_REL = "live/thumbnails"
THUMB_DIR = ROOT / "public" / "assets" / THUMB_REL

FES_LIVE = 1  # LiveType / FilterLiveType.FesLive
WITH_MEETS = 2  # FilterLiveType.WithMeets
JST = timezone(timedelta(hours=9))

# get_archive_list's `filterable_characters` and `sortable_fields`, as the server sent them in the
# 2026-06-22 HAR captures (MEGA Captures/, data-inspect/mega-metadata/captures/). The filter popup
# lists the characters in this order; the sort popup the fields.
FILTERABLE_CHARACTERS = [
    (1052, "セラス"), (1051, "泉"), (1041, "吟子"), (1042, "小鈴"), (1043, "姫芽"),
    (1031, "花帆"), (1032, "さやか"), (1033, "瑠璃乃"), (1021, "梢"), (1022, "綴理"), (1023, "慈"),
]
SORTABLE_FIELDS = [("live_start_time", "日付順"), ("star_count", "With Starの数")]


def parse_time(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def read_json_bytes(raw: bytes):
    if raw[:2] == b"\x1f\x8b":  # the bucket stores JSON gzip-encoded; `gcloud storage cat` keeps it
        raw = gzip.decompress(raw)
    return json.loads(raw)


def exported_lives(local: bool, with_local: bool = False) -> dict[str, dict]:
    """Live id -> its index.json, for every exported live (with_local: the bucket's, then the local
    folder's over them, to preview exports that aren't uploaded yet)."""
    out: dict[str, dict] = {}
    if with_local:
        out = exported_lives(False)
        out.update(exported_lives(True))
        return out
    if local:
        for p in sorted(LOCAL_LIVE.glob("*/index.json")):
            out[p.parent.name] = read_json_bytes(p.read_bytes())
        return out
    ls = subprocess.run(
        ["gcloud", "storage", "ls", f"{BUCKET}/live/*/index.json"], capture_output=True, text=True, check=True
    ).stdout.split()
    for url in sorted(ls):
        live_id = url.rstrip("/").split("/")[-2]
        raw = subprocess.run(["gcloud", "storage", "cat", url], capture_output=True, check=True).stdout
        out[live_id] = read_json_bytes(raw)
    return out


def venue_names() -> dict[int, str]:
    if not LOCATIONS.exists():
        print(f"warning: {LOCATIONS} not found; no venue names", file=sys.stderr)
        return {}
    names = {}
    for line in LOCATIONS.read_text(encoding="utf-8").splitlines()[1:]:
        cols = line.split("\t")
        if len(cols) >= 2 and cols[0].isdigit():
            names[int(cols[0])] = cols[1]
    return names


def thumbnail_reader(src: Path):
    """Return name -> JPEG bytes for the feslive thumbnails (a .7z or an extracted folder)."""
    if src.is_dir():
        files = {p.name: p for p in src.rglob("*.jpg")}
        return lambda name: files[name].read_bytes() if name in files else None
    import tempfile

    import py7zr

    with tempfile.TemporaryDirectory() as tmp, py7zr.SevenZipFile(src) as z:
        z.extractall(path=tmp)
        data = {p.name: p.read_bytes() for p in Path(tmp).rglob("*.jpg")}
    return data.get


def recording_kind(external_link: str | None) -> str | None:
    """ALST (2025-05 on) or Monobit MRS (earlier) live-motion recording, from the list's link."""
    m = re.search(r"/archive/(alst|mrs)/", external_link or "")
    return m[1] if m else None


def gcloud_ls(url: str) -> list[str] | None:
    """`gcloud storage ls <url>`; None when gcloud is missing or the listing fails (gcloud also exits
    non-zero when a wildcard matches nothing, so callers check the parent folder first)."""
    try:
        r = subprocess.run(["gcloud", "storage", "ls", url], capture_output=True, text=True)
    except OSError:
        return None
    return r.stdout.split() if r.returncode == 0 else None


def bucket_videos() -> set[str] | None:
    """archive/hls/<key>/ folders in the bucket that hold a video rendition (a mux-v-*.m3u8 variant
    playlist, so a half-uploaded folder with only the audio or index doesn't count). Every Fes×LIVE
    folder is flat like this (the nested <uuid>/<timestamp>/ layout is only used by other streams).
    None when the bucket can't be listed."""
    if gcloud_ls(f"{BUCKET}/archive/hls/") is None:
        return None
    # the folder lists, so a failed wildcard means no video renditions at all, not "unknown"
    urls = gcloud_ls(f"{BUCKET}/archive/hls/*/mux-v-*.m3u8") or []
    return {m[1] for u in urls if (m := re.search(r"/archive/hls/([^/]+)/", u))}


def previous_videos() -> dict[str, bool]:
    """archiveId -> `video` from the live_index.json being replaced, kept when the bucket isn't listed."""
    try:
        old = json.loads(OUT_JSON.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {e["archiveId"]: e["video"] for e in old.get("lives", []) if e.get("archiveId") and "video" in e}


def video_key(video_url: str | None) -> str | None:
    """`/archive/hls/<key>/index.m3u8` -> `<key>`."""
    m = re.search(r"/archive/hls/([^/]+)/", video_url or "")
    return m[1] if m else None


def bucket_thumbnails() -> set[str]:
    """File names already uploaded to live/thumbnails/ (the local folder is git-ignored, so a fresh
    worktree has none; without this a re-run would write every thumbnail as null)."""
    return {u.rsplit("/", 1)[-1] for u in gcloud_ls(f"{BUCKET}/{THUMB_REL}/") or []}


def viewer_summary(live_id: str, ix: dict) -> dict:
    return {
        "id": live_id,
        "songs": sum(1 for t in ix.get("timelines", []) if t.get("kind") == "song"),
        "members": len(ix.get("members", [])),
    }


def match_archive(live_id: str, ix: dict, archives: list[dict]) -> dict | None:
    if ix.get("liveStart"):
        t = parse_time(ix["liveStart"])
        best = min(archives, key=lambda a: abs(parse_time(a["live_start_time"]) - t))
        if abs(parse_time(best["live_start_time"]) - t) < timedelta(minutes=20):
            return best
    by_name = [a for a in archives if a["name"] == ix.get("title")]
    if len(by_name) == 1:
        return by_name[0]
    m = re.search(r"(\d{8})", live_id)
    if m:
        same_day = [a for a in archives if parse_time(a["live_start_time"]).astimezone(JST).strftime("%Y%m%d") == m[1]]
        if len(same_day) == 1:
            return same_day[0]
    return None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--local", action="store_true", help="read exported lives from public/assets/live, not the bucket")
    ap.add_argument("--with-local", action="store_true",
                    help="the bucket's lives plus public/assets/live's (a preview before uploading; don't commit it)")
    ap.add_argument("--thumbs", type=Path, default=THUMBS_DEFAULT, help="llll-assets-feslive.7z or its extracted folder")
    ap.add_argument("--wm-thumbs", type=Path, default=WM_THUMBS_DEFAULT,
                    help="llll-assets-with_meets.7z (MEGA Assets/; the asset server's /with_meets/) or its extracted folder")
    ap.add_argument("--force", action="store_true", help="re-encode thumbnails that already exist")
    args = ap.parse_args()

    archives = [a for a in json.loads(ARCHIVE_LIST.read_text(encoding="utf-8")) if a["live_type"] in (FES_LIVE, WITH_MEETS)]
    venues = venue_names()
    lives = exported_lives(args.local, args.with_local)
    n_fes = sum(a["live_type"] == FES_LIVE for a in archives)
    print(f"{n_fes} Fes×LIVE and {len(archives) - n_fes} With×MEETS archives, {len(lives)} exported lives")

    viewer_for: dict[str, tuple[str, dict]] = {}
    unmatched = []
    for live_id, ix in lives.items():
        a = match_archive(live_id, ix, archives)
        if a is None:
            unmatched.append(live_id)
        elif a["archives_id"] in viewer_for:
            # two exports for one archive: keep the first on the archive's cell, list the other on its own
            print(f"warning: {live_id} and {viewer_for[a['archives_id']][0]} both match {a['name']}; "
                  f"{live_id} gets its own cell", file=sys.stderr)
            unmatched.append(live_id)
        else:
            viewer_for[a["archives_id"]] = (live_id, ix)

    readers = [thumbnail_reader(p) for p in (args.thumbs, args.wm_thumbs) if p.exists()]
    read_thumb = (lambda name: next((j for r in readers if (j := r(name))), None)) if readers else None
    uploaded = set() if args.local else bucket_thumbnails()
    # --local doesn't touch the bucket; then (or when listing fails) keep the previous index's values
    videos = None if args.local else bucket_videos()
    kept_videos = previous_videos() if videos is None else {}
    if videos is None and not args.local:
        print(f"warning: can't list {BUCKET}/archive/hls/; keeping the previous `video` values "
              f"({len(kept_videos)} archives)", file=sys.stderr)
    if read_thumb is None:
        print(f"warning: {args.thumbs} / {args.wm_thumbs} not found; only thumbnails already exported or uploaded are listed", file=sys.stderr)
    from PIL import Image

    entries = []
    for a in sorted(archives, key=lambda a: a["live_start_time"]):
        details_path = DETAILS_DIR / f"{a['archives_id']}.json"
        details = json.loads(details_path.read_text(encoding="utf-8")) if details_path.exists() else {}
        thumb_name = (a.get("thumbnail_image_url") or "").rsplit("/", 1)[-1]
        thumb = None
        if thumb_name:
            dest = THUMB_DIR / (Path(thumb_name).stem + ".webp")
            if (dest.exists() or dest.name in uploaded) and not args.force:
                thumb = f"{THUMB_REL}/{dest.name}"
            elif read_thumb and (jpg := read_thumb(thumb_name)):
                dest.parent.mkdir(parents=True, exist_ok=True)
                with Image.open(io.BytesIO(jpg)) as im:
                    im.convert("RGB").save(dest, "WEBP", quality=85, method=6)
                thumb = f"{THUMB_REL}/{dest.name}"
            elif dest.exists() or dest.name in uploaded:
                # --force with nothing to re-encode: a stand-in (withmeets_frame_thumbnail.py) stays
                thumb = f"{THUMB_REL}/{dest.name}"
            else:
                print(f"warning: no thumbnail {thumb_name} for {a['name']}", file=sys.stderr)
        loc = details.get("live_location_id") or 0
        if not loc and a["archives_id"] in viewer_for:
            # the 2023 to 2024-04 concerts have no location id; their export sets the venue (mrs_export --stage)
            m = re.fullmatch(r"3d_stage_(\d+)", viewer_for[a["archives_id"]][1].get("stage") or "")
            loc = int(m.group(1)) if m else 0
        entry = {
            "archiveId": a["archives_id"],
            "name": a["name"],
            "liveStart": a["live_start_time"],
            # LiveArchiveItemModel's ArchiveTime: SchoolText.ToTimeSpanString(TotalPlayingTimeSecond)
            "playingTime": a["total_playing_time_second"],
            "thumbnail": thumb,
            "characters": [c["character_id"] for c in details.get("characters", [])],
            "recording": recording_kind(a.get("external_link")),
            "liveType": a["live_type"],
        }
        if a["live_type"] == WITH_MEETS:
            # the AFTER (LiveArchiveItemModel.GetAfterType: Fes×LIVE never has one); whether the player
            # was admitted to it is per account, so only its existence (has_extra) is kept
            entry["hasAfter"] = bool(a.get("has_extra"))
        # the stream video is in our bucket's archive/hls/ (the browser's "Video only" status);
        # left out when unknown, which the browser shows as "Not in the viewer" without a video claim
        if videos is not None:
            entry["video"] = video_key(a.get("video_url")) in videos
        elif a["archives_id"] in kept_videos:
            entry["video"] = kept_videos[a["archives_id"]]
        if loc:
            entry["stage"] = loc
            if loc in venues:
                entry["venue"] = venues[loc]
        if a["archives_id"] in viewer_for:
            entry["viewer"] = viewer_summary(*viewer_for[a["archives_id"]])
        entries.append(entry)

    # an exported live that isn't in the archive list still gets a cell (no thumbnail)
    for live_id in unmatched:
        ix = lives[live_id]
        print(f"warning: {live_id} matches no archive; listed from its index.json", file=sys.stderr)
        entries.append({
            "archiveId": None,
            "name": ix.get("title") or live_id,
            "liveStart": ix.get("liveStart"),
            "playingTime": round(ix.get("duration") or 0),
            "thumbnail": None,
            "characters": [m["characterId"] for m in ix.get("members", [])],
            "recording": None,
            "viewer": viewer_summary(live_id, ix),
        })

    out = {
        "source": "get_archive_list (live_type 1 = Fes×LIVE, 2 = With×MEETS) + get_fes_archive_data; see scripts/build_live_index.py",
        "filterableCharacters": [{"characterId": c, "label": label} for c, label in FILTERABLE_CHARACTERS],
        "sortableFields": [{"key": k, "label": label} for k, label in SORTABLE_FIELDS],
        "lives": entries,
    }
    OUT_JSON.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    n_viewer = sum(1 for e in entries if e.get("viewer"))
    print(f"wrote {OUT_JSON.relative_to(ROOT)}: {len(entries)} lives, {n_viewer} in the viewer")
    print(f"thumbnails in {THUMB_DIR.relative_to(ROOT)}; upload with scripts/upload_assets_gcs.sh {THUMB_REL}")


if __name__ == "__main__":
    main()
