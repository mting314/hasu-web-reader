#!/usr/bin/env python3
"""List the Unity shaders the choreo viewer's live GLBs use and how the viewer draws each.

Reads exported GLBs (venues `stage/*.glb`, room props `prop/*/*.glb`, hand items `item/*/*.glb`) under a
directory laid out like the bucket's `live/` (default public/assets/live; fetch them with
`gcloud storage cp -r gs://hasu-web-reader-assets/live/stage ...`) and prints one row per (kind, shader):
the files that use it, materials, triangles drawn, and the viewer's treatment, mirroring
LiveStage.prepareVenue (venues), props.ts prepareProp and items.ts (props and items):

  ported     the viewer runs a port of the shader's program (lightbake family, room background, RS_Glass,
             RS_SkyDomeRepeat_MultiTex, RS_Ocean, RS_Glow, RS_VertexWind_Alpha, URP Unlit, built-in
             Unlit/Texture and Unlit/Color)
  dmx        additive show lights the DMX renderer draws on fixtures (BeamCylinder, BeamDecal, Densyoku)
  hidden     venue materials the viewer leaves out: additive show lights it doesn't play, and every shader
             it hasn't ported (listed in the viewer's diagnostics as "venue parts not drawn")
  fallback   props/items: drawn as a flat texture x colour although the shader is something else

Run it after exporting a venue, prop or item to see what still needs a port:
  uv run python -I scripts/audit_live_shaders.py [dir] [--unported]
"""
from __future__ import annotations

import argparse
import collections
import gzip
import json
import re
import struct
from pathlib import Path

# keep in step with stageLighting.ts LIGHTBAKE_SHADER and LiveStage.prepareVenue
LIGHTBAKE = re.compile(r"(^|/)(RS_LightBake_|RS_LightMap_Unlit|RS_FlowerSeal)")
VENUE_PORTED = {"Ip0013/BG/unlit_lightmap_uv2_cull": "room background", "Shader Graphs/RS_Glass": "glass",
                "Shader Graphs/RS_SkyDomeRepeat_MultiTex": "sky dome", "Shader Graphs/RS_Ocean": "ocean",
                "Effect/RS_Glow": "glow", "Shader Graphs/RS_VertexWind_Alpha": "vertex wind (alpha)",
                "Universal Render Pipeline/Unlit": "URP Unlit",
                "unity_builtin_extra:10752": "built-in Unlit/Texture", "Unlit/Color": "built-in Unlit/Color"}
DMX = ("Inspix/InGame/Light/BeamCylinder", "Inspix/InGame/Light/BeamDecal", "RS_DensyokuLight_2508")
PROP_PORTED = ("Ip0013/BG/unlit_lightmap_uv2_cull", "Universal Render Pipeline/Unlit", "unity_builtin_extra:10752")


def load(p: Path) -> dict:
    b = p.read_bytes()
    if b[:2] == b"\x1f\x8b":
        b = gzip.decompress(b)
    n = struct.unpack("<I", b[12:16])[0]
    return json.loads(b[20:20 + n])


def venue_class(m: dict) -> str:
    e = m.get("extras") or {}
    s = e.get("unityShader", "") or ""
    if e.get("additive"):
        return "dmx" if any(d in s for d in DMX) else "hidden (show light)"
    if LIGHTBAKE.search(s) and (e.get("unity") or {}).get("floats"):
        return "ported (lightbake)"
    if s in VENUE_PORTED and (s != "Shader Graphs/RS_Glass" or (e.get("unity") or {}).get("floats")):
        return f"ported ({VENUE_PORTED[s]})"
    return "hidden (not ported)"


def item_class(kind: str, s: str) -> str:
    if kind == "item" and (s.startswith("MELPOT/Toon/") or s.startswith("Character/")):
        return "ported (toon)"
    return "ported" if s in PROP_PORTED else "fallback (flat texture x colour)"


def drawn_triangles(g: dict) -> tuple[collections.Counter, dict]:
    tris, users = collections.Counter(), collections.defaultdict(set)
    for node in g.get("nodes", []):
        if node.get("mesh") is None or (node.get("extras") or {}).get("rendererEnabled") is False:
            continue
        for p in g["meshes"][node["mesh"]]["primitives"]:
            if p.get("material") is None or p.get("indices") is None:
                continue
            tris[p["material"]] += g["accessors"][p["indices"]]["count"] // 3
            users[p["material"]].add(node.get("name", ""))
    return tris, users


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("dir", nargs="?", type=Path, default=Path("public/assets/live"))
    ap.add_argument("--unported", action="store_true", help="only shaders drawn as a fallback or left out")
    a = ap.parse_args()
    rows = collections.defaultdict(lambda: {"files": set(), "mats": set(), "tris": 0, "cls": set(), "nodes": set()})
    globs = {"stage": "stage/*.glb", "prop": "prop/*/*.glb", "item": "item/*/*.glb"}
    for kind, pattern in globs.items():
        for p in sorted(a.dir.glob(pattern)):
            if p.name.endswith("_astc.glb"):
                continue
            g = load(p)
            tris, users = drawn_triangles(g)
            for i, m in enumerate(g.get("materials", [])):
                if not tris[i]:
                    continue
                e = m.get("extras") or {}
                if kind == "stage":
                    s, c = e.get("unityShader", "") or "", venue_class(m)
                else:
                    s = (e.get("unity") or {}).get("shader") or e.get("unityShader") or ""
                    c = item_class(kind, s)
                r = rows[(kind, s)]
                r["files"].add(p.stem.replace("_timed", ""))
                r["mats"].add(m.get("name", ""))
                r["tris"] += tris[i]
                r["cls"].add(c)
                r["nodes"].update(sorted(users[i])[:2])
    for (kind, s), r in sorted(rows.items(), key=lambda kv: (kv[0][0], all(c.startswith(("ported", "dmx")) for c in kv[1]["cls"]), -kv[1]["tris"])):
        if a.unported and all(c.startswith(("ported", "dmx", "hidden (show")) for c in r["cls"]):
            continue
        files = sorted(r["files"])
        short = ", ".join(f.replace("3d_stage_", "s").replace("3d_prop_", "p").replace("3d_item_", "i") for f in files[:10])
        print(f"{kind:5} | {s or '(none)'} | {'; '.join(sorted(r['cls']))} | {len(files)} files: {short}"
              f"{' …' if len(files) > 10 else ''} | {len(r['mats'])} materials, {r['tris']} triangles | "
              f"e.g. {', '.join(sorted(r['nodes'])[:3])}")


if __name__ == "__main__":
    main()
