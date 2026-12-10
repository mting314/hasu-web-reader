#!/usr/bin/env python3
"""Make the site favicon: the game's app icon with a "2" badge, like a sequel's icon.

The icon is read from the game APK's adaptive launcher icon (res/mipmap-xxxhdpi
ic_launcher_background + ic_launcher_foreground, 432 px; the visible part is the centre 2/3,
i.e. 288 px), which is sharper than the 192 px legacy app_icon.png.

Writes favicon.ico (16/32/48), favicon.png (192), apple-touch-icon.png (180) and icon-512.png to
public/ (linked from index.html / live.html and both web app manifests).

Usage:
  uv run python -I scripts/make_favicon.py .inspect-tmp/llll-alfa/dl/L4-5.1.0-localify-patched.apk
"""

from __future__ import annotations

import argparse
import io
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "public"
LAYERS = "res/mipmap-xxxhdpi/ic_launcher_{}.png"
FONT = "/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf"
SIZE = 512
BADGE_PINK = (251, 138, 155)  # Hasunosora's pink


def load_icon(apk: Path) -> Image.Image:
    with zipfile.ZipFile(apk) as z:
        bg, fg = (Image.open(io.BytesIO(z.read(LAYERS.format(n)))).convert("RGBA")
                  for n in ("background", "foreground"))
    icon = Image.alpha_composite(bg, fg)
    # The visible 2/3, shifted right and down by 1/18 so the face moves up-left, clear of the badge.
    x0 = y0 = icon.width // 6 + icon.width // 18
    side = icon.width * 2 // 3
    icon = icon.crop((x0, y0, x0 + side, y0 + side))
    return icon.resize((SIZE, SIZE), Image.LANCZOS)


def add_badge(icon: Image.Image) -> Image.Image:
    # Drawn at 4x and downsampled for smooth edges.
    s = SIZE * 4
    layer = Image.new("RGBA", (s, s))
    d = ImageDraw.Draw(layer)
    r = int(s * 0.23)
    ring = int(s * 0.022)
    cx = cy = s - r - ring
    d.ellipse((cx - r - ring, cy - r - ring, cx + r + ring, cy + r + ring), fill="white")
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=BADGE_PINK)
    font = ImageFont.truetype(FONT, int(r * 1.7))
    d.text((cx, cy + int(r * 0.04)), "2", font=font, fill="white", anchor="mm")
    return Image.alpha_composite(icon, layer.resize((SIZE, SIZE), Image.LANCZOS))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("apk", type=Path)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = ap.parse_args()

    icon = add_badge(load_icon(args.apk)).convert("RGB")
    args.out.mkdir(parents=True, exist_ok=True)
    icon.save(args.out / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
    icon.resize((192, 192), Image.LANCZOS).save(args.out / "favicon.png", optimize=True)
    icon.resize((180, 180), Image.LANCZOS).save(args.out / "apple-touch-icon.png", optimize=True)
    icon.save(args.out / "icon-512.png", optimize=True)
    print(f"wrote favicon.ico, favicon.png, apple-touch-icon.png, icon-512.png to {args.out}")


if __name__ == "__main__":
    main()
