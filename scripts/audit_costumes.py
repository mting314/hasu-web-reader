#!/usr/bin/env python3
"""Look through the game's costume prefabs for renderers the exporters can't take as they are.

Both exporters (export_costume.py for the story GLBs, export_live_costume.py for the live ones) read the
same `3d_costume_*` prefabs, so this reads the prefabs themselves (the raw dump and the bundle index),
not our GLBs. Per renderer it reports:

  empty-slots      every material slot empty (Tsuzuri's 3005102203 keeps a template's face meshes under
                   her head this way; exported, they drew in three's default material)
  mixed-slots      empty slots among filled ones
  missing-material a slot names a material in no bundle of the dependency closure
  few-materials    fewer materials than submeshes
  shader           a shader neither reader converts (the meshes are hidden)
  foreign          a material named for another character than most of the costume's (a template's
                   leftovers: the Kozue brow beside Tsuzuri's own)
  outside-bones    bones outside the prefab (export_costume.py exports the mesh unskinned, at its node)
  body-face        a face part (Face/Brow/Eye/EyeShadow/EyeLens mesh) outside the `3d_face_*` rig
  no-mesh          no mesh

Renderers that are inactive or disabled in the prefab are drawn by neither reader; their findings are
listed with `hidden`.

Usage: uv run scripts/audit_costumes.py [ids...] [--jobs 4] [--json out.json]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import unity_assets as UA  # noqa: E402
from export_costume import DEFAULT_INDEX, CostumeExporter, Glb  # noqa: E402

KNOWN_SHADERS = {
    "MELPOT/Toon/UberToonShader", "MELPOT/Toon/UberToonShader(HLSLMacros)", "MELPOT/Toon/UberToonShader_Eye",
    "Character/ToonShader_CharacterEye", "Character/ToonShader_CharacterHighlight",
}
FACE_PART = re.compile(r"^(Face|Brow|Eye|EyeShadow|EyeLens)$")
CHAR_CODE = re.compile(r"^[A-Z]{2}[A-Za-z]{3}\d{3}([A-Z][a-z]{2})")  # SCSch013TsuLeA_Cos_MT -> Tsu


def audit(cid: str, index_path: str) -> list[dict]:
    index = UA.BundleIndex(index_path)
    env, costume_file = index.load_closure(cid)
    ex = CostumeExporter(env, costume_file, Glb())
    in_prefab = lambda obj: obj is not None and obj.assets_file.parent.name == costume_file

    def chain(af, tr_pptr):
        """Names from the transform up to the root, and whether every GameObject on the way is active."""
        names, active, t = [], True, ex.resolve(af, tr_pptr)
        while t is not None:
            tt = t.read_typetree()
            go = t.assets_file.objects[tt["m_GameObject"]["m_PathID"]].read_typetree()
            names.append(go["m_Name"])
            active &= bool(go.get("m_IsActive", True))
            t = ex.resolve(t.assets_file, tt["m_Father"])
        return names, active

    rows, codes = [], Counter()
    for robj in ex.renderers():
        tt = robj.read_typetree()
        go = robj.assets_file.objects[tt["m_GameObject"]["m_PathID"]].read_typetree()
        tr = next(c["component"] for c in go["m_Component"] if ex.resolve(robj.assets_file, c["component"]).type.name == "Transform")
        names, active = chain(robj.assets_file, tr)
        hidden = not active or not tt.get("m_Enabled", 1)
        mesh_file, mesh_pptr = ex.mesh_pptr(robj, tt)
        mesh_obj = ex.resolve(mesh_file, mesh_pptr) if mesh_pptr else None
        row = {"costume": cid, "renderer": go["m_Name"], "hidden": hidden, "findings": [], "materials": []}
        rows.append(row)
        if mesh_obj is None:
            if not ex.is_builtin_quad(mesh_file, mesh_pptr):
                row["findings"].append("no-mesh")
            continue
        mesh = mesh_obj.read_typetree()
        row["mesh"] = mesh["m_Name"]
        subs = len(mesh["m_SubMeshes"])
        slots = tt["m_Materials"]
        states = []
        for k in range(subs):
            if k >= len(slots) or not slots[k]["m_PathID"]:
                states.append("empty")
                continue
            mobj = ex.resolve(robj.assets_file, slots[k])
            if mobj is None:
                states.append("missing")
                continue
            mt = mobj.read_typetree()
            sh = ex.resolve(mobj.assets_file, mt["m_Shader"])
            shader = sh.read_typetree()["m_ParsedForm"]["m_Name"] if sh is not None else None
            row["materials"].append(mt["m_Name"])
            if shader not in KNOWN_SHADERS:
                row["findings"].append(f"shader {shader}")
            m = CHAR_CODE.match(mt["m_Name"])
            if m and not hidden:
                codes[m.group(1)] += 1
            states.append("ok")
        if subs and all(s == "empty" for s in states):
            row["findings"].append("empty-slots")
        elif "empty" in states:
            row["findings"].append(f"mixed-slots {states}")
        if "missing" in states:
            row["findings"].append("missing-material")
        if len(slots) < subs and not all(s == "empty" for s in states):
            row["findings"].append(f"few-materials {len(slots)}/{subs}")
        bones = tt.get("m_Bones", [])
        if bones and not all(b["m_PathID"] and in_prefab(ex.resolve(robj.assets_file, b)) for b in bones):
            row["findings"].append("outside-bones")
        if FACE_PART.match(mesh["m_Name"]) and not any(n.startswith("3d_face_") for n in names):
            row["findings"].append("body-face")
    # foreign: a material named for another character than the costume's usual one
    if codes:
        usual = codes.most_common(1)[0][0]
        for row in rows:
            other = sorted({m.group(1) for n in row["materials"] if (m := CHAR_CODE.match(n)) and m.group(1) != usual})
            if other:
                row["findings"].append(f"foreign {','.join(other)} (costume: {usual})")
    return [r for r in rows if r["findings"]]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("costumes", nargs="*", help="costume ids (default: every 3d_costume_* in the index)")
    ap.add_argument("--index", default=str(DEFAULT_INDEX))
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--json", help="write the findings here")
    args = ap.parse_args()
    ids = args.costumes
    if not ids:
        found = set()
        with open(args.index) as f:
            for line in f:
                found.update(c for c in json.loads(line).get("containers", []) if re.fullmatch(r"3d_costume_\d{10}", c))
        ids = sorted(found)
    findings, failed = [], []
    with ProcessPoolExecutor(args.jobs) as pool:
        futures = {cid: pool.submit(audit, cid, args.index) for cid in ids}
        for cid, fut in futures.items():
            try:
                findings += fut.result()
            except Exception as e:  # noqa: BLE001 (report and go on)
                failed.append(f"{cid}: {type(e).__name__}: {e}")
    for r in findings:
        flag = " (hidden)" if r["hidden"] else ""
        print(f"{r['costume']}  {r['renderer']:24} {r.get('mesh', '-'):16} {'; '.join(r['findings'])}{flag}")
    for f in failed:
        print(f"FAILED {f}")
    kinds = Counter(f.split()[0] for r in findings if not r["hidden"] for f in r["findings"])
    print(f"\n{len(ids)} costumes, {len({r['costume'] for r in findings})} with findings; visible: {dict(kinds)}; {len(failed)} failed")
    if args.json:
        Path(args.json).write_text(json.dumps({"findings": findings, "failed": failed}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
