#!/usr/bin/env python3
"""Receive the cast editor's costume thumbnails from the choreo viewer and write them to disk.

The thumbnails are rendered by the viewer itself (the game's toon shading, a real recorded pose), driven
in the browser by scripts/costume_thumbs_driver.js, which POSTs each one here as WebP:

  POST /thumb/<costume id>   body: image/webp   ->   <out>/<costume id>.webp

The default output is public/assets/live/costume-thumb/, the bucket's layout. They get a folder of
their own rather than going beside each costume's model, because asset URLs are versioned per folder
(update_asset_versions.py): adding a file to live/costume/<id>/ would make browsers fetch that
costume's model again. Upload with `scripts/upload_assets_gcs.sh live/costume-thumb`, then re-run
scripts/build_live_costume_catalog.py so the editor knows which costumes have one.

Usage: python3 scripts/costume_thumbs_receiver.py [--port 8799] [--out public/assets/live/costume-thumb]
"""

from __future__ import annotations

import argparse
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ID = re.compile(r"^/thumb/(3d_costume_\d{10})$")


def handler(out: Path):
    class Handler(BaseHTTPRequestHandler):
        def cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def do_OPTIONS(self):  # noqa: N802 (http.server's naming)
            self.send_response(204)
            self.cors()
            self.end_headers()

        def do_POST(self):  # noqa: N802
            m = ID.match(self.path)
            n = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(n)
            if not m or not body.startswith(b"RIFF") or body[8:12] != b"WEBP":
                self.send_response(400)
                self.cors()
                self.end_headers()
                return
            cid = m.group(1)
            path = out / f"{cid}.webp"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(body)
            print(f"{cid}: {len(body)} bytes", flush=True)
            self.send_response(204)
            self.cors()
            self.end_headers()

        def log_message(self, *args):
            pass

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8799)
    ap.add_argument("--out", type=Path, default=Path(__file__).resolve().parent.parent / "public/assets/live/costume-thumb")
    args = ap.parse_args()
    print(f"writing to {args.out.resolve()}, listening on 127.0.0.1:{args.port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", args.port), handler(args.out)).serve_forever()


if __name__ == "__main__":
    main()
