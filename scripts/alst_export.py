#!/usr/bin/env python3
"""Export a Fes×LIVE alst recording as compact motion chunks for the browser viewer.

Reads an archive/alst/<live>/ folder (playlist + *_segmentNNNNN.ts, see alst_decode.py) and writes:

  <out>/index.json            members (character id, name, costumes with their avatar root),
                              chunk list, duration, time base
  <out>/motion/chunk_NNNN.bin  CHUNK_SECONDS of every member's MotionCommunicator stream

Placement on stage comes from the stream itself: each costume spawn (3d_costume_*) carries a
CharacterModelInitialData (character id, costume id, position, rotation): the avatar's root, which
the game never moves in these recordings (no CharacterPositionCommunicator updates, no
CharacterMove timeline tracks). The client applies each packet with HumanPoseHandler.SetHumanPose,
so a body position on stage is root + rotation * (packet position * the avatar's humanScale).

Times are seconds on the archive video's clock (0 = the live's start, the same clock as
archive/hls/<date>/index.m3u8). Each packet carries the sender's own time (seconds since the room
was created); the offset to video time is calibrated as the median of
(packet time - (record wall-clock time - live start)) over the whole recording.

chunk_NNNN.bin, little-endian:
  char[4] "LLM1", u16 version (1), u16 member count, f32 chunk start, f32 chunk end
  per member:
    u16 character id, u16 reserved, u32 frame count n
    f32 time[n]
    f32 body_position[n][3]   HumanPose.bodyPosition: relative to the avatar root, divided by
                              the avatar's humanScale (not world metres)
    f32 body_rotation[n][4]   HumanPose.bodyRotation, Unity quaternion x, y, z, w
    i16 muscles[n][95]        Unity HumanTrait muscle order, value * 1000
    (zero padding to a multiple of 4 bytes)

Standard library only, so it runs with the transfer VM's python3.

Usage:
  alst_export.py <alst dir> <out dir> --live-start 2026-03-30T10:50:00.489Z [--chunk-seconds 60]
  (--faces, --subbones and --items write only lip/expressions, sub-bones or items.json + props.json;
  a full or --index-only export also writes items.json, the hand props, and props.json, a
  With×MEETS room's props)
"""
from __future__ import annotations

import argparse
import datetime
import json
import math
import re
import statistics
import struct
import sys
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import alst_decode as A  # noqa: E402

CHUNK_VERSION = 1
# index.json keys this script writes only when they apply (a re-export without them drops them)
CONDITIONAL_KEYS = {"gaps", "camera", "props", "cameras", "videoOffset", "covers"}


def playlist_segments(folder: Path) -> list[Path]:
    m3u8 = next(folder.glob("*.m3u8"))
    names = [l.strip() for l in m3u8.read_text().splitlines() if l.strip() and not l.startswith("#")]
    return [folder / n for n in names]


def missing_segments(folder: Path, segments: list[Path], video_offset: float) -> list[list[float]]:
    """[start, end] video seconds of the playlist's segments that aren't in the folder (a mirror that
    lacks a few), merged; each segment covers its #EXTINF seconds from the recording's start."""
    m3u8 = next(folder.glob("*.m3u8"))
    durations = [float(l.split(":", 1)[1].split(",")[0]) for l in m3u8.read_text().splitlines() if l.startswith("#EXTINF")]
    if len(durations) != len(segments):
        durations = [10.0] * len(segments)
    gaps, t = [], 0.0
    for seg, d in zip(segments, durations):
        if not seg.exists() or seg.stat().st_size == 0:
            a, b = max(0.0, t - video_offset), t + d - video_offset
            if b > 0:
                if gaps and abs(gaps[-1][1] - a) < 1e-6:
                    gaps[-1][1] = round(b, 3)
                else:
                    gaps.append([round(a, 3), round(b, 3)])
        t += d
    return gaps


def costume_owner(blob: bytes) -> int | None:
    """Costume spawn field 11 carries the owner's character id as a u32 somewhere inside."""
    for i in range(0, len(blob) - 3):
        (v,) = struct.unpack_from("<I", blob, i)
        if v in A.CHARACTERS:
            return v
    return None


def costume_root(blob: bytes) -> tuple[list[float], list[float]] | None:
    """Costume spawn field 11 is a MemoryPack Inspix.CharacterModelInitialData behind a u8 + i32 +
    i32 length header: i32 CharacterId, i32 CostumeId, Vector3 Position, Quaternion Rotation.
    -> (position, rotation x/y/z/w) of the avatar root."""
    if len(blob) < 9 + 36 or struct.unpack_from("<i", blob, 5)[0] != 36:
        return None
    vals = struct.unpack_from("<3f4f", blob, 9 + 8)
    return [round(v, 6) for v in vals[:3]], [round(v, 6) for v in vals[3:]]


def item_init(blob: bytes) -> dict[int, bytes]:
    """CharacterItemManipulator spawn field 11: u8 + i32 + i32 length header, then u8, i32 count and
    that many (u8 RpcId, i32 length, value) SyncProperty values of Inspix ItemManipulator:
    0 CharacterId (i32), 1 ItemId (i32), 2 IsVisible (bool). -> {RpcId: value bytes}; a truncated or
    malformed list stops at the last whole value."""
    out, o = {}, 9
    if len(blob) < o + 5:
        return out
    (count,) = struct.unpack_from("<i", blob, o + 1)
    o += 5
    for _ in range(max(0, count)):
        if o + 5 > len(blob):
            break
        rpc, n = blob[o], struct.unpack_from("<i", blob, o + 1)[0]
        if n < 0 or o + 5 + n > len(blob):
            break
        out[rpc] = blob[o + 5:o + 5 + n]
        o += 5 + n
    return out


def track_item(items: dict, kind: int, tid, fields: dict, t: float) -> None:
    """Follow the members' hand props (microphones, fans, ...): the stream's CharacterItemManipulator
    objects. The game (ItemManipulator.CreateItemObject / SetupItemObject) instantiates
    3d_item_<ItemId:D9> under the manipulator and ItemSyncTransform copies the bind bone's world
    position and rotation onto the manipulator every frame; the item record (masterdata liveitems:
    label, bind bone, pose) is in live/item/items.json (scripts/export_live_items.py). Each costume
    change destroys the items and spawns new ones. IsVisible updates carry no time of their own, so
    t is the record time (video seconds), like the costume spawns.
    items: {"open": {object id: entry}, "all": [entry]}, filled across segments."""
    t = round(max(0.0, t), 3)
    open_ = items.setdefault("open", {})
    if kind == 128 and A.spawn_name(fields.get(10, [b""])[0]) == "CharacterItemManipulator":
        init = item_init(fields.get(11, [b""])[0])
        if tid in open_ or len(init.get(0, b"")) < 4 or len(init.get(1, b"")) < 4:
            return
        entry = {"cid": struct.unpack_from("<i", init[0])[0], "item": struct.unpack_from("<i", init[1])[0],
                 "from": t, "until": None, "visible": [[t, int(init.get(2, b"\1")[:1] == b"\1")]]}
        open_[tid] = entry
        items.setdefault("all", []).append(entry)
    elif kind == 129 and tid in open_:
        for method, blob in zip(fields.get(9) or [0] * len(fields.get(10, [])), fields.get(10, [])):  # RpcId 0 is left out
            vis = open_[tid]["visible"]
            if method == 2 and blob[:1] in (b"\0", b"\1") and vis[-1][1] != blob[0]:
                vis.append([t, blob[0]])
    elif kind == 130 and tid in open_:
        open_.pop(tid)["until"] = t  # the id is free again: a later spawn with it is a new prop


def fixed_camera(blob: bytes) -> dict | None:
    """A Prefabs/Camera/FixedCamera spawn's InitData: the SyncProperty header (u8, i32 length, u8, i32
    count, u8 RpcId 0, i32 length), then a MemoryPack CreatedFixedCameraInitialParam: member count, a
    UTF-8 string (i32 ~char count, i32 byte count, bytes), Vector3 position, Vector3 euler angles (Unity
    degrees), f32 viewSize (the vertical field of view of a created camera:
    FixedCamera.ConvertPhysicalCameraParamsIfNeeded), bool, i32 Index. -> {name, position, euler, fov,
    index} in Unity world space, or None.
    MemoryPack's UTF-8 string header is ~(byte count) then the UTF-16 char count: the same number for an
    ASCII name (the With×MEETS cameras), but not for Japanese ones (Bloom Garden Party's 八重咲_MC_...),
    so the length is the first field."""
    o = 20
    if len(blob) < o + 8:
        return None
    n = ~struct.unpack_from("<i", blob, o)[0]
    if n < 0 or len(blob) < o + 8 + n + 33:
        return None
    name = blob[o + 8:o + 8 + n].decode("utf-8", "replace")
    *v, fov, _, idx = struct.unpack_from("<3f3ff?i", blob, o + 8 + n)
    if not all(math.isfinite(x) and abs(x) < 1e4 for x in (*v, fov)):
        return None  # not a camera's init data
    return {"name": name, "position": [round(x, 4) for x in v[:3]], "euler": [round(x, 3) for x in v[3:]],
            "fov": round(fov, 3), "index": idx}


def track_prop(items: dict, kind: int, tid, fields: dict, t: float) -> None:
    """Follow the room props of a With×MEETS: the stream's ScenePropManipulator objects (5.1.0
    dump.cs, an AlstromeriaComponent). SyncProperties: 0 propId (i32, masterdata liveprops), 1
    WorldPosition (Vector3), 2 WorldRotation (Quaternion), 3 IsVisible (bool), 4 AnimationTrigger
    (string). CreatePropFromMasterId (RVA 0x502382C) instantiates the prop's prefab only if the venue
    lists it (LiveLocationsMasterExtension.PropsIdsArray), under the manipulator at the prefab's own
    world pose; the WorldPosition/WorldRotation handlers then set the prop's world transform. Most props
    never send them and stay where the prefab puts them. The state is re-sent in every segment, so
    only changes are kept. t is the record time (video seconds), like the hand props.
    items["props"]: {"open": {object id: entry}, "all": [entry]}."""
    t = round(max(0.0, t), 3)
    props = items.setdefault("props", {})
    open_ = props.setdefault("open", {})
    if kind == 128 and A.spawn_name(fields.get(10, [b""])[0]) == "Prefabs/ScenePropManipulator":
        init = item_init(fields.get(11, [b""])[0])
        if tid in open_ or len(init.get(0, b"")) < 4:
            return
        entry = {"prop": struct.unpack_from("<i", init[0])[0], "from": t, "until": None,
                 "visible": [], "position": [], "rotation": [], "trigger": [], "images": []}
        open_[tid] = entry
        props.setdefault("all", []).append(entry)
    elif kind == 129 and tid in open_:
        e = open_[tid]
        for method, blob in zip(fields.get(9) or [0] * len(fields.get(10, [])), fields.get(10, [])):  # RpcId 0 is left out
            if method == 1 and len(blob) >= 12:
                key, val = "position", [round(v, 4) for v in struct.unpack_from("<3f", blob)]
            elif method == 2 and len(blob) >= 16:
                key, val = "rotation", [round(v, 5) for v in struct.unpack_from("<4f", blob)]
            elif method == 3 and blob[:1] in (b"\0", b"\1"):
                key, val = "visible", blob[0]
            elif method == 4 and len(blob) >= 4:
                (n,) = struct.unpack_from("<i", blob)
                key, val = "trigger", blob[4:4 + max(0, n)].decode("utf-8", "replace")
            elif method == 10 and len(blob) >= 8:
                # AlstTvScreenReceiver.JoinedImageFileName on the same object: the whiteboard / TV
                # pictures, comma-separated, one per TvScreenObject (MemoryPack string: i32 ~chars,
                # i32 bytes, UTF-8), downloaded from the asset server's wiht_fes_images/ (gone)
                (n,) = struct.unpack_from("<i", blob, 4)
                key, val = "images", blob[8:8 + max(0, n)].decode("utf-8", "replace")
            else:
                continue
            if not e[key] or e[key][-1][1] != val:
                e[key].append([t, val])
    elif kind == 130 and tid in open_:
        open_.pop(tid)["until"] = t


def unity_euler_quat(deg) -> list[float]:
    """Quaternion.Euler (Unity's ZXY order) from euler degrees -> x, y, z, w."""
    return [round(v, 6) for v in A.euler_to_quat(deg)]


def track_cameras(items: dict, kind: int, tid, fields: dict, t: float) -> None:
    """The broadcast's camera switching (5.1.0 dump.cs):
    - SwitchReceiver: a 36-byte SwitcherPacket (raw struct): i32 ProgramPassCameraType, i32 ProgramPassCameraId,
      i32 PresetPassCameraType, i32 PresetPassCameraId, f32 ProgramPassAlpha, f32 FadeTime, ... -> the camera on
      air (CameraType: 1 Fixed, 2 Target, 3 Virtual, 4 CameraMan, 10 Timeline, 11 LookAt). Re-sent every segment.
    - Prefabs/Camera/Cameraman: 36-byte MoveHandyCameraPacket (Vector3 Position, Quaternion Rotation, f32 ViewSize,
      bool IsOrthographic) at 30 Hz; in the With×MEETS it moves only before the video starts.
    - VirtualCameraContainer: RpcId 0 VirtualCameraSyncParameter (long CompressedPosition, long CompressedRotation
      in MotionDataPacking, double SyncTime), RpcId 1 Fov (byte, degrees).
    Fixed cameras are index.json cameras (their Index = the switcher's id). items["cam"] collects changes."""
    cam = items.setdefault("cam", {"names": {}, "switch": [], "man": [], "virtual": [], "fov": []})
    if kind == 128:
        cam["names"][tid] = A.spawn_name(fields.get(10, [b""])[0])
        return
    if kind != 129 or tid not in cam["names"]:
        return
    name = cam["names"][tid]
    for method, blob in zip(fields.get(9) or [0] * len(fields.get(10, [])), fields.get(10, [])):
        if name == "SwitchReceiver" and len(blob) >= 24:
            ptype, pid = struct.unpack_from("<ii", blob)
            if not cam["switch"] or cam["switch"][-1][1:] != [ptype, pid]:
                cam["switch"].append([t, ptype, pid])
        elif name == "Prefabs/Camera/Cameraman" and len(blob) >= 32:
            v = [round(x, 4) for x in struct.unpack_from("<3f4ff", blob)]
            if not cam["man"] or cam["man"][-1][1:] != v:
                cam["man"].append([t, *v])
        elif name == "VirtualCameraContainer" and method == 0 and len(blob) >= 16:
            pos, rot = struct.unpack_from("<qq", blob)
            v = [round(x, 4) for x in A.unpack_position(pos)] + unity_euler_quat(A.unpack_euler(rot))
            if not cam["virtual"] or cam["virtual"][-1][1:] != v:
                cam["virtual"].append([t, *v])
        elif name == "VirtualCameraContainer" and method == 1 and blob:
            if not cam["fov"] or cam["fov"][-1][1] != blob[0]:
                cam["fov"].append([t, blob[0]])


def write_cameras(items: dict, out_dir: Path) -> bool:
    """<out>/camera.json: {"format", "switch": [[t, program camera type, id]], "cameraman": [[t, x, y, z, qx, qy,
    qz, qw, fov]], "virtual": [[t, x, y, z, qx, qy, qz, qw]], "virtualFov": [[t, degrees]]}: changes only, video
    seconds (state from before the video start at 0), Unity world space. -> whether it was written."""
    cam = items.get("cam")
    if not cam or not cam["switch"]:
        return False
    def from_zero(rows):  # the state at the video's start, then the changes after it
        before = [r for r in rows if r[0] <= 0]
        return ([[0.0, *before[-1][1:]]] if before else []) + [[round(r[0], 3), *r[1:]] for r in rows if r[0] > 0]
    # the virtual camera streams at 30 Hz with millimetre jitter whether it's on air or not: keep it only while
    # on air (CameraType 3) and only moves of 2 mm or 0.2 degrees
    on_air = [(a[0] - 1, (b[0] if b else 1e9) + 1) for a, b in zip(cam["switch"], cam["switch"][1:] + [None]) if a[1] == 3]
    virtual, last = [], None
    for r in cam["virtual"]:
        if not any(lo <= r[0] <= hi for lo, hi in on_air):
            continue
        if last is not None:
            moved = max(abs(r[i] - last[i]) for i in (1, 2, 3))
            dot = abs(sum(r[i] * last[i] for i in (4, 5, 6, 7)))
            if moved < 0.002 and dot > 0.9999985:  # cos(0.1 degree): half the 0.2 degree rotation
                continue
        virtual.append(r)
        last = r
    (out_dir / "camera.json").write_text(json.dumps({
        "format": "live-camera/1", "switch": from_zero(cam["switch"]), "cameraman": from_zero(cam["man"]),
        "virtual": from_zero(virtual), "virtualFov": from_zero(cam["fov"])}, separators=(",", ":")))
    print(f"wrote camera.json: {len(cam['switch'])} switcher states, {len(cam['man'])} cameraman poses, "
          f"{len(virtual)} virtual camera poses on air")
    return True


def track_foot_shadow(items: dict, kind: int, tid, fields: dict, t: float) -> None:
    """FootShadowManipulator (5.1.0 dump.cs): SyncProperties 0 characterId, 1 isVisible, a 16-byte
    FootShadowActivateCommand (bool IsActive, 7 bytes padding, double SyncTime). The shadow is a MetaballShadow
    under the member (src/live/footShadow.ts). items["shadow"]: {object id: character id}, {character id: changes}."""
    sh = items.setdefault("shadow", {"owners": {}, "changes": {}})
    if kind == 128 and A.spawn_name(fields.get(10, [b""])[0]) == "FootShadowManipulator":
        cid = A.spawn_character(fields.get(11, [b""])[0])
        if cid:
            sh["owners"][tid] = cid
    elif kind == 129 and tid in sh["owners"]:
        for method, blob in zip(fields.get(9) or [0] * len(fields.get(10, [])), fields.get(10, [])):
            if method == 1 and len(blob) >= 1 and blob[0] in (0, 1):
                ch = sh["changes"].setdefault(sh["owners"][tid], [])
                if not ch or ch[-1][1] != blob[0]:
                    ch.append([round(t, 3), blob[0]])


def track_covers(items: dict, kind: int, tid, fields: dict, t: float) -> None:
    """CoverImageReceiver (5.1.0 dump.cs CoverImageCommand: string CoverImageName, double SyncTime): the full-screen
    still a stream shows instead of the 3D view (the waiting screen, a reading's title card, the ending). Updates
    are the MemoryPack command (member count 2, then the string: i32 ~chars, i32 bytes, UTF-8) or the bare string.
    The images are hashed names like the TV pictures' (gone from every mirror; withmeets_tv_images.py --covers
    takes them from the video). items["covers"]: {"ids": {object ids}, "changes": [[t, name]]}."""
    cv = items.setdefault("covers", {"ids": set(), "changes": []})
    if kind == 128 and A.spawn_name(fields.get(10, [b""])[0]) == "CoverImageReceiver":
        cv["ids"].add(tid)
    elif kind == 129 and tid in cv["ids"]:
        for blob in fields.get(10, []):
            o = 1 if blob[:1] == b"\x02" else 0
            if len(blob) < o + 4:
                continue
            # MemoryPack string header: 0 = "", -1 = null (both: no cover; sent as a bare 4 bytes to take
            # the cover down), else ~(UTF-8 char count) followed by the byte count and the bytes
            (head,) = struct.unpack_from("<i", blob, o)
            if head in (0, -1):
                name = ""
            elif len(blob) >= o + 8:
                (n,) = struct.unpack_from("<i", blob, o + 4)
                name = blob[o + 8:o + 8 + n].decode("utf-8", "replace") if 0 <= n <= len(blob) - o - 8 else ""
            else:
                continue
            if not cv["changes"] or cv["changes"][-1][1] != name:
                cv["changes"].append([round(t, 3), name])


def cover_changes(items: dict | None) -> list:
    rows = (items or {}).get("covers", {}).get("changes", [])
    before = [r for r in rows if r[0] <= 0]
    return ([[0.0, before[-1][1]]] if before else []) + [r for r in rows if r[0] > 0]


def write_props(items: dict, out_dir: Path) -> None:
    """<out>/props.json: {"format", "props": [{"prop" (liveprops id, prefab 3d_prop_<id:03>), "from",
    "until" (null = to the end), "visible", "position" (Unity world metres), "rotation" (Unity x, y, z, w),
    "trigger" (Animator trigger names): [[t, value], ...] changes only}]}. Written only when the
    recording has props (the With×MEETS rooms; no concert spawns any)."""
    objects = items.get("props", {}).get("all", [])
    if not objects:
        return
    (out_dir / "props.json").write_text(json.dumps(
        {"format": "live-props/1", "props": sorted(objects, key=lambda o: (o["prop"], o["from"]))},
        separators=(",", ":")))
    print(f"wrote props.json: {len(objects)} props {sorted({o['prop'] for o in objects})}")


def write_items(items: dict, out_dir: Path) -> None:
    """<out>/items.json: {"format", "members": {character id: [{"item", "from", "until" (null = to
    the end), "visible": [[t, 0|1], ...] (changes only, starting at "from")}]}}."""
    objects = items.get("all", [])
    members: dict[str, list] = {}
    for o in sorted(objects, key=lambda o: (o["cid"], o["from"])):
        members.setdefault(str(o["cid"]), []).append({k: o[k] for k in ("item", "from", "until", "visible")})
    (out_dir / "items.json").write_text(json.dumps({"format": "live-items/1", "members": members},
                                                   separators=(",", ":")))
    print(f"wrote items.json: {len(objects)} item objects for {len(members)} members, "
          f"items {sorted({o['item'] for o in objects})}")


def scan_segment(path: Path, live_start_us: int, owners: dict, costumes: dict, offsets: list,
                 timeline_events: list | None = None, receivers: dict | None = None,
                 visibility: dict | None = None, faces: dict | None = None, roots: dict | None = None,
                 items: dict | None = None):
    """-> {character id: list of (packet time, pos, quat, muscles bytes)} for one segment.

    costumes: character id -> {costume: first record time (s since live start)}
    roots: (character id, costume) -> set of (position, rotation) avatar roots seen in its spawns
    timeline_events: (packet time, timeline id) from TimelineReceiver updates
    visibility: character id -> set of (packet time of change, visible) from VisibleCommunicator
      (16-byte updates: u8 visible, 7 bytes padding, f64 time of the change on the packet clock)
    items: the hand props (track_item)
    """
    out: dict[int, list] = {}
    receivers = {} if receivers is None else receivers
    for _, rec_ts, payload in A.iter_records(path.read_bytes()):
        for field, wt, v in A.try_message(payload) or []:
            if field != 16 or wt != 2:
                continue
            for kind, iwt, inner in A.try_message(v) or []:
                if iwt != 2:
                    continue
                fields: dict[int, list] = {}
                for f, w, x in A.try_message(inner) or []:
                    fields.setdefault(f, []).append(x)
                tid = fields.get(8, [None])[0]
                if items is not None:
                    track_item(items, kind, tid, fields, (rec_ts - live_start_us) / 1e6)
                    track_prop(items, kind, tid, fields, (rec_ts - live_start_us) / 1e6)
                    track_cameras(items, kind, tid, fields, (rec_ts - live_start_us) / 1e6)
                    track_foot_shadow(items, kind, tid, fields, (rec_ts - live_start_us) / 1e6)
                    track_covers(items, kind, tid, fields, (rec_ts - live_start_us) / 1e6)
                if kind == 128:
                    name = A.spawn_name(fields.get(10, [b""])[0])
                    extra = fields.get(11, [b""])[0]
                    if name == "MotionCommunicator":
                        owners[tid] = A.spawn_character(extra)
                    elif name == "TimelineReceiver":
                        receivers[tid] = "timeline"
                    elif name == "VisibleCommunicator":
                        receivers[tid] = ("visible", A.spawn_character(extra))
                    elif name == "LipCommunicator":
                        receivers[tid] = ("lip", A.spawn_character(extra))
                    elif name == "Prefabs/Camera/FixedCamera" and items is not None:
                        cam = fixed_camera(extra)
                        if cam and cam not in items.setdefault("cameras", []):
                            items["cameras"].append(cam)
                    elif name == "ExpressionCommunicator":
                        receivers[tid] = ("expr", A.spawn_character(extra))
                    elif name.startswith("3d_costume_"):
                        cid = costume_owner(extra)
                        if cid:
                            costumes.setdefault(cid, {}).setdefault(name, (rec_ts - live_start_us) / 1e6)
                            root = costume_root(extra)
                            if root and roots is not None:
                                roots.setdefault((cid, name), set()).add((tuple(root[0]), tuple(root[1])))
                elif kind == 129 and isinstance(receivers.get(tid), tuple):
                    what, cid = receivers[tid]
                    for blob in fields.get(10, []):
                        if not cid:
                            continue
                        if what == "visible" and visibility is not None and len(blob) >= 16:
                            visibility.setdefault(cid, set()).add(
                                (round(struct.unpack_from("<d", blob, 8)[0], 3), bool(blob[0])))
                        elif what == "lip" and faces is not None and len(blob) >= 32:
                            # LipSyncData: f32 Mouth_A, I, U, E, O, Close; f64 SendTimeSec
                            *mouth, sent = struct.unpack_from("<6fd", blob, 0)
                            faces["lip"].setdefault(cid, {})[round(sent, 4)] = mouth
                        elif what == "expr" and faces is not None and len(blob) >= 24:
                            # ExpressionData: i32 NextId, i32 LastId, f32 Weight, bool IsSwitchControl, f64 SendTimeSec
                            nxt, last, weight, switch, sent = struct.unpack_from("<iif?3xd", blob, 0)
                            faces["expr"].setdefault(cid, {})[round(sent, 4)] = (nxt, last, weight, switch)
                elif kind == 129 and receivers.get(tid) == "timeline" and timeline_events is not None:
                    for blob in fields.get(10, []):
                        if len(blob) >= 16:
                            tl_id, _, start = struct.unpack_from("<iid", blob, 0)
                            timeline_events.append((start, tl_id))
                elif kind == 129 and owners.get(tid):
                    for blob in fields.get(10, []):
                        if len(blob) != A.MOTION_PACKET_BYTES:
                            continue
                        p = A.decode_motion_packet(blob)
                        offsets.append(p["time"] - (rec_ts - live_start_us) / 1e6)
                        out.setdefault(owners[tid], []).append(
                            (p["time"], p["body_position"], p["body_rotation"], blob[16:206], blob[206:542]))
    return out


RESET_TOLERANCE = 1e-4


def is_reset_frame(frame) -> bool:
    """A tracking-restart frame: when a performer's tracking restarts between songs the recording holds
    a few seconds without frames, then the body at (0, 1, 0) and at (root x, 1, 0) with an identity
    rotation and a default pose, usually two per restart (撫子祭: 17 frames over 8 restarts, 竜胆祭 21).
    ALST stores the rotation exactly; MRS packing leaves it up to 3e-6 off (103期10-12月度: 38 frames),
    so the tolerance is RESET_TOLERANCE (motion.ts has the same). No real body rotation is that close to identity. Also dropped from the
    sub-bone chunks (the same frames), so callers filter the {cid: frames} they write and count with
    drop_reset_frames."""
    q = frame[2]
    return max(abs(q[0]), abs(q[1]), abs(q[2])) < RESET_TOLERANCE and abs(abs(q[3]) - 1) < RESET_TOLERANCE


def drop_reset_frames(members: dict[int, list]) -> dict[int, list]:
    """{cid: frames} without the tracking-restart frames (and members left with none)."""
    members = {cid: [f for f in frames if not is_reset_frame(f)] for cid, frames in members.items()}
    return {cid: frames for cid, frames in members.items() if frames}


def details_fields(details: dict) -> dict:
    """index.json fields from the archive details (get_fes_archive_data): "chapters" [{name, start
    (video seconds), extra (the With×MEETS AFTER, for fans past the gift threshold)}] and "stage"
    (live_location_id = the venue scene number, 3d_stage_NN; With×MEETS rooms are livelocations 3,
    6, 7, ...). Concerts label their setlist from timelines instead (live_setlist.py)."""
    out: dict = {"chapters": [{"name": c["name"], "start": c["play_time_second"], "extra": bool(c.get("is_extra"))}
                              for c in sorted(details.get("chapters", []), key=lambda c: c["play_time_second"])]}
    if details.get("live_location_id"):
        out["stage"] = f"3d_stage_{int(details['live_location_id']):02d}"
    return out


def write_chunk(path: Path, start: float, end: float, members: dict[int, list], offset: float) -> int:
    members = drop_reset_frames(members)  # callers drop them first, for their frame counts
    buf = bytearray(b"LLM1")
    buf += struct.pack("<HHff", CHUNK_VERSION, len(members), start, end)
    for cid in sorted(members):
        frames = sorted(members[cid], key=lambda f: f[0])
        n = len(frames)
        buf += struct.pack("<HHI", cid, 0, n)
        buf += array("f", [f[0] - offset for f in frames]).tobytes()
        buf += array("f", [c for f in frames for c in f[1]]).tobytes()
        buf += array("f", [c for f in frames for c in f[2]]).tobytes()
        buf += b"".join(f[3] for f in frames)  # already little-endian int16 x 95
        while len(buf) % 4:
            buf += b"\0"
    path.write_bytes(bytes(buf))
    return len(buf)


def write_sub_chunk(path: Path, members: dict[int, list], offset: float) -> int:
    """Sub-bone chunk, little-endian: "LLS1", u16 version (1), u16 members; per member: u16 character
    id, u16 reserved, u32 n, f32 time[n], i16 position[n][16][3] (Unity local, 0.1 mm),
    i16 rotation[n][26][4] (Unity local quaternion x, y, z, w * 32767), padding to 4 bytes.
    Bone order is the costume's SubBoneReference (avatar JSON "subBones")."""
    buf = bytearray(b"LLS1") + struct.pack("<HH", 1, len(members))
    for cid in sorted(members):
        frames = sorted(members[cid], key=lambda f: f[0])
        buf += struct.pack("<HHI", cid, 0, len(frames))
        buf += array("f", [f[0] - offset for f in frames]).tobytes()
        pos, rot = array("h"), array("h")
        for f in frames:
            sub = f[4]
            for i in range(16):
                for c in A.unpack_position(struct.unpack_from("<Q", sub, 8 * i)[0]):
                    pos.append(max(-32767, min(32767, round(c * 10000))))
            for i in range(26):
                q = A.euler_to_quat(A.unpack_euler(struct.unpack_from("<Q", sub, 128 + 8 * i)[0]))
                rot.extend(max(-32767, min(32767, round(c * 32767))) for c in q)
        buf += pos.tobytes() + rot.tobytes()
        while len(buf) % 4:
            buf += b"\0"
    path.write_bytes(bytes(buf))
    return len(buf)


def write_faces(out_dir: Path, faces: dict, offset: float, chunk_seconds: float) -> None:
    """lip/chunk_NNNN.bin + expressions.json (video time).

    lip chunk, little-endian: "LLL1", u16 version (1), u16 members; per member: u16 character id,
    u16 reserved, u32 n, f32 time[n], u8 mouth[n][6] (A, I, U, E, O, Close, x255), padding to 4.
    expressions.json: {character id: {"t": [...], "next": [...], "last": [...], "w": [...],
    "switch": [...]}} in time order, consecutive duplicates removed.
    """
    (out_dir / "lip").mkdir(parents=True, exist_ok=True)
    by_chunk: dict[int, dict[int, list]] = {}
    for cid, frames in faces["lip"].items():
        for sent, mouth in frames.items():
            t = sent - offset
            if t < 0:
                continue  # before the archive video
            by_chunk.setdefault(max(0, int(t // chunk_seconds)), {}).setdefault(cid, []).append((t, mouth))
    total = 0
    for idx, members in sorted(by_chunk.items()):
        buf = bytearray(b"LLL1") + struct.pack("<HH", 1, len(members))
        for cid in sorted(members):
            fr = sorted(members[cid])
            buf += struct.pack("<HHI", cid, 0, len(fr))
            buf += array("f", [f[0] for f in fr]).tobytes()
            buf += bytes(max(0, min(255, round(v * 255))) for f in fr for v in f[1])
            while len(buf) % 4:
                buf += b"\0"
        (out_dir / "lip" / f"chunk_{idx:04d}.bin").write_bytes(bytes(buf))
        total += len(buf)
    expr = {}
    for cid, events in faces["expr"].items():
        cols = {"t": [], "next": [], "last": [], "w": [], "switch": []}
        prev = None
        for sent, (nxt, last, w, switch) in sorted(events.items()):
            key = (nxt, last, round(w, 2), switch)
            if key == prev:
                continue
            prev = key
            cols["t"].append(round(sent - offset, 3))
            cols["next"].append(nxt)
            cols["last"].append(last)
            cols["w"].append(round(w, 3))
            cols["switch"].append(bool(switch))
        expr[str(cid)] = cols
    (out_dir / "expressions.json").write_text(json.dumps(expr, separators=(",", ":")))
    print(f"wrote {len(by_chunk)} lip chunks ({total / 1e6:.1f} MB) and expressions for {len(expr)} members "
          f"({sum(len(v['t']) for v in expr.values())} events)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("alst_dir", type=Path)
    ap.add_argument("out_dir", type=Path)
    ap.add_argument("--live-start", required=True, help="ISO time the archive video starts (archive list live_start_time)")
    ap.add_argument("--chunk-seconds", type=float, default=60.0)
    ap.add_argument("--title", default="")
    ap.add_argument("--video", default="", help="video playlist path, recorded in index.json")
    ap.add_argument("--index-only", action="store_true", help="rebuild index.json, keep the existing chunks")
    ap.add_argument("--faces", action="store_true", help="only write lip chunks + expressions.json")
    ap.add_argument("--subbones", action="store_true", help="only write sub-bone chunks (sub/chunk_NNNN.bin)")
    ap.add_argument("--video-offset", type=float, default=0.0,
                    help="seconds from --live-start (the recording's start) to the archive video's start: about "
                         "540 for a With×MEETS, whose video starts when the stream went on air (measure it with "
                         "alst_audio_sync.py); motion recorded before the video is dropped")
    ap.add_argument("--details", type=Path,
                    help="the archive's details JSON (archives_metadata/<id>.json): chapters and stage (With×MEETS)")
    ap.add_argument("--items", action="store_true", help="only write items.json (hand props) and props.json (room props); a full export writes them too")
    ap.add_argument("--portrait", action="store_true",
                    help="the stream was broadcast upright (a 1080×1920 video, LiveScreenOrientation Portrait): index.json "
                         "portrait, and the viewer frames it 9:16 (its fixed cameras keep their vertical fov on that screen)")
    a = ap.parse_args()

    live_start = datetime.datetime.fromisoformat(a.live_start.replace("Z", "+00:00"))
    # the clock's 0 is the archive video's start
    live_start_us = int(live_start.timestamp() * 1e6) + round(a.video_offset * 1e6)
    segments = playlist_segments(a.alst_dir)
    gaps = missing_segments(a.alst_dir, segments, a.video_offset)
    if gaps:
        print(f"{len(segments) - sum(s.exists() for s in segments)} segments missing from the mirror: gaps {gaps}")
    segments = [s for s in segments if s.exists() and s.stat().st_size > 0]
    if a.items:
        a.out_dir.mkdir(parents=True, exist_ok=True)
        items: dict = {}
        for seg in segments:
            scan_segment(seg, live_start_us, {}, {}, [], items=items)
        write_items(items, a.out_dir)
        write_props(items, a.out_dir)
        camera = write_cameras(items, a.out_dir)
        ix_path = a.out_dir / "index.json"
        if ix_path.exists():  # the viewer reads props.json / camera.json only when the index says they exist
            ix = json.loads(ix_path.read_text())
            n_props = len(items.get("props", {}).get("all", []))
            for k in ("props", "camera", "cameras", "covers"):
                ix.pop(k, None)
            ix.update({**({"props": n_props} if n_props else {}), **({"camera": True} if camera else {}),
                       **({"cameras": items["cameras"]} if items.get("cameras") else {}),
                       **({"covers": c} if (c := cover_changes(items)) else {})})
            shadow = items.get("shadow", {}).get("changes", {})
            for m in ix.get("members", []):
                m.pop("footShadow", None)
                if shadow.get(m["characterId"]):
                    m["footShadow"] = shadow[m["characterId"]]
            ix_path.write_text(json.dumps(ix, indent=1, ensure_ascii=False))
        return
    (a.out_dir / "motion").mkdir(parents=True, exist_ok=True)

    # Pass 1: calibrate the packet clock against video time on a sample of segments.
    owners, costumes, offsets = {}, {}, []
    for seg in segments[:: max(1, len(segments) // 20)]:
        scan_segment(seg, live_start_us, owners, costumes, offsets)
    # no motion packets: a stream without a 3D member (a With×MEETS that showed only a cover image);
    # it still gets an index (no members), the props and chapters
    offset = statistics.median(offsets) if offsets else 0.0
    print(f"{len(segments)} segments; packet time - video time = {offset:.3f}s (from {len(offsets)} packets)")

    # Pass 2: stream every segment into fixed-length chunks.
    chunks, pending, sums, counts = [], {}, {}, 0
    chunk_idx, total_bytes = 0, 0
    bounds = lambda i: (i * a.chunk_seconds, (i + 1) * a.chunk_seconds)  # noqa: E731
    last_t = 0.0
    flushed: set[int] = set()
    late = 0  # frames that arrived after their chunk was written (dropped, not overwritten)

    def flush(idx: int):
        nonlocal total_bytes
        members = drop_reset_frames({cid: fr for cid, fr in pending.get(idx, {}).items() if fr})
        if not members:
            pending.pop(idx, None)
            return
        flushed.add(idx)
        s, e = bounds(idx)
        name = f"chunk_{idx:04d}.bin"
        if a.subbones:
            (a.out_dir / "sub").mkdir(parents=True, exist_ok=True)
            total_bytes += write_sub_chunk(a.out_dir / "sub" / name, members, offset)
            pending.pop(idx, None)
            return
        total_bytes += write_chunk(a.out_dir / "motion" / name, s, e, members, offset)
        chunks.append({"file": f"motion/{name}", "start": s, "end": e,
                       "frames": {str(c): len(f) for c, f in members.items()}})
        pending.pop(idx, None)

    costumes, timeline_events, receivers, visibility, roots = {}, [], {}, {}, {}
    faces = {"lip": {}, "expr": {}} if a.faces else None
    items: dict | None = None if a.faces or a.subbones else {}
    for i, seg in enumerate(segments):
        per_member = scan_segment(seg, live_start_us, owners, costumes, [], timeline_events, receivers, visibility,
                                  faces, roots, items)
        if a.faces:
            if i % 50 == 0:
                print(f"  segment {i}/{len(segments)} (faces)", flush=True)
            continue
        if a.index_only:
            for cid, frames in per_member.items():
                for fr in frames:
                    if fr[0] - offset < 0:
                        continue  # before the archive video, as the full export drops it
                    last_t = max(last_t, fr[0] - offset)
                    s = sums.setdefault(cid, [0.0, 0.0, 0.0])
                    for k in range(3):
                        s[k] += fr[1][k]
                    counts += 1
            if i % 50 == 0:
                print(f"  segment {i}/{len(segments)} (index only)", flush=True)
            continue
        for cid, frames in per_member.items():
            for fr in frames:
                vt = fr[0] - offset
                if vt < 0:
                    continue  # recorded before the archive video starts (the With×MEETS waiting room)
                last_t = max(last_t, vt)
                idx = int(vt // a.chunk_seconds)
                if idx in flushed:
                    late += 1
                    continue
                pending.setdefault(idx, {}).setdefault(cid, []).append(fr)
                s = sums.setdefault(cid, [0.0, 0.0, 0.0])
                for k in range(3):
                    s[k] += fr[1][k]
                counts += 1
        # a chunk is complete once every buffered frame is past its end (allow one segment of jitter)
        for idx in sorted(pending):
            if (idx + 1) * a.chunk_seconds < last_t - 15:
                flush(idx)
        if i % 50 == 0:
            print(f"  segment {i}/{len(segments)} (video t = {last_t:.0f}s)", flush=True)
    for idx in sorted(pending):
        flush(idx)
    if late:
        print(f"warning: dropped {late} frames that arrived more than 15 s after their chunk was written")

    if a.faces:
        write_faces(a.out_dir, faces, offset, a.chunk_seconds)
        return
    if a.subbones:
        print(f"wrote {total_bytes / 1e6:.1f} MB of sub-bone chunks -> {a.out_dir / 'sub'}")
        return

    n_frames = {cid: 0 for cid in sums}
    if a.index_only:  # keep the chunk list of the existing index
        old = json.loads((a.out_dir / "index.json").read_text())
        chunks = old["chunks"]
        n_frames = {m["characterId"]: m["frames"] for m in old["members"]}
    for c in chunks if not a.index_only else []:
        for cid, n in c["frames"].items():
            n_frames[int(cid)] += n

    def changes(events: set) -> list[dict]:
        out, prev = [], None
        for t, vis in sorted(events):
            if vis != prev:
                out.append({"t": round(t - offset, 3), "visible": vis})
                prev = vis
        return out

    def costume_entry(cid: int, costume: str, t: float) -> dict:
        entry = {"from": round(max(0.0, t), 3), "costume": costume}
        seen_roots = sorted(roots.get((cid, costume), set()))
        if len(seen_roots) > 1:
            print(f"warning: {costume} ({cid}) spawned at {len(seen_roots)} different roots; using the first")
        if seen_roots:
            entry["root"], entry["rootRotation"] = list(seen_roots[0][0]), list(seen_roots[0][1])
        return entry

    # Setlist: each distinct (timeline id, start) the TimelineReceiver announced, on video time.
    timelines, seen = [], set()
    for start, tl_id in sorted(timeline_events):
        key = (tl_id, round(start, 2))
        if key not in seen:
            seen.add(key)
            timelines.append({"start": round(start - offset, 3), "timeline": f"3d_timeline_{tl_id:010d}"})
    index = {
        "format": "alst-motion-chunks/1",
        "title": a.title,
        "video": a.video,
        "liveStart": a.live_start,
        **({"videoOffset": a.video_offset} if a.video_offset else {}),
        **({"portrait": True} if a.portrait else {}),
        # the director's fixed cameras the stream created (a With×MEETS room's broadcast framing)
        **({"cameras": items["cameras"]} if items and items.get("cameras") else {}),
        # the full-screen stills (CoverImageReceiver): [[t, image name or ""]], from the video's start
        **({"covers": covers} if (covers := cover_changes(items)) else {}),
        # camera.json is written (the broadcast's camera switching)
        **({"camera": True} if items and items.get("cam", {}).get("switch") else {}),
        # props.json is written (room props; the viewer fetches it only then)
        **({"props": len(items["props"]["all"])} if items and items.get("props", {}).get("all") else {}),
        "packetClockOffset": offset,
        "duration": last_t,
        "chunkSeconds": a.chunk_seconds,
        "fps": 15,
        "members": [{"characterId": cid, "name": A.CHARACTERS.get(cid, str(cid)),
                     "costumes": [costume_entry(cid, c, t)
                                  for c, t in sorted(costumes.get(cid, {}).items(), key=lambda kv: kv[1])],
                     "visibility": changes(visibility.get(cid, set())),
                     # FootShadowManipulator's isVisible changes: [[t, 0|1]] (video seconds)
                     **({"footShadow": shadow[cid]} if (shadow := (items or {}).get("shadow", {}).get("changes", {})).get(cid) else {}),
                     "frames": n_frames.get(cid, 0)} for cid in sorted(sums)],
        "timelines": timelines,
        "chunks": sorted(chunks, key=lambda c: c["start"]),
        **({"gaps": gaps} if gaps else {}),
    }
    # Keep what later steps added to an existing index: top-level keys this script doesn't write
    # (stage, videoDelay, ...) and live_setlist.py's timeline labels/titles. stageCentre and member
    # offsets were the old placement guess, superseded by the costume roots.
    prev_path = a.out_dir / "index.json"
    if prev_path.exists():
        prev = json.loads(prev_path.read_text())
        for k, v in prev.items():
            # keys this script writes only when they hold must not outlive the run that dropped them
            if k not in index and k != "stageCentre" and k not in CONDITIONAL_KEYS:
                index[k] = v
        notes = {(t["timeline"], round(t["start"], 1)): t for t in prev.get("timelines", [])}
        for t in index["timelines"]:
            old_t = notes.get((t["timeline"], round(t["start"], 1)), {})
            t.update({k: v for k, v in old_t.items() if k not in ("start", "timeline")})
    if a.details:
        details = json.loads(a.details.read_text())
        index.update(details_fields(details))
        # a stream without a 3D member has no motion to measure its length from: the video's
        index["duration"] = max(index["duration"], details.get("total_play_time_second_including_extra") or 0)
    (a.out_dir / "index.json").write_text(json.dumps(index, indent=1, ensure_ascii=False))
    write_items(items or {}, a.out_dir)
    write_props(items or {}, a.out_dir)
    write_cameras(items or {}, a.out_dir)
    print(f"wrote {len(chunks)} chunks ({total_bytes / 1e6:.1f} MB), {len(index['members'])} members, "
          f"duration {last_t:.0f}s -> {a.out_dir}")


if __name__ == "__main__":
    main()
