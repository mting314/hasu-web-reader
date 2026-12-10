#!/usr/bin/env python3
"""Stand-in archive thumbnails from the archive video, for the archives whose own thumbnail is lost.

The archive list's cell shows the server's `thumbnail_image_url` (`LiveArchiveItem.UpdateVisual`; see
build_live_index.py), a 16:9 key-art card with the stream's date drawn in its lower left. Two of the
With×MEETS ones aren't in MEGA's `llll-assets-with_meets.7z` and the asset server no longer serves them
(docs/missing-archive-data.md, "No thumbnail"). Their archive videos are in the bucket, so this takes one
frame of the video (the fixed camera's 3D view, picked by eye from a contact sheet: members facing the
camera, no cover image on screen), scales it to 960×540 and draws the JST date where the official cards
have it. It's written under the official thumbnail's name, `live/thumbnails/<stem>.webp`, so
build_live_index.py picks it up like any other. A recovered original replaces it with
`build_live_index.py --force`, which keeps a stand-in only where it has no source image.

The stand-ins in the bucket:
  wm-20260312:200   スリーズブーケについて話したい！ (Ginko and Kaho waving)
  wm-20260129:360   村野さやかのラジオ 最終回 (Sayaka, Kaho and Rurino)

Times are video times (index.json's, after alst_export.py --video-offset). Frames come from the bucket's
archive/hls/ through withmeets_tv_images.Video (gcloud range reads, ffmpeg).

Usage:
  uv run --with pygltflib --with numpy --with pillow python -I scripts/withmeets_frame_thumbnail.py \
      wm-20260312:200 wm-20260129:360 [--force]
Then upload the new files to live/thumbnails/ and re-run build_live_index.py.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_live_index import (ARCHIVE_LIST, BUCKET, FES_LIVE, JST, ROOT, THUMB_DIR, WITH_MEETS,  # noqa: E402
                              match_archive, parse_time, read_json_bytes)
from withmeets_tv_images import LIVE, Video  # noqa: E402

SIZE = (960, 540)
# where the official cards draw the date (measured on the 960×540 ones): digit height, left edge, top
DATE_HEIGHT, DATE_LEFT, DATE_TOP = 0.066, 0.047, 0.875
FONTS = ["/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf",
         "/System/Library/Fonts/ヒラギノ角ゴシック W8.ttc",
         "DejaVuSans-Bold.ttf"]


def live_index(live: str) -> dict:
    local = LIVE / live / "index.json"
    if local.exists():
        return read_json_bytes(local.read_bytes())
    return read_json_bytes(subprocess.run(["gcloud", "storage", "cat", f"{BUCKET}/live/{live}/index.json"],
                                          capture_output=True, check=True).stdout)


def font(px: int) -> ImageFont.FreeTypeFont:
    for f in FONTS:
        try:
            return ImageFont.truetype(f, px)
        except OSError:
            pass
    raise SystemExit(f"no bold font found ({', '.join(FONTS)})")


def draw_date(im: Image.Image, text: str) -> Image.Image:
    """White date with a soft dark shadow, sized so the digits are DATE_HEIGHT of the card."""
    w, h = im.size
    probe = font(100)
    box = probe.getbbox("0123456789")
    f = font(round(100 * DATE_HEIGHT * h / (box[3] - box[1])))
    top = f.getbbox("0")[1]
    xy = (round(DATE_LEFT * w), round(DATE_TOP * h) - top)
    shadow = Image.new("L", im.size, 0)
    ImageDraw.Draw(shadow).text(xy, text, font=f, fill=210, stroke_width=4, stroke_fill=210)
    shadow = shadow.filter(ImageFilter.GaussianBlur(4))
    im = Image.composite(Image.new("RGB", im.size, (0, 0, 0)), im, shadow)
    ImageDraw.Draw(im).text(xy, text, font=f, fill=(255, 255, 255))
    return im


def to_card(frame: Image.Image) -> Image.Image:
    """The frame at the card's size, centre-cropped to 16:9 first (an upright stream is 1080×1920)."""
    w, h = frame.size
    cw, ch = min(w, h * SIZE[0] // SIZE[1]), min(h, w * SIZE[1] // SIZE[0])
    box = ((w - cw) // 2, (h - ch) // 2, (w + cw) // 2, (h + ch) // 2)
    return frame.crop(box).resize(SIZE, Image.LANCZOS)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("frames", nargs="+", help="<live>:<video seconds>, e.g. wm-20260312:200")
    ap.add_argument("--force", action="store_true", help="overwrite an existing thumbnail")
    a = ap.parse_args()
    # the archives build_live_index lists, so both match a live to the same one
    archives = [x for x in json.loads(ARCHIVE_LIST.read_text(encoding="utf-8")) if x["live_type"] in (FES_LIVE, WITH_MEETS)]
    THUMB_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for spec in a.frames:
            live, t = spec.rsplit(":", 1)
            ix = live_index(live)
            archive = match_archive(live, ix, archives)
            name = ((archive or {}).get("thumbnail_image_url") or "").rsplit("/", 1)[-1]
            if not name:
                print(f"{live}: no archive with a thumbnail name, skipped")
                continue
            dest = THUMB_DIR / f"{Path(name).stem}.webp"
            if dest.exists() and not a.force:
                print(f"{live}: {dest.name} exists (--force to overwrite)")
                continue
            if "/archive/hls/" not in (ix.get("video") or ""):
                print(f"{live}: no archive video in index.json, skipped")
                continue
            d = Path(tmp) / live
            d.mkdir(exist_ok=True)
            video = Video(ix["video"].split("/archive/hls/")[1].rsplit("/", 1)[0], d)
            frame = video.native_frame(float(t))
            if frame is None:
                print(f"{live}: no frame at {t} s, skipped")
                continue
            date = parse_time(archive["live_start_time"]).astimezone(JST).strftime("%Y.%m.%d")
            draw_date(to_card(frame), date).save(dest, "WEBP", quality=85, method=6)
            print(f"{live} {archive['name']}: frame at {t} s, {date} -> {dest.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
