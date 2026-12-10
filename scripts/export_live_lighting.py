#!/usr/bin/env python3
"""Export the per-segment material lighting of a Fes×LIVE recording for the choreo viewer.

Each song/MC segment of a live plays a 3d_timeline_* (index.json "timelines"). Its Root timeline
starts sub-timelines through ControlTracks (BG, CharacterLighting, Effect, Pinspot, ...). Two kinds
of track there set material properties, and that is how the game dims the hall and colours the
stage:

- Inspix.Timeline.RendererTrack (mostly in BG): on the renderers at targetObjects (scene paths
  such as Sc_bg026_Hall_2/seat/wall), sets colour/float/texture properties of the venue's
  lightbake shaders: _BaseColor/_BaseColor_intensity scale the house lightmap, the
  _A_Lightmap_R/G/B/A colours and intensities light the four layers of the _A_Lightmap texture,
  which some tracks swap (LM tracks).
- Inspix.Timeline.Avatar.AvatarRendererTrack (CharacterLighting): the same on the members' toon
  materials (materialSlotResolver.characterIds / modelPartCategoryIndexes), e.g.
  _MainLightIntensity, shadow steps, rim and specular.

Mixing, as RendererMixerBehaviour / IntegratedRendererClip.FindActiveClips do it: at time t the
clips containing t are found; one clip -> its values; two overlapping clips (a, then b) ->
w = mixOut((t - b.start) / (a.end - b.start)) with mixOut = AnimationCurve.EaseInOut(0, 1, 1, 0)
(w > 0.99 -> a only, w < 0.01 -> b only), value = a * w + b * (1 - w); textures/keywords are not
blended; no clip -> the track is blank and the material keeps its own value.

Writes <out>/renderers.json:
  {"format": "live-renderers/1", "textures": {name: "renderers/<name>.png"},
   "timelines": {"3d_timeline_...": {"tracks": [
     {"name", "kind": "renderer" | "avatar", "targets": [scene paths] | "characters": [ids],
      "parts": [category indexes] | "meshes": [{"name", "materialIndexes"}], "materialIndex",
      "colors": [property names], "floats": [...], "textures": [...], "vectors": [...] (optional),
      "clips": [[start, end, [[r, g, b, a], ...], [floats], [texture names], [[x, y, z, w], ...]]]}]}}}
A timeline read from another hall stage (--stand-in-stages, see stand_in) also has "standIn": its id.
With --fallback, "fallback" names a timeline (exported under that key) whose venue tracks the viewer
applies to segments without their own (a house-lights state; without it the hall's stage floor, lit
only by its timeline _BaseColor, draws black there).
Times are seconds from the segment's start (the timeline's start in index.json), clips sorted by
start. Textures that tracks assign are written to <out>/renderers/<name>.png.
Avatar tracks pick member materials one of two ways (AvatarRendererTrack.useAvatarPartsSelector):
"parts" = every material slot of the character's renderers in those CharacterMeshCategory
categories (0 Face, 1 Hair, 2 Cloth, 3 Skin, 4 Eye; AvatarModelsMaterialSlotResolver), or
"meshes" = the named renderers' listed slots (materialRefDataArray, e.g. Eye slot 0 = the eye
highlight). "vectors" are the track's textureStPropertyNames, which RendererTrackCore applies with
Material.SetVector (e.g. _MainLightOffset); the clip's 6th entry holds their values, present only
when the track has vectors.

A timeline's "probes" are its plain AnimationTracks on a reflection probe's m_IntensityMultiplier (BG:
the hall's `ReflectionProbe/Reflection Probe_LIVE`, which is all the stage floor shows, and `_Seal`; 0.2
to 4.0 per segment in Bloom Garden Party, each segment blending in from the last over its first second):
  "probes": [{"path": scene path (the track name; the last part names the probe),
              "clips": [[start, end, value, mixIn, mixOut, holdFrom, holdTo]]}]
value is a number, or for a clip that fades within itself, samples every 1/30 s from start (the last at end;
the holds keep the first / last). mixIn / mixOut are the clip's blend (or ease) spans in seconds, weighted
with Timeline's default EaseInOut; before start (from holdFrom) the clip weighs EvaluateMixIn(start), after
end (up to holdTo) EvaluateMixOut(end): 0 with a mix span, else 1. The viewer normalizes the weights like Timeline's AnimationOutputWeightProcessor
(WeightUtility.NormalizeMixer) and gives what the clamped total leaves to the probe's own intensity.

Usage (main checkout's uv environment):
  uv run python -I scripts/export_live_lighting.py public/assets/live/fes-20260330
The dump is untrusted input: always run with `python -I`.
"""
from __future__ import annotations

import argparse
import collections
import json
import math
import sys
import zlib
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I leaves the script dir off sys.path
import unity_assets as UA  # noqa: E402


def r6(x: float) -> float:
    return round(float(x), 6) if math.isfinite(x) else 0.0


class TimelineReader:
    def __init__(self, env):
        self.env = env
        self.by_pid = {o.path_id: o for o in env.objects}
        self.scripts: dict[int, str] = {}
        self.textures: dict[str, object] = {}
        self.notes: list[str] = []

    def script(self, o) -> str | None:
        if o.path_id not in self.scripts:
            try:
                self.scripts[o.path_id] = o.read().m_Script.read().m_ClassName
            except Exception:  # noqa: BLE001
                self.scripts[o.path_id] = None
        return self.scripts[o.path_id]

    def get(self, pptr: dict):
        return self.by_pid.get(pptr.get("m_PathID")) if pptr and pptr.get("m_PathID") else None

    def tracks(self, timeline_tt: dict):
        """(track object, typetree) for every unmuted track of a TimelineAsset, groups expanded."""
        stack = [(r, False) for r in timeline_tt.get("m_Tracks", [])]
        while stack:
            ref, muted = stack.pop(0)
            o = self.get(ref)
            if o is None:
                continue
            tt = o.read_typetree()
            m = muted or bool(tt.get("m_Muted"))
            if self.script(o) == "GroupTrack":
                stack[:0] = [(c, m) for c in tt.get("m_Children", [])]
            elif not m:
                yield o, tt

    def sub_timelines(self):
        """(TimelineAsset typetree, offset) for every sub-timeline the Root director's ControlTracks play,
        offset = root time at sub-timeline time 0, plus the Root timeline itself at 0."""
        directors = [o for o in self.env.objects if o.type.name == "PlayableDirector"]
        root = None
        for d in directors:
            go = d.read().m_GameObject.read()
            tr = go.m_Transform.read()
            if not tr.m_Father.m_PathID or go.m_Name == "Root":
                root = d
                break
        if root is None:
            raise RuntimeError("no Root PlayableDirector")
        rtt = root.read_typetree()
        exposed = {}
        for e in rtt.get("m_ExposedReferences", {}).get("m_References", []):
            name, ref = (e[0], e[1]) if isinstance(e, (list, tuple)) else (e.get("first"), e.get("second"))
            exposed[str(name)] = ref
        director_of = {d.read().m_GameObject.m_PathID: d for d in directors}
        root_tl = self.get(rtt["m_PlayableAsset"])
        out = [(root_tl.read_typetree(), 0.0, math.inf)]
        self.begins = [0.0]  # root time each sub-timeline starts playing (> offset when its clip has a clipIn)
        for o, tt in self.tracks(out[0][0]):
            if self.script(o) != "ControlTrack":
                continue
            for c in tt.get("m_Clips", []):
                asset = self.get(c["m_Asset"])
                if asset is None:
                    continue
                at = asset.read_typetree()
                src = at.get("sourceGameObject", {})
                go_ref = exposed.get(str(src.get("exposedName"))) or src.get("defaultValue")
                d = director_of.get((go_ref or {}).get("m_PathID"))
                if d is None:
                    continue
                sub = self.get(d.read_typetree()["m_PlayableAsset"])
                if sub is None:
                    continue
                out.append((sub.read_typetree(), c["m_Start"] - c.get("m_ClipIn", 0.0), c["m_Start"] + c["m_Duration"]))
                self.begins.append(c["m_Start"])
        return out

    @staticmethod
    def vectors(data: dict, n_vec: int) -> list:
        return [[r6(v[k]) for k in "xyzw"] for v in (data.get("textureStValues") or [])][:n_vec]

    def values(self, data: dict, n_col: int, n_flt: int, n_tex: int):
        cols = [[r6(c[k]) for k in "rgba"] for c in (data.get("colorValues") or [])][:n_col]
        flts = [r6(f) for f in (data.get("floatValues") or [])][:n_flt]
        texs = []
        for p in (data.get("textureValues") or [])[:n_tex]:
            t = self.get(p)
            if t is None:
                texs.append(None)
                continue
            name = t.read().m_Name
            self.textures.setdefault(name, t)
            texs.append(name)
        return cols, flts, texs

    def export_track(self, o, tt: dict, offset: float, end: float) -> dict | None:
        kind = {"RendererTrack": "renderer", "AvatarRendererTrack": "avatar"}.get(self.script(o))
        if kind is None:
            return None
        cn, fn, xn = tt.get("colorPropertyNames", []), tt.get("floatPropertyNames", []), tt.get("texturePropertyNames", [])
        vn = tt.get("textureStPropertyNames") or []
        if not (cn or fn or xn or vn):
            return None
        track = {"name": tt.get("m_Name"), "kind": kind, "materialIndex": tt.get("materialIndex", 0),
                 "colors": cn, "floats": fn, "textures": xn, "clips": []}
        if vn:
            track["vectors"] = vn
        if kind == "renderer":
            track["targets"] = [t["objectName"] for t in tt.get("targetObjects", [])]
        elif tt.get("useAvatarPartsSelector", 1):
            res = tt.get("materialSlotResolver", {})
            track["characters"] = list(res.get("characterIds", []))
            track["parts"] = list(res.get("modelPartCategoryIndexes", []))
        else:
            # AvatarRendererTrack.GetAvatarRenderers: the renderers named meshName (among the
            # character's CharacterMeshReference renderers) and the listed material slots
            track["characters"] = list(tt.get("avatarCostumeId", []))
            track["meshes"] = [{"name": m.get("meshName"), "materialIndexes": list(m.get("materialIndexes", []))}
                               for m in tt.get("materialRefDataArray", [])]
        for c in tt.get("m_Clips", []):
            asset = self.get(c["m_Asset"])
            if asset is None:
                continue
            at = asset.read_typetree()
            c0 = offset + c["m_Start"]
            c1 = min(c0 + c["m_Duration"], end)
            if "clips" in at and "clipDataTemplates" in at:  # IntegratedRendererClip
                tmpl = at["clipDataTemplates"]
                for ic in at["clips"]:
                    s, e = c0 + ic["StartSec"] - c.get("m_ClipIn", 0.0), c0 + ic["EndSec"] - c.get("m_ClipIn", 0.0)
                    if e <= c0 or s >= c1:
                        continue
                    data = tmpl[ic["ClipTemplateIndex"]]
                    cols, flts, texs = self.values(data, len(cn), len(fn), len(xn))
                    clip = [r6(max(s, c0)), r6(min(e, c1)), cols, flts, texs]
                    track["clips"].append(clip + [self.vectors(data, len(vn))] if vn else clip)
            else:
                cols, flts, texs = self.values(at, len(cn), len(fn), len(xn))
                clip = [r6(c0), r6(c1), cols, flts, texs]
                track["clips"].append(clip + [self.vectors(at, len(vn))] if vn else clip)
        track["clips"].sort(key=lambda k: (k[0], k[1]))
        return track if track["clips"] else None

    def export_probe_track(self, o, tt: dict, offset: float, begin: float, end: float) -> dict | None:
        """A plain AnimationTrack on a reflection probe's m_IntensityMultiplier (see "probes" in the module doc).
        The weights follow Timeline 1.7.7 (Unity 2022.3's): RuntimeClip.EvaluateAt, TimelineClip.EvaluateMixIn/
        EvaluateMixOut (mix span = blend span if > 0, else ease span; null mix curves = the default EaseInOut)
        and Extrapolation.CalculateExtrapolationTimes (how far a clip holds before and after itself)."""
        if self.script(o) != "AnimationTrack" or tt.get("m_Name", "").startswith("Root/"):
            return None  # Root/...: the timeline prefab's own objects (MirrorBall_anm), not the venue's probes
        clips = []
        for c in tt.get("m_Clips", []):
            asset = self.get(c["m_Asset"])
            clip = self.get(asset.read_typetree().get("m_Clip")) if asset else None
            if clip is None:
                continue
            ct = clip.read_typetree()
            bindings = ct["m_ClipBindingConstant"]["genericBindings"]
            if not any(b["typeID"] == PROBE_TYPE_ID for b in bindings):
                return None
            if [(b["typeID"], b["attribute"], b["path"]) for b in bindings] != [(PROBE_TYPE_ID, PROBE_INTENSITY, 0)]:
                self.notes.append(f"{tt.get('m_Name')}: probe clip binds more than m_IntensityMultiplier, skipped")
                return None
            times, values, _ = UA.decode_clip(ct)
            v = values[0]
            if float(v.max() - v.min()) <= 1e-6:
                value = float(v[0])
            else:
                # a fade within the clip (4 in the five lives): sampled every 1/30 s of timeline time from the
                # clip's start to its end. Clip time = (t - start) × timeScale + clipIn, clamped to the
                # AnimationClip (or wrapped when it loops), as AnimationPlayableAsset plays it
                n = max(2, int(math.ceil(c["m_Duration"] * PROBE_RATE)) + 1)
                tt_local = np.minimum(np.arange(n) / PROBE_RATE, c["m_Duration"]) * c.get("m_TimeScale", 1.0) \
                    + c.get("m_ClipIn", 0.0)
                t0, t1 = float(times[0]), float(times[-1])
                if ct["m_MuscleClip"].get("m_LoopTime") and t1 > t0:
                    tt_local = t0 + np.mod(tt_local - t0, t1 - t0)
                value = [r6(x) for x in np.interp(tt_local, times, v)]
                if {c.get("m_PreExtrapolationMode", 0), c.get("m_PostExtrapolationMode", 0)} - {0, 1}:
                    self.notes.append(f"{tt.get('m_Name')}: a fading probe clip loops outside itself; held instead")
            for side in ("m_MixInCurve", "m_MixOutCurve"):
                keys = (c.get(side) or {}).get("m_Curve") or []
                if len(keys) >= 2 and not default_mix_curve(keys, side == "m_MixInCurve"):
                    self.notes.append(f"{tt.get('m_Name')}: custom {side[2:]}, mixed with the default EaseInOut")
            blend_in, blend_out = c.get("m_BlendInDuration", -1.0), c.get("m_BlendOutDuration", -1.0)
            clips.append({
                "start": c["m_Start"], "end": c["m_Start"] + c["m_Duration"], "value": value,
                "mixIn": blend_in if blend_in > 0 else max(c.get("m_EaseInDuration", 0.0), 0.0),
                "mixOut": blend_out if blend_out > 0 else max(c.get("m_EaseOutDuration", 0.0), 0.0),
                "pre": c.get("m_PreExtrapolationMode", 0), "post": c.get("m_PostExtrapolationMode", 0)})
        if not clips:
            inf = self.get(tt.get("m_InfiniteClip") or {})
            if inf is not None and any(b["typeID"] == PROBE_TYPE_ID for b in
                                       inf.read_typetree()["m_ClipBindingConstant"]["genericBindings"]):
                self.notes.append(f"{tt.get('m_Name')}: probe keys recorded on the track (infinite clip), not read")
            return None
        clips.sort(key=lambda k: k["start"])
        # Extrapolation.CalculateExtrapolationTimes: a clip holds after itself up to the nearest later start
        # (0 if another clip overlaps its end; the last holds on); the first holds back to 0, a later one back
        # to the nearest earlier end unless that clip holds forward (or it overlaps an earlier clip)
        time_eps = 1e-14  # TimeUtility.kTimeEpsilon
        eps = time_eps * 1000  # Extrapolation.kMinExtrapolationTime
        for i, a in enumerate(clips):
            post = math.inf
            for j, b in enumerate(clips):
                if i == j:
                    continue
                d = b["start"] - a["end"]
                if d >= -time_eps and d < post:
                    post = d
                if b["start"] <= a["end"] < b["end"]:
                    post = 0.0
            a["postTime"] = 0.0 if post <= eps else post
        clips[0]["preTime"] = max(0.0, clips[0]["start"])
        for i in range(1, len(clips)):
            pre, prev = 0.0, -1
            for j in range(i):
                if clips[j]["end"] > clips[i]["start"]:
                    pre, prev = 0.0, -1
                    break
                gap = clips[i]["start"] - clips[j]["end"]
                if prev == -1 or gap < pre:
                    pre, prev = gap, j
            if prev >= 0 and clips[prev]["post"] != 0:
                pre = 0.0
            clips[i]["preTime"] = 0.0 if pre <= eps else pre
        out = []
        for k in clips:
            # e stays the clip's own end (its mix-out is measured from it); the sub-timeline's window
            # [begin, end] cuts the clip through holdFrom / holdTo
            s, e = offset + k["start"], offset + k["end"]
            # any extrapolation mode holds a constant clip's value; mode None = no hold
            hold_from = max(begin, s - k["preTime"] if k["pre"] else s)
            hold_to = min(e + k["postTime"] if k["post"] else e, end)
            if hold_from >= hold_to:
                continue  # not in force anywhere in the sub-timeline's window
            value = k["value"] if isinstance(k["value"], list) else r6(k["value"])
            out.append([r6(s), r6(e), value, r6(k["mixIn"]), r6(k["mixOut"]), r6(hold_from), r6(hold_to)])
        return {"path": tt.get("m_Name"), "clips": out} if out else None


PROBE_TYPE_ID = 215  # ReflectionProbe
PROBE_RATE = 30.0  # samples per second of a probe clip that fades within itself
PROBE_INTENSITY = zlib.crc32(b"m_IntensityMultiplier")  # generic binding attribute = CRC32 of the property path


def default_mix_curve(keys: list, mix_in: bool) -> bool:
    """Is this TimelineClip mix curve AnimationCurve.EaseInOut(0, 0, 1, 1) (in) / (0, 1, 1, 0) (out)?"""
    want = [(0.0, 0.0), (1.0, 1.0)] if mix_in else [(0.0, 1.0), (1.0, 0.0)]
    return len(keys) == 2 and all(abs(k["time"] - t) < 1e-4 and abs(k["value"] - v) < 1e-4
                                  and abs(k.get("inSlope", 0)) < 1e-4 and abs(k.get("outSlope", 0)) < 1e-4
                                  for k, (t, v) in zip(keys, want))


def export_timeline(index: UA.BundleIndex, container: str, textures: dict) -> dict:
    env, _ = index.load_closure(container)
    rd = TimelineReader(env)
    tracks, probes = [], []
    for (tl_tt, offset, end), begin in zip(rd.sub_timelines(), rd.begins):
        for o, tt in rd.tracks(tl_tt):
            t = rd.export_track(o, tt, offset, end)
            if t:
                tracks.append(t)
            p = rd.export_probe_track(o, tt, offset, begin, end)
            if p:
                probes.append(p)
    textures.update(rd.textures)
    for n in dict.fromkeys(rd.notes):
        print(f"  {container}: {n}")
    out = {"tracks": tracks}
    if probes:
        out["probes"] = probes
    return out


HALL_STAGES = {26, 35, 37, 38, 39}  # one hall scene (Sc_bg026_Hall_2); every other venue is its own


def stand_in(index, tl: str, stages: list[int]) -> str | None:
    """The bundle to export for timeline tl: itself, or when the dump lacks it, the same timeline made for
    one of the stand-in stages, in order. Ids are 3d_timeline_<7-digit program><2-digit stage><variant>,
    e.g. 0031036 35 1 = talk program 31036 on 3d_stage_35. Stages 26, 35, 37, 38 and 39 are one hall (same
    hall scene paths; fixture ids mostly shared, stage 38's rig the least: its Overture puts 23% of its
    cue entries on fixtures stage 35 lacks, stage 39's 3%), so 撫子祭's missing timelines can be read from
    竜胆祭's. Only between hall stages. A stand-in's renderer tracks still name the source stage's own
    props (dead on the target), the target's own props get none, and a talk is matched by its variant
    number, not its length. Songs exist only where they were played."""
    if tl in index.by_container:
        return tl
    if not tl[19:21].isdigit() or int(tl[19:21]) not in HALL_STAGES:
        return None
    for st in stages:
        alt = f"{tl[:19]}{st:02d}{tl[21:]}"
        if alt in index.by_container:
            return alt
    return None


def stand_in_stages(value: str) -> list[int]:
    """--stand-in-stages 37,39,38 -> [37, 39, 38] (hall stages only)."""
    stages = [int(x) for x in value.split(",") if x.strip()]
    if not set(stages) <= HALL_STAGES:
        raise argparse.ArgumentTypeError(f"stand-in stages must be hall stages {sorted(HALL_STAGES)}")
    return stages


STAND_IN_HELP = ("comma-separated hall stages (26, 35, 37, 38, 39) whose copy of a timeline to use when the dump "
                 "lacks a hall live's own, in order; 37,39,38 suits 撫子祭 (stage 38's rig differs the most)")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("live_dir", type=Path, help="live folder with index.json (renderers.json is written here)")
    ap.add_argument("--stand-in-stages", type=stand_in_stages, default=[], metavar="NN,NN", help=STAND_IN_HELP)
    ap.add_argument("--fallback", metavar="TIMELINE",
                    help="timeline whose venue lighting the viewer uses for segments without their own, e.g. "
                         "the hall's pre-show house lights 3d_timeline_0031049371 (stand-in stages apply to it too)")
    a = ap.parse_args()
    here = Path(__file__).resolve().parent
    for p in [here.parent, *here.parents]:
        if (p / ".inspect-tmp" / "ios_index.jsonl").exists():
            index = UA.BundleIndex(p / ".inspect-tmp" / "ios_index.jsonl")
            break
    else:
        raise SystemExit("no .inspect-tmp/ios_index.jsonl in this checkout or its parents")
    live = json.loads((a.live_dir / "index.json").read_text())
    textures: dict[str, object] = {}
    out = {"format": "live-renderers/1", "textures": {}, "timelines": {}}
    stats = collections.Counter()
    for tl in sorted({t["timeline"] for t in live["timelines"]}):
        src = stand_in(index, tl, a.stand_in_stages)
        if src is None:
            print(f"  {tl}: not in the bundle index, skipped")
            continue
        out["timelines"][tl] = data = export_timeline(index, src, textures)
        if src != tl:
            data["standIn"] = src
        kinds = collections.Counter(t["kind"] for t in data["tracks"])
        stats.update(kinds)
        print(f"  {tl}{f' (from {src})' if src != tl else ''}: {kinds.get('renderer', 0)} renderer tracks, "
              f"{kinds.get('avatar', 0)} avatar tracks, {sum(len(t['clips']) for t in data['tracks'])} clips")
    if a.fallback:
        src = stand_in(index, a.fallback, a.stand_in_stages)
        if src is None:
            raise SystemExit(f"--fallback {a.fallback}: not in the bundle index")
        if a.fallback not in out["timelines"]:
            out["timelines"][a.fallback] = data = export_timeline(index, src, textures)
            if src != a.fallback:
                data["standIn"] = src
        out["fallback"] = a.fallback
        print(f"  fallback for segments without lighting: {a.fallback}")
    tex_dir = a.live_dir / "renderers"
    tex_dir.mkdir(parents=True, exist_ok=True)
    for name, t in sorted(textures.items()):
        img = t.read().image
        img.save(tex_dir / f"{name}.png")
        out["textures"][name] = f"renderers/{name}.png"
    path = a.live_dir / "renderers.json"
    path.write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False))
    print(f"wrote {path} ({path.stat().st_size / 1e3:.0f} kB): {stats['renderer']} renderer and {stats['avatar']} avatar "
          f"tracks over {len(out['timelines'])} timelines, {len(textures)} textures")


if __name__ == "__main__":
    main()
