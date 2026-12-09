#!/usr/bin/env python3
"""Export a venue's time-driven objects (Inspix.TimedAsset) for the choreo viewer.

Only 3d_stage_02 (金沢駅東広場, the venue of 104期 TWINKLE STAR FESTIVAL!!) has any, of every stage and
With×MEETS room. They run on the stream's wall clock (index.json dateTime, scripts/live_datetime.py):

- DigitalClock (ClockEffect_Omote / _Ura: the fountain clock, front and back). InitializeClockDigits
  instantiates its baseObject (the `Numbers` GameObject, keeping its local transform) under each of the
  four digit roots; UpdateClock (5.1.0 RVA 0x4F91074) shows hour % 12 (use24HourFormat off) and the
  minutes, hiding a leading zero on the hours (UpdateClockDigit removeLeadingZero), by activating the
  `CountN` child (NumberObjects.SetActiveNumber). Each CountN is a ParticleSystem emitting from its
  digit mesh's triangles (shape type 6 Mesh, placement 2): speed 0, lifetime 0.5-1 s, size 0.05-0.1 m,
  colour between (0.827, 0.992, 0.970) and white, 96 per second (at most 50 alive), view billboards
  with URP Particles/Unlit additive (SrcAlpha, One): the material's _BaseMap is a 4×4 flipbook of water
  splashes (pt_funsui_ClockWater, written beside the JSON as a webp) played once over the lifetime
  (texture sheet animation), times the colour over lifetime (black, 0.93, 1, black). `colon` is always
  on (4 particles).
- PlayableDirectorTimedTrigger (Shinkansen_tsurugi49gou at 20:47:30, Shinkansen_2minutes at 19:54:30,
  20:00:30, 22:22:30, 22:31:30): plays its PlayableDirector's timeline from the trigger time (or from
  the offset into it, StartTimelineIfWithinDuration), wrap mode None. The timelines (Shinkansen2407_
  syuppatu 533.3 s, _toucyaku 173.3 s) hold an ActivationTrack (the train shown for the clip) and an
  AnimationTrack whose clip drives the train's localPosition (x: arrives from 42.9 to the platform at
  348.3 in ~30 s, waits, leaves to ~760).

Writes <out>/<stage>_timed.json (glTF/three.js space; matrices column-major) and <out>/<stage>_timed.glb
(the inactive objects the timelines show: the train).

Usage:
  uv run --with pygltflib python -I scripts/export_live_timed.py 3d_stage_02 [--out public/assets/live/stage]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pygltflib as G

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import unity_assets as UA  # noqa: E402
from export_live_costume import load_closure  # noqa: E402
from export_live_stage import StageExporter  # noqa: E402

FLIP = np.diag([-1.0, 1.0, 1.0, 1.0])  # Unity <-> glTF (x mirrored)
POINTS_PER_DIGIT = 600  # surface samples per digit mesh; the viewer draws ~50 of them at a time


def find_index() -> Path:
    for p in [HERE.parent, *HERE.parent.parents]:
        if (p / ".inspect-tmp" / "ios_index.jsonl").exists():
            return p / ".inspect-tmp" / "ios_index.jsonl"
    raise SystemExit("no .inspect-tmp/ios_index.jsonl")


class Scene:
    def __init__(self, stage: str):
        self.index = UA.BundleIndex(find_index())
        self.env, self.objs, _, _ = load_closure(self.index, f"Assets/school-resources/AssetBundles/Live/3d/Scenes/{stage}.unity")
        self.by_pid = {o.path_id: o for o in self.objs}
        self.files = {name.split("/")[-1].lower(): f for name, f in self.env.files.items()}

    def resolve(self, owner, pptr: dict):
        """A PPtr (typetree dict) from `owner`'s file, following externals into the closure."""
        if not pptr or not pptr.get("m_PathID"):
            return None
        f = owner.assets_file
        if pptr["m_FileID"]:
            ext = f.externals[pptr["m_FileID"] - 1].path.split("/")[-1].lower()
            f = next((ff for name, ff in self.env.files.items() for sub in [getattr(ff, "files", {})]
                      if name.lower().endswith(ext)), None) or self._cab(ext)
            if f is None:
                return None
        return f.objects.get(pptr["m_PathID"])

    def _cab(self, ext: str):
        for bundle in self.env.files.values():
            for name, sub in (getattr(bundle, "files", {}) or {}).items():
                if name.lower() == ext:
                    return sub
        for o in self.env.objects:
            if o.assets_file.name.lower() == ext:
                return o.assets_file
        return None

    def components(self, go_obj) -> dict:
        out = {}
        for c in go_obj.read_typetree()["m_Component"]:
            o = self.resolve(go_obj, c["component"])
            if o is None:
                continue
            name = o.type.name
            if name == "MonoBehaviour":
                try:
                    name = o.read().m_Script.read().m_ClassName
                except Exception:  # noqa: BLE001
                    continue
            out.setdefault(name, o)
        return out

    def local(self, tr_obj) -> np.ndarray:
        t = tr_obj.read_typetree()
        p, q, s = t["m_LocalPosition"], t["m_LocalRotation"], t["m_LocalScale"]
        x, y, z, w = q["x"], q["y"], q["z"], q["w"]
        m = np.eye(4)
        m[:3, :3] = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                              [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                              [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]) @ np.diag([s["x"], s["y"], s["z"]])
        m[:3, 3] = [p["x"], p["y"], p["z"]]
        return m

    def world(self, tr_obj) -> np.ndarray:
        m = self.local(tr_obj)
        father = tr_obj.read_typetree()["m_Father"]
        while father.get("m_PathID"):
            f = self.resolve(tr_obj, father)
            m = self.local(f) @ m
            father = f.read_typetree()["m_Father"]
        return m

    def transform_of(self, go_obj):
        return self.components(go_obj).get("Transform")

    def go(self, tr_obj):
        return self.resolve(tr_obj, tr_obj.read_typetree()["m_GameObject"])

    def children(self, tr_obj) -> list:
        return [self.resolve(tr_obj, c) for c in tr_obj.read_typetree()["m_Children"]]


def gltf_matrix(m_unity: np.ndarray) -> list[float]:
    """Unity matrix -> glTF space, column-major (three.js Matrix4.fromArray)."""
    return [round(float(v), 6) for v in (FLIP @ m_unity @ FLIP).T.reshape(-1)]


def digit_points(scene: Scene, ps_obj, rng) -> list[float] | None:
    """Area-weighted samples on the ParticleSystem's shape mesh, in the emitter's space (glTF), flat xyz."""
    shape = ps_obj.read_typetree()["ShapeModule"]
    mesh_r = scene.resolve(ps_obj, shape.get("m_Mesh"))
    if mesh_r is None:
        return None
    mesh = mesh_r.read()
    h = UA_mesh_handler(mesh)
    v = np.asarray(h.m_Vertices, float).reshape(-1, 3)
    tris = np.concatenate([np.asarray(t, int).reshape(-1, 3) for t in h.get_triangles()])
    a, b, c = v[tris[:, 0]], v[tris[:, 1]], v[tris[:, 2]]
    area = np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2
    pick = rng.choice(len(tris), POINTS_PER_DIGIT, p=area / area.sum())
    r1, r2 = rng.random(POINTS_PER_DIGIT), rng.random(POINTS_PER_DIGIT)
    s = np.sqrt(r1)
    pts = (1 - s)[:, None] * a[pick] + (s * (1 - r2))[:, None] * b[pick] + (s * r2)[:, None] * c[pick]
    pts[:, 0] *= -1  # glTF
    return [round(float(x), 4) for x in pts.reshape(-1)]


def UA_mesh_handler(mesh):
    from UnityPy.helpers.MeshHelper import MeshHandler
    h = MeshHandler(mesh)
    h.process()
    return h


def particle_params(ps_obj) -> dict:
    t = ps_obj.read_typetree()
    init = t["InitialModule"]
    life, size, col = init["startLifetime"], init["startSize"], init["startColor"]
    out = {
        "lifetime": [life["scalar"] if life["minMaxState"] == 0 else life["minScalar"], life["scalar"]],
        "size": [size["scalar"] if size["minMaxState"] == 0 else size["minScalar"], size["scalar"]],
        "colors": [[col["minColor"][k] for k in "rgb"], [col["maxColor"][k] for k in "rgb"]],
        "rate": t["EmissionModule"]["rateOverTime"]["scalar"],
        "max": init["maxNumParticles"],
    }
    # colour over lifetime (a Gradient, minMaxState 1): [[t, r, g, b]] colour keys; gamma project, used as stored
    cm = t["ColorModule"]
    if cm["enabled"] and cm["gradient"]["minMaxState"] == 1:
        g = cm["gradient"]["maxGradient"]
        out["colorOverLifetime"] = [[round(g[f"ctime{i}"] / 65535, 4)] + [round(g[f"key{i}"][k], 4) for k in "rgb"]
                                    for i in range(g["m_NumColorKeys"])]
    # texture sheet animation (grid mode, whole sheet): frame = floor(frameOverTime(age / life) × cycles × frames)
    uv = t["UVModule"]
    if uv["enabled"]:
        fot = uv["frameOverTime"]
        if uv["mode"] != 0 or uv["animationType"] != 0 or fot["minMaxState"] != 1:
            raise SystemExit(f"unhandled texture sheet animation {uv}")
        out["sheet"] = {"tiles": [uv["tilesX"], uv["tilesY"]], "cycles": uv["cycles"],
                        "frameOverTime": [[k["time"], k["value"] * fot["scalar"]] for k in fot["maxCurve"]["m_Curve"]]}
    return out


def particle_texture(scene: Scene, renderer_obj):
    """The particle material's _BaseMap (URP Particles/Unlit) -> (name, PIL image), or None."""
    t = renderer_obj.read_typetree()
    mat = scene.resolve(renderer_obj, t["m_Materials"][0])
    slot = dict(mat.read_typetree()["m_SavedProperties"]["m_TexEnvs"]).get("_BaseMap")
    tex = scene.resolve(mat, slot["m_Texture"]) if slot else None
    if tex is None:
        return None
    img = tex.read()
    return img.m_Name, img.image


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("stage")
    ap.add_argument("--out", type=Path, default=HERE.parent / "public" / "assets" / "live" / "stage")
    a = ap.parse_args()
    scene = Scene(a.stage)
    rng = np.random.default_rng(0)
    out = {"format": "live-timed/1", "stage": a.stage, "clocks": [], "triggers": []}
    exporter = StageExporter(a.stage, scene.env, scene.objs)
    g = exporter.out.g
    g.samplers = [G.Sampler(magFilter=9729, minFilter=9987, wrapS=10497, wrapT=10497)]
    nodes = [G.Node(name=f"{a.stage}_timed", children=[])]
    textures: set[str] = set()  # particle textures written beside the JSON

    for o in scene.objs:
        if o.type.name != "MonoBehaviour":
            continue
        try:
            cls = o.read().m_Script.read().m_ClassName
        except Exception:  # noqa: BLE001
            continue
        t = o.read_typetree()
        go = scene.resolve(o, t["m_GameObject"])
        name = go.read().m_Name
        if cls == "DigitalClock":
            numbers_go = scene.resolve(o, t["baseObject"]["root"])
            numbers_tr = scene.transform_of(numbers_go)
            numbers_local = scene.local(numbers_tr)
            digits = {}
            for child in scene.children(numbers_tr):
                cgo = scene.go(child)
                n = cgo.read().m_Name
                if not n.startswith("Count"):
                    continue
                ps = scene.components(cgo).get("ParticleSystem")
                pts = digit_points(scene, ps, rng) if ps else None
                if pts:
                    digits[n[5:]] = {"matrix": gltf_matrix(numbers_local @ scene.local(child)), "points": pts}
                    params = particle_params(ps)
                    tex = particle_texture(scene, scene.components(cgo)["ParticleSystemRenderer"])
                    if tex:
                        file = f"{a.stage}_timed_{tex[0]}.webp"
                        if file not in textures:
                            a.out.mkdir(parents=True, exist_ok=True)
                            tex[1].save(a.out / file, quality=90)
                            textures.add(file)
                        params["texture"] = file
            roots = [gltf_matrix(scene.world(scene.resolve(o, t[k]))) for k in
                     ("tensOfHourRoot", "onesOfHourRoot", "tensOfMinutesRoot", "onesOfMinutesRoot")]
            clock_tr = scene.transform_of(go)
            colon = None
            for child in scene.children(clock_tr):
                cgo = scene.go(child)
                if cgo.read().m_Name == "colon":
                    ps = scene.components(cgo).get("ParticleSystem")
                    colon = {"matrix": gltf_matrix(scene.world(child)), "points": digit_points(scene, ps, rng),
                             "max": particle_params(ps)["max"]}
            out["clocks"].append({"name": name, "use24Hour": bool(t["use24HourFormat"]), "roots": roots,
                                  "digits": digits, "colon": colon, "particles": params})
        elif cls == "PlayableDirectorTimedTrigger":
            director_obj = scene.resolve(o, t["playableDirector"])
            d = director_obj.read_typetree()
            timeline_obj = scene.resolve(director_obj, d["m_PlayableAsset"])
            tl = timeline_obj.read_typetree()
            director_tr = scene.transform_of(scene.resolve(director_obj, d["m_GameObject"]))
            # the director's scene bindings: track (or clip) -> bound object
            bindings = {b["key"]["m_PathID"]: scene.resolve(director_obj, b["value"]) for b in d.get("m_SceneBindings", [])}
            duration, curve, train_go = 0.0, None, None
            for ptr in tl["m_Tracks"]:
                track = scene.resolve(timeline_obj, ptr)
                tt = track.read_typetree()
                kind = track.read().m_Script.read().m_ClassName
                bound = bindings.get(ptr["m_PathID"])
                for clip in tt.get("m_Clips", []):
                    duration = max(duration, clip["m_Start"] + clip["m_Duration"])
                if kind == "AnimationTrack" and tt.get("m_Clips"):
                    pa = scene.resolve(track, tt["m_Clips"][0]["m_Asset"]).read_typetree()
                    clip_obj = scene.resolve(track, pa["m_Clip"])
                    ct = clip_obj.read_typetree()
                    times, vals, _ = UA.decode_clip(ct)
                    binds = ct["m_ClipBindingConstant"]["genericBindings"]
                    if [(b["attribute"], b["typeID"]) for b in binds] != [(1, 4)]:
                        raise SystemExit(f"{name}: unexpected clip bindings {binds}")
                    # the clip's own offset (AnimationPlayableAsset position / rotation; Timeline puts the
                    # curve through an AnimationOffsetPlayable): localPosition = offset + rotation * curve
                    off = np.array([pa["m_Position"][k] for k in "xyz"])
                    x, y, z, w = (pa["m_Rotation"][k] for k in "xyzw")
                    rot = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                                    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                                    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
                    pos = np.array([vals[0], vals[1], vals[2]], dtype=float).T @ rot.T + off
                    # localPosition (Unity) at 10 Hz is plenty for a train gliding on a straight track
                    step = max(1, int(round(len(times) / max(1, times[-1] * 10))))
                    curve = {"times": [round(float(x), 3) for x in times[::step]],
                             "position": [[round(float(-p[0]), 3), round(float(p[1]), 3), round(float(p[2]), 3)]
                                          for p in pos[::step]]}
                    if bound is not None and bound.type.name == "Animator":
                        train_go = scene.resolve(bound, bound.read_typetree()["m_GameObject"])
            if train_go is None:  # the animated object is the director's child
                train_go = scene.go(scene.children(director_tr)[0])
            comps = scene.components(train_go)
            train_name = train_go.read().m_Name
            node = G.Node(name=f"{name}/{train_name}", children=[])
            exporter.renderer(comps["MeshRenderer"], comps["MeshFilter"], node, f"{name}/{train_name}", set(), [])
            train_local = scene.local(comps["Transform"])
            nodes.append(node)
            nodes[0].children.append(len(nodes) - 1)
            out["triggers"].append({
                "name": name, "timeline": timeline_obj.read().m_Name, "duration": round(duration, 3),
                "times": [h["hour"] * 3600 + h["minute"] * 60 + h["second"] for h in t["triggerTimes"]],
                "parent": gltf_matrix(scene.world(director_tr)),
                "node": node.name, "rest": gltf_matrix(train_local), "curve": curve,
            })

    g.nodes = nodes
    g.scenes = [G.Scene(name=f"{a.stage}_timed", nodes=[0])]
    g.scene = 0
    a.out.mkdir(parents=True, exist_ok=True)
    exporter.out.save(a.out / f"{a.stage}_timed.glb")
    (a.out / f"{a.stage}_timed.json").write_text(json.dumps(out, separators=(",", ":")))
    print(f"{a.stage}: {len(out['clocks'])} clocks ({', '.join(c['name'] for c in out['clocks'])}), "
          f"{len(out['triggers'])} timed timelines ({', '.join(x['name'] for x in out['triggers'])}) -> "
          f"{a.out / (a.stage + '_timed.json')}, _timed.glb")


if __name__ == "__main__":
    main()
