#!/usr/bin/env python3
"""Export With×MEETS ALST recordings for the choreo viewer: one live folder per stream, plus the
rooms, room props and costumes they need.

For each archive (by name, archives_id or recording folder) with a mirrored recording
(.inspect-tmp/chocoie-alst/archive/alst/<rec>/, fetched with .inspect-tmp/tools/fetch_alst.py):
  1. audio.m4a: the archive video's audio rendition (archive/hls/<dir>/mux-a-*.m4s in the bucket, a
     fragmented MP4) remuxed without re-encoding
  2. where the video starts in the recording: a With×MEETS video starts when the stream went on air,
     about 540 s after the recording (the room opening, the archive list's live_start_time).
     alst_audio_sync.py measures it from the recording's program audio; if no probe correlates (a
     silent stretch), the archive details' unixtime_live_rec_started (whole seconds) + 0.5 s, which
     the measured offsets of the pilots exceed by 0.0 to 0.6 s
  3. alst_export.py --video-offset: motion, index.json with the archive details' chapters and venue
     (--details), items.json + props.json; then --faces (lip-sync, expressions) and --subbones
  4. what the streams use and <out> lacks: room scenes (export_live_stage.py → stage/), props
     (export_costume.py 3d_prop_NNN → prop/), costumes (export_live_costume.py, export_live_avatar.py,
     export_live_face.py → costume/, face/)

Some streams have no 3D member at all (朗読するよ！ 2025-10-16 shows a cover image the whole time:
the recording spawns CoverImageReceiver and the room, no costume). They are exported anyway (room,
props, audio, chapters; index.json members = []), and reported.

Live folders are named wm-<yyyymmdd> after the recording folder's date (JST, the archive/hls/
folder's name), with -2, -3 for a second stream that day.

Usage (from a worktree off origin/main; the inputs come from the main checkout):
  uv run --with pygltflib --with lz4 python -I scripts/withmeets_batch.py "Edel Noteの練習配信" ... \
      [--out public/assets/live] [--all] [--skip-assets] [--force]
"""
from __future__ import annotations

import argparse
import datetime
import json
import re
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def data_root() -> Path:
    """Where the git-ignored inputs live: this checkout, or the main one when run from a worktree."""
    if (ROOT / ".inspect-tmp").exists():
        return ROOT
    common = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "--path-format=absolute", "--git-common-dir"],
                            capture_output=True, text=True).stdout.strip()
    return Path(common).parent if common else ROOT


DATA = data_root()
ARCHIVE_LIST = DATA / ".inspect-tmp" / "llll-alfa" / "chocoie" / "archive.json"
DETAILS = DATA / "data-inspect" / "mega-metadata" / "archives" / "archives_metadata"
RECORDINGS = DATA / ".inspect-tmp" / "chocoie-alst"
INDEX = DATA / ".inspect-tmp" / "ios_index.jsonl"
BUCKET = "gs://hasu-web-reader-assets"
WITH_MEETS = 2


def run(cmd: list, **kw) -> subprocess.CompletedProcess:
    print("  $", " ".join(str(c) for c in cmd[:6]), "…" if len(cmd) > 6 else "")
    return subprocess.run([str(c) for c in cmd], check=True, **kw)


def py(script: str, *args) -> None:
    run([sys.executable, "-I", HERE / script, *args])


def pick(archives: list[dict], names: list[str], everything: bool) -> list[dict]:
    wm = [a for a in archives if a["live_type"] == WITH_MEETS and "/alst/" in (a.get("external_link") or "")]
    if everything:
        return sorted(wm, key=lambda a: a["live_start_time"])
    out = []
    for n in names:
        hit = [a for a in wm if n in (a["name"], a["archives_id"]) or n in a["external_link"]]
        if len(hit) != 1:
            sys.exit(f"{n!r}: {len(hit)} With×MEETS ALST archives match")
        out.append(hit[0])
    return out


def live_ids(selected: list[dict], wm_all: list[dict]) -> dict[str, str]:
    """archives_id -> wm-<yyyymmdd>[-n], numbered over every With×MEETS of that day (stable ids)."""
    by_day: dict[str, list[dict]] = {}
    for a in sorted(wm_all, key=lambda a: a["live_start_time"]):
        by_day.setdefault(a["external_link"].split("/")[3][:8], []).append(a)
    ids = {}
    for day, lst in by_day.items():
        for i, a in enumerate(lst):
            ids[a["archives_id"]] = f"wm-{day}" + (f"-{i + 1}" if i else "")
    return {a["archives_id"]: ids[a["archives_id"]] for a in selected}


def audio(details: dict, out: Path, force: bool) -> None:
    dest = out / "audio.m4a"
    if dest.exists() and not force:
        return
    hls = details["video_url"].split("/archive/hls/")[1].rsplit("/", 1)[0]
    playlist = run(["gcloud", "storage", "cat", f"{BUCKET}/archive/hls/{hls}/index.m3u8"],
                   capture_output=True, text=True).stdout
    uri = next(l.split('URI="')[1].split('"')[0] for l in playlist.splitlines() if "TYPE=AUDIO" in l)
    media = run(["gcloud", "storage", "cat", f"{BUCKET}/archive/hls/{hls}/{uri}"], capture_output=True, text=True).stdout
    files = sorted({l for l in media.splitlines() if l and not l.startswith("#")})
    if len(files) != 1:
        sys.exit(f"{hls}: expected one byte-range audio file, got {files}")
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / files[0]
        run(["gcloud", "storage", "cp", f"{BUCKET}/archive/hls/{hls}/{files[0]}", src], capture_output=True)
        run(["ffmpeg", "-loglevel", "error", "-y", "-i", src, "-map", "0:a:0", "-c", "copy", "-movflags", "+faststart", dest])


def video_offset(rec: Path, out: Path, arc: dict, details: dict) -> tuple[float, str]:
    """-> (record seconds where the archive video starts, how it was found)."""
    res = subprocess.run([sys.executable, "-I", HERE / "alst_audio_sync.py", rec, out / "audio.m4a",
                          "--live-start", arc["live_start_time"]], capture_output=True, text=True)
    print(res.stdout, end="")
    m = re.search(r"--video-offset (\S+)", res.stdout)
    if res.returncode == 0 and m:
        return float(m.group(1)), "audio"
    start = datetime.datetime.fromisoformat(arc["live_start_time"].replace("Z", "+00:00")).timestamp()
    return round(details["unixtime_live_rec_started"] + 0.5 - start, 3), "unixtime_live_rec_started"


def complete(out: Path) -> bool:
    """A finished live folder: index.json plus, with members, the faces and sub-bones passes' output
    (a run stopped between the passes leaves only the first)."""
    if not (out / "index.json").exists():
        return False
    if not json.loads((out / "index.json").read_text())["members"]:
        return True
    return (out / "expressions.json").exists() and (out / "sub").is_dir() and (out / "lip").is_dir()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("archives", nargs="*", help="archive names, archives_ids or recording folder names")
    ap.add_argument("--all", action="store_true", help="every With×MEETS with an ALST recording")
    ap.add_argument("--out", type=Path, default=ROOT / "public" / "assets" / "live")
    ap.add_argument("--skip-assets", action="store_true", help="only the live folders (no rooms, props, costumes)")
    ap.add_argument("--force", action="store_true", help="redo lives and assets that exist")
    ap.add_argument("--reindex", action="store_true",
                    help="only rebuild finished lives' index.json, props.json, items.json and camera.json (alst_export.py "
                         "--index-only, keeping the measured video offset and the motion, faces and sub-bones)")
    a = ap.parse_args()

    archives = json.loads(ARCHIVE_LIST.read_text(encoding="utf-8"))
    wm_all = [x for x in archives if x["live_type"] == WITH_MEETS and x.get("external_link")]
    selected = pick(archives, a.archives, a.all)
    ids = live_ids(selected, wm_all)
    stages, props, costumes, report = set(), set(), set(), []
    for arc in selected:
        live = ids[arc["archives_id"]]
        rec = RECORDINGS / arc["external_link"].lstrip("/").rsplit("/", 1)[0]
        details_path = DETAILS / f"{arc['archives_id']}.json"
        out = a.out / live
        print(f"{live}: {arc['name']}")
        playlist = next(rec.glob("*.m3u8"), None) if rec.exists() else None
        segments = [l.strip() for l in playlist.read_text().splitlines() if l.strip() and not l.startswith("#")] if playlist else []
        have = sum((rec / n).exists() and (rec / n).stat().st_size > 0 for n in segments)
        if not segments or have < 0.9 * len(segments):
            report.append((live, arc["name"], f"recording not mirrored ({have}/{len(segments)} segments)"))
            continue  # a few missing segments become index.json gaps; more is a failed download
        details = json.loads(details_path.read_text())
        out.mkdir(parents=True, exist_ok=True)
        audio(details, out, a.force)
        sync = ""
        # upright streams (1080×1920 video) lack is_horizontal: the API omits false (so do the Fes×LIVEs'
        # details, which are all landscape, hence only here)
        portrait = [] if details.get("is_horizontal") else ["--portrait"]
        if a.reindex and complete(out):
            old = json.loads((out / "index.json").read_text())
            py("alst_export.py", rec, out, "--live-start", arc["live_start_time"], "--video-offset", f"{old.get('videoOffset', 0):.3f}",
               "--title", arc["name"], "--video", details["video_url"].split("link-like-lovelive.app")[-1],
               "--details", details_path, "--index-only", *portrait)
        elif a.force or not complete(out):
            offset, how = video_offset(rec, out, arc, details)
            sync = f", video starts {offset:.2f} s in ({how})"
            common = ["--live-start", arc["live_start_time"], "--video-offset", f"{offset:.3f}", "--title", arc["name"],
                      "--video", details["video_url"].split("link-like-lovelive.app")[-1], "--details", details_path, *portrait]
            py("alst_export.py", rec, out, *common)
            py("alst_export.py", rec, out, *common, "--faces")
            py("alst_export.py", rec, out, *common, "--subbones")
        index = json.loads((out / "index.json").read_text())
        if index.get("stage"):
            stages.add(index["stage"])
        if (out / "props.json").exists():
            props |= {p["prop"] for p in json.loads((out / "props.json").read_text())["props"]}
        for m in index["members"]:
            costumes |= {c["costume"] for c in m["costumes"]}
        gaps = f", {len(segments) - have} segments missing" if have < len(segments) else ""
        report.append((live, arc["name"], (f"{len(index['members'])} members" if index["members"]
                                           else "no 3D member (audio + room only)") + sync + gaps))

    if not a.skip_assets:
        for st in sorted(stages):
            if a.force or not (a.out / "stage" / f"{st}.glb").exists():
                py("export_live_stage.py", st, "--out", a.out / "stage")
        todo = [f"3d_prop_{p:03d}" for p in sorted(props)
                if a.force or not (a.out / "prop" / f"3d_prop_{p:03d}" / f"3d_prop_{p:03d}.glb").exists()]
        if todo:
            py("export_costume.py", *todo, "--out", a.out / "prop", "--index", INDEX)
        todo = sorted(c for c in costumes if a.force or not (a.out / "costume" / c / f"{c}.glb").exists())
        if todo:
            py("export_live_costume.py", *todo, "--out", a.out / "costume")
            py("export_live_avatar.py", a.out / "costume", *todo)
            py("export_live_face.py", a.out, *todo)

    print()
    for live, name, what in report:
        print(f"{live:16} {what:72} {name}")
    print(Counter(w.split(",")[0].split(" (")[0] for _, _, w in report))


if __name__ == "__main__":
    main()
