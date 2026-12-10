#!/usr/bin/env python3
"""Export each venue's Arena view and Stand view cameras for the choreo viewer's camera menu.

The game's live viewer offers four views (LiveCameraType, 5.1.0 dump.cs): Dynamic view (1, the
broadcast's switcher), Arena view (2), Stand view (3) and the idol camera (4, a member). Arena and Stand
are FesLiveFixedCamera: a fixed position, angle and field of view per venue that the player can turn,
slide and zoom within limits. They come from the venue's CameraParams asset (container
3d_cameraparam_NN, NN = the stage number, as in 3d_stage_NN): arenaCameraSetting / standCameraSetting
(FesLiveFixedCameraSetting). Song timelines can override them with CameraParameterTrack clips; this
exports the venue defaults.

Writes src/live/stageCameras.json: {"<NN>": {"arena": setting, "stand": setting}}, Unity world space.

Usage: uv run scripts/export_stage_cameras.py [--index .inspect-tmp/ios_index.jsonl]
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

from unity_assets import BundleIndex

ROOT = Path(__file__).resolve().parent.parent


def setting(s: dict) -> dict:
    """A FesLiveFixedCameraSetting, rounded (they're authored to a few decimals)."""
    v = lambda d: [round(d["x"], 4), round(d["y"], 4), round(d["z"], 4)]
    return {
        "position": v(s["defaultWorldPosition"]),
        "euler": v(s["defaultWorldRotationEuler"]),
        "fov": round(s["defaultFov"], 3),
        "fovRange": [round(s["fovRange"]["x"], 3), round(s["fovRange"]["y"], 3)],
        "moveRadiusLimit": s["moveRadiusLimit"],
        "rotateAngleLimit": s["rotateAngleLimit"],
        "panSensitivity": round(s["panSensitivity"], 6),
        "trackSensitivity": round(s["trackSensitivity"], 6),
        "zoomSensitivity": round(s["zoomSensitivity"], 3),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--index", default=".inspect-tmp/ios_index.jsonl")
    ap.add_argument("--out", type=Path, default=ROOT / "src" / "live" / "stageCameras.json")
    a = ap.parse_args()
    idx = BundleIndex(a.index)
    stages = sorted({m.group(1) for line in open(a.index) for m in re.finditer(r'"3d_cameraparam_(\d+)"', line)})
    out = {}
    for st in stages:
        env = idx.load_env(f"3d_cameraparam_{st}")
        for o in env.objects:
            if o.type.name != "MonoBehaviour":
                continue
            t = o.read_typetree()
            if "arenaCameraSetting" in t:
                out[st] = {"arena": setting(t["arenaCameraSetting"]), "stand": setting(t["standCameraSetting"])}
    a.out.write_text(json.dumps(out, indent=1) + "\n")
    print(f"{len(out)} venues -> {a.out}")


if __name__ == "__main__":
    main()
