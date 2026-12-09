#!/usr/bin/env python3
"""Export the song timelines' camera work of a Fes×LIVE for the choreo viewer's on-air camera.

While a song plays, the broadcast's switcher is usually on CameraType 10 (Timeline): the song's own
camera timeline, the `<Song>Cam` sub-timeline its Root timeline starts (export_live_lighting.py walks
the same tree). It holds:

- one camera rig per AnimationTrack (`Root/UniqueRoot/<X>_Camera_<NNNN>/Cam_Near_Kaho`, `Cam_Far`, ...):
  `Cam_X / Cam_Move / Cam_RotY / Cam_RotX / Cam_PosZ / Cam_Offset / Cam_Rot / Cam` (an orbit: move,
  yaw, pitch, distance, a fixed 180° turn, a final rotation, then the Camera), plus `Aim_Cam_X /
  Aim_Cam_Move` for look-at shots. Its clips animate Cam_Move / Cam_PosZ local positions, the
  Rot* local euler angles and the Camera's field of view (generic bindings: Transform typeID 4,
  attribute 1 = localPosition, 4 = localEulerAngles; Camera typeID 20, "field of view").
- one Inspix.Timeline.ActiveCameraTrack whose ActiveCameraClips say which rig is on air and how its
  root follows the members (trackingMode, trackingPoints = character id + HumanBodyBones + weight,
  ignoreHeight, smoothTimeSec, shouldUpdateTracePoint, the look-at objects). LiveCameraTrackCore runs
  them; src/live/timelineCamera.ts ports it.

Writes <live>/camera/<timeline>.json per song timeline (the viewer loads the one playing), and lists
them in index.json as "timelineCameras": [timeline ids]:
  {"format": "live-timeline-camera/1",
   "cameras": {"DB_Camera_2603/Cam_Near_Kaho": {         keyed by scene path below Root/UniqueRoot
      "parent": [px, py, pz, qx, qy, qz, qw],             the rig's parent in timeline space
      "rest": {"": [px, py, pz, qx, qy, qz, qw], "Cam_Move": [...], ...},   local rest pose per rig node,
                                                         parents first, keyed by path below the rig
      "fov": 60.0,                                        the Camera's own field of view
      "clips": [{"start", "end", "clipIn", "scale", "rate", "t0", "frames",
                 "channels": {"Cam_Move/p": [x0, y0, z0, x1, ...], "Cam_Move/Cam_RotY/e": [...],
                              ".../Cam/fov": [...]}}]}},
   "active": [{"start", "end", "camera", "mode", "points": [[characterId, bone, weight], ...],
               "complex", "ignoreHeight", "smooth", "update", "aimRoot", "aim"}]}
camera / aimRoot / aim are scene paths like the cameras' keys; a look-at clip can aim at another rig's
Aim_ nodes (Cam_Near_Kaho at Aim_Cam_Near_Saya), and one rig spells its aim root AIm_Cam_All_sub.
Everything is Unity space (left-handed), seconds from the timeline's start (its index.json start).
Channels are sampled at the clip's own rate from the clip's first frame time `t0` (its m_StartTime;
`frames` frames, or one for a channel constant over the clip): `p` local position (3 per frame), `e` local euler angles in
degrees (3, Unity's ZXY Quaternion.Euler), `fov` vertical degrees (1).

Usage (main checkout's uv environment):
  uv run python -I scripts/export_live_timeline_camera.py public/assets/live/fes-20260330
The dump is untrusted input: always run with `python -I`.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import zlib
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I leaves the script dir off sys.path
import unity_assets as UA  # noqa: E402
from export_live_lighting import TimelineReader, stand_in, stand_in_stages, STAND_IN_HELP  # noqa: E402

TRANSFORM, CAMERA = 4, 20
FOV_ATTRIBUTE = zlib.crc32(b"field of view")
# curves per generic binding: Transform position 3, rotation 4, scale 3, euler 3; anything else 1
CURVES = {(TRANSFORM, 1): 3, (TRANSFORM, 2): 4, (TRANSFORM, 3): 3, (TRANSFORM, 4): 3}
SUFFIX = {(TRANSFORM, 1): "p", (TRANSFORM, 4): "e", (CAMERA, FOV_ATTRIBUTE): "fov"}


def r4(x: float) -> float:
    return round(float(x), 4) if math.isfinite(x) else 0.0


def local(tr) -> list[float]:
    t = tr.read_typetree()
    p, q = t["m_LocalPosition"], t["m_LocalRotation"]
    return [r4(p["x"]), r4(p["y"]), r4(p["z"]), r4(q["x"]), r4(q["y"]), r4(q["z"]), r4(q["w"])]


class Rig:
    """Transforms of the timeline's scene by path, for the camera rigs and their parents."""

    def __init__(self, rd: TimelineReader):
        self.rd = rd
        self.name: dict[int, str] = {}
        self.parent: dict[int, int] = {}
        self.kids: dict[int, list[int]] = {}
        for o in rd.env.objects:
            if o.type.name == "Transform":
                t = o.read()
                self.name[o.path_id] = t.m_GameObject.read().m_Name
                self.parent[o.path_id] = t.m_Father.m_PathID
                self.kids.setdefault(t.m_Father.m_PathID, []).append(o.path_id)

    def find(self, path: str) -> int | None:
        """The Transform at a scene path such as Root/UniqueRoot/DB_Camera_2603/Cam_Far (its last
        names; the timeline's own root object may sit above Root)."""
        parts = path.split("/")
        for pid, n in self.name.items():
            if n != parts[-1]:
                continue
            p, ok = pid, True
            for want in reversed(parts[:-1]):
                p = self.parent.get(p, 0)
                if not p or self.name.get(p) != want:
                    ok = False
                    break
            if ok:
                return pid
        return None

    def descendants(self, pid: int, rel: str = "") -> list[tuple[int, str]]:
        out = []
        for c in self.kids.get(pid, []):
            r = f"{rel}/{self.name[c]}" if rel else self.name[c]
            out.append((c, r))
            out += self.descendants(c, r)
        return out

    def world(self, pid: int, stop: str = "Root") -> list[float]:
        """pid's pose relative to the timeline's `Root` object (composed local transforms, Unity space)."""
        chain = []
        while pid and self.name.get(pid) != stop:
            chain.append(pid)
            pid = self.parent.get(pid, 0)
        pos, rot = np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0])
        for p in reversed(chain):
            lp = np.array(local(self.rd.by_pid[p]))
            pos = pos + UA.qrot(rot, lp[:3])
            rot = UA.qmul(rot, lp[3:])
        return [r4(v) for v in (*pos, *rot)]


def scene_key(path: str) -> str:
    """A scene path below the timeline's Root/UniqueRoot (the cameras' keys)."""
    for prefix in ("Root/UniqueRoot/", "UniqueRoot/", "Root/"):
        if path.startswith(prefix):
            return path[len(prefix):]
    return path


def export_clip(rd: TimelineReader, c: dict, paths: dict[int, str]) -> dict | None:
    """An AnimationTrack clip: its window and its curves sampled on the clip's own frame grid."""
    asset = rd.get(c["m_Asset"])
    clip_obj = rd.get(asset.read_typetree()["m_Clip"]) if asset else None
    if clip_obj is None:
        return None
    ct = clip_obj.read_typetree()
    times, values, _ = UA.decode_clip(ct)
    channels: dict[str, list[float]] = {}
    k = 0
    for b in ct["m_ClipBindingConstant"]["genericBindings"]:
        key = (b["typeID"], b["attribute"])
        n = CURVES.get(key, 1)
        name, suffix = paths.get(b["path"]), SUFFIX.get(key)
        if name is not None and suffix:
            rows = values[k:k + n]
            flat = [r4(v) for frame in zip(*rows) for v in frame]
            if all(flat[i] == flat[i % n] for i in range(len(flat))):
                flat = flat[:n]  # constant over the clip: one frame
            channels[f"{name}/{suffix}" if name else suffix] = flat
        k += n
    return {"start": r4(c["m_Start"]), "end": r4(c["m_Start"] + c["m_Duration"]), "clipIn": r4(c.get("m_ClipIn", 0.0)),
            "scale": r4(c.get("m_TimeScale", 1.0)), "rate": r4(ct.get("m_SampleRate") or 30.0),
            "t0": r4(times[0]), "frames": len(times), "channels": channels}


def export_timeline(index: UA.BundleIndex, container: str) -> dict | None:
    env, _ = index.load_closure(container)
    rd = TimelineReader(env)
    rig = Rig(rd)
    cam_tl = None
    for tl_tt, offset, _end in rd.sub_timelines():
        if tl_tt.get("m_Name", "").split("_copied_")[0].lower().endswith("cam"):
            cam_tl = (tl_tt, offset)
    if cam_tl is None:
        return None
    tl_tt, offset = cam_tl
    out: dict = {"cameras": {}, "active": []}
    for o, tt in rd.tracks(tl_tt):
        kind = rd.script(o)
        if kind == "AnimationTrack":
            path = tt.get("m_Name", "")
            root = rig.find(path)
            if root is None:
                continue
            name = scene_key(path)
            nodes = [(root, "")] + rig.descendants(root)
            paths = {zlib.crc32(rel.encode()): rel for _, rel in nodes}
            cam_obj = next((rd.by_pid[p] for p, rel in nodes if rel.endswith("/Cam")), None)
            fov = 60.0
            if cam_obj is not None:
                go = rd.by_pid[cam_obj.read().m_GameObject.m_PathID]
                for comp in go.read_typetree()["m_Component"]:
                    co = rd.by_pid.get(comp["component"]["m_PathID"])
                    if co is not None and co.type.name == "Camera":
                        fov = r4(co.read_typetree()["field of view"])
            cam = out["cameras"].setdefault(name, {"parent": rig.world(rig.parent[root]),
                                                   "rest": {rel: local(rd.by_pid[p]) for p, rel in nodes}, "fov": fov,
                                                   "clips": []})
            for c in tt.get("m_Clips", []):
                clip = export_clip(rd, c, paths)
                if clip:
                    clip["start"] = r4(clip["start"] + offset)
                    clip["end"] = r4(clip["end"] + offset)
                    cam["clips"].append(clip)
            cam["clips"].sort(key=lambda k: k["start"])
        elif kind == "ActiveCameraTrack":
            for c in tt.get("m_Clips", []):
                a = rd.get(c["m_Asset"])
                if a is None:
                    continue
                at = a.read_typetree()
                obj = lambda f: (at.get(f) or {}).get("objectName") or ""  # noqa: E731
                out["active"].append({
                    "start": r4(offset + c["m_Start"]), "end": r4(offset + c["m_Start"] + c["m_Duration"]),
                    "camera": scene_key(obj("activeCameraBindableField")), "mode": at.get("trackingMode", 0),
                    "points": [[p["characterId"], p["bone"], r4(p["weight"])] for p in at.get("trackingPoints") or []],
                    "complex": bool(at.get("useComplexBasePoint")), "ignoreHeight": bool(at.get("ignoreHeight")),
                    "smooth": r4(at.get("smoothTimeSec", 0.0)), "update": bool(at.get("shouldUpdateTracePoint")),
                    "aimRoot": scene_key(obj("lookAtTargetRootBindableField")),
                    "aim": scene_key(obj("lookAtTargetBindableField")),
                })
    out["active"].sort(key=lambda k: k["start"])
    return out if out["active"] else None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("live_dir", type=Path, help="live folder with index.json (camera/<timeline>.json are written here, "
                    "and index.json gets timelineCameras)")
    ap.add_argument("--stand-in-stages", type=stand_in_stages, default=[], metavar="NN,NN", help=STAND_IN_HELP)
    a = ap.parse_args()
    here = Path(__file__).resolve().parent
    for p in [here.parent, *here.parents]:
        if (p / ".inspect-tmp" / "ios_index.jsonl").exists():
            index = UA.BundleIndex(p / ".inspect-tmp" / "ios_index.jsonl")
            break
    else:
        raise SystemExit("no .inspect-tmp/ios_index.jsonl in this checkout or its parents")
    live = json.loads((a.live_dir / "index.json").read_text())
    out_dir = a.live_dir / "camera"
    out_dir.mkdir(parents=True, exist_ok=True)
    done: list[str] = []
    for tl in sorted({t["timeline"] for t in live["timelines"]}):
        src = stand_in(index, tl, a.stand_in_stages)
        if src is None:
            print(f"  {tl}: not in the bundle index, skipped")
            continue
        data = export_timeline(index, src)
        if data is None:
            continue  # talks and transitions have no camera timeline
        if src != tl:
            data["standIn"] = src
        path = out_dir / f"{tl}.json"
        path.write_text(json.dumps({"format": "live-timeline-camera/1", **data}, separators=(",", ":"), ensure_ascii=False))
        done.append(tl)
        print(f"  {tl}: {len(data['cameras'])} cameras, {sum(len(c['clips']) for c in data['cameras'].values())} "
              f"clips, {len(data['active'])} active-camera clips, {path.stat().st_size / 1e3:.0f} kB")
    live["timelineCameras"] = done
    (a.live_dir / "index.json").write_text(json.dumps(live, indent=1, ensure_ascii=False))
    print(f"wrote {len(done)} camera timelines to {out_dir} and listed them in index.json timelineCameras")


if __name__ == "__main__":
    main()
