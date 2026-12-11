#!/usr/bin/env python3
"""Export a Monobit MRS archive (Fes×LIVE / With×MEETS before 2025-05-29) for the choreo viewer, in
the format scripts/alst_export.py writes: index.json, motion/, sub/, lip/, expressions.json and
items.json.

An MRS recording is archive/mrs/<rec>/<name>.iarc (index) + segment_<uuid>_NNNN.ias (10 s each),
plain bytes, read by the client's Theater.ArchiveSegmentData: a header, init lists (the room state
at the segment's start: spawned objects and buffered RPCs), then timeline records until the end of
the file. LoadTimeLineData (5.1.0 RVA 0x7F14AE0) reads u32 time_ms (since the recording started) |
u8 payload type | u8 | u16 size, then <size> bytes of payload. Payload types:

  11  RPC: u8 target | u32 owner | u16 | u16 object id | u32 len + method | u32 len + data |
      u32 len + option. data is a MrsFoundationLibrary object[] (u32 count, then tagged values:
      0x81 bool, 0x85 i32, 0x86 i64, 0x8b f32, 0xc7 byte[] = u32 len + bytes, ...); option is a
      Hashtable {0: i64 send time, Unix ms}.
  12  CommandPacket: the director's commands; the 102-byte one carries {i64 timeline id, f32 0}:
      the stage timeline (3d_timeline_<id>) that starts then.
  13  spawn: u32 object id | u32 len + prefab name | u32 len + params. Communicator params hold
      int[]{character id}; 3d_costume_<id> params int[]{character id, costume id}, then the avatar
      root as Quaternion (0x73) + Vector3 (0x71), like ALST's CharacterModelInitialData;
      CharacterItemManipulator params object[]{character id, item id, visible}.
  14  destroy: u32 object id | option.
  18  program audio (MusicBroadcaster Opus, see mrs_audio_sync.py); 10 audience/camera packets.

The members' streams are the same as ALST's, as RPCs on their communicators:
  ReceiveMotion(byte[542])     MotionCommunicator: the ALST MotionPacket without its trailing time
  ReceiveLipSync(byte[6])      LipCommunicator: Mouth A, I, U, E, O, Close, 0-100
  ReceiveExpression(byte[4])   ExpressionCommunicator: NextId, LastId, Weight 0-100, IsSwitchControl
  UpdateAvatarVisibility(bool) VisibleCommunicator (ReceiveVisible is FootShadowManipulator's)
  ReceiveItemVisible(bool)     CharacterItemManipulator
The 2023 recordings send motion as SyncMotionData(byte[668], 672 with a Jaw) on the costume (mrs_smd.py) and lip-sync
and expressions as CommandPackets whose first value is the communicator's object id << 16:
  lip-sync     object[6] {u32 id << 16, byte A, I, U, E, O}
  expression   object[4] {u32 id << 16, i32 NextId, i32 LastId, f32 Weight 0-100}

Times: each RPC's send time (the sender's clock, jitter-free) is mapped onto the timeline clock by
the median of (send - time_ms), then onto the archive video's clock with --sync: the
(timeline s, video - timeline s) pairs scripts/mrs_audio_sync.py measures by cross-correlating the
recording's program audio with the video's, interpolated linearly.

Usage:
  mrs_export.py <archive/mrs/<rec> dir> <out dir> --sync 800:0.709,4200:0.809 [--title ...]
      [--live-start ISO] [--video archive/hls/<date>/index.m3u8] [--chunk-seconds 60]
"""
from __future__ import annotations

import argparse
import bisect
import json
import re
import statistics
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import alst_decode as A  # noqa: E402
from alst_export import drop_reset_frames, write_chunk, write_faces, write_items, write_sub_chunk  # noqa: E402

RPC, COMMAND, SPAWN, DESTROY = 11, 12, 13, 14
RECORD_TYPES = {10, RPC, COMMAND, SPAWN, DESTROY, 18}
MOTION_BYTES = 542
SMD_SIZES = (668, 672)  # 2023 recordings' SyncMotionData, 672 with a Jaw word (mrs_smd.SMD_SIZES)
LIP_COMMAND = bytes.fromhex("1a000000020000008101c00600000089")  # 2023 lip-sync CommandPacket
EXPR_COMMAND = bytes.fromhex("1f000000020000008101c00400000089")  # 2023 expression CommandPacket
GAP_SECONDS = 2.0  # slack when snapping a missing segment's span to the motion frames around it
SEND_TIME = bytes.fromhex("e10100000087008a")  # Hashtable, 1 entry, byte key 0, long value
# an init-list spawn entry: u32 object id, u32 len + name, u32 len + params
INIT_SPAWN = re.compile(
    rb"(....)([\x0f-\x18]\x00\x00\x00)(MotionCommunicator|LipCommunicator|ExpressionCommunicator|"
    rb"VisibleCommunicator|CharacterItemManipulator|3d_costume_\d{10})(....)", re.S)


def records(data: bytes) -> tuple[int, list[tuple[int, int, bytes]]]:
    """-> (offset of the timeline, [(time_ms, payload type, payload)]). The timeline is found from
    its first motion record (ReceiveMotion, or the 2023 recordings' SyncMotionData) or heartbeat (sent
    twice a second, so segments without motion keep their spawns and commands), then followed back
    while the record before ends exactly there."""
    first = None
    for m in re.finditer(rb"\x0d\x00\x00\x00ReceiveMotion|\x0e\x00\x00\x00SyncMotionData|"
                         rb"\x10\x00\x00\x00receiveHeartBeat", data):
        if m.start() >= 17 and data[m.start() - 13] == RPC:
            first = m.start() - 17
            break
    if first is None:
        return len(data), []
    t_first = struct.unpack_from("<I", data, first)[0]
    start = first
    while True:
        for p in range(max(0, start - 4096), start - 7):
            t, pt, _, size = struct.unpack_from("<IBBH", data, p)
            if p + 8 + size == start and pt in RECORD_TYPES and abs(t - t_first) < 15000:
                start = p
                break
        else:
            break
    out, o = [], start
    while o + 8 <= len(data):
        t, pt, _, size = struct.unpack_from("<IBBH", data, o)
        if o + 8 + size > len(data):
            break
        out.append((t, pt, data[o + 8:o + 8 + size]))
        o += 8 + size
    return start, out


def tagged(b: bytes, o: int):
    """One MrsFoundationLibrary value at o -> (value, next offset)."""
    tag = b[o]
    o += 1
    if tag in (0x81, 0x87):
        return b[o], o + 1
    if tag == 0x85:
        return struct.unpack_from("<i", b, o)[0], o + 4
    if tag in (0x86, 0x8a):
        return struct.unpack_from("<q", b, o)[0], o + 8
    if tag == 0x8b:
        return struct.unpack_from("<f", b, o)[0], o + 4
    if tag == 0xc7:
        n = struct.unpack_from("<I", b, o)[0]
        return b[o + 4:o + 4 + n], o + 4 + n
    if tag == 0xc0:
        n = struct.unpack_from("<I", b, o)[0]
        o += 4
        vals = []
        for _ in range(n):
            v, o = tagged(b, o)
            vals.append(v)
        return vals, o
    raise ValueError(f"tag {tag:#x}")


def spawn_params(params: bytes) -> tuple[list, tuple | None]:
    """-> (the first array in a spawn's params, (position, rotation x/y/z/w) or None)."""
    i = params.find(b"\xc0")
    while i >= 0:
        try:
            vals, o = tagged(params, i)
        except (ValueError, struct.error, IndexError):
            i = params.find(b"\xc0", i + 1)
            continue
        root = None
        if params[o:o + 1] == b"\x73" and params[o + 17:o + 18] == b"\x71":
            q = struct.unpack_from("<4f", params, o + 1)
            p = struct.unpack_from("<3f", params, o + 18)
            root = ([round(v, 6) for v in p], [round(v, 6) for v in q])
        return vals, root
    return [], None


def rpc(body: bytes) -> tuple[int, str, list, int | None]:
    """-> (object id, method, data values, send time ms or None)."""
    uid, nl = struct.unpack_from("<HI", body, 7)
    name = body[13:13 + nl].decode("ascii", "replace")
    p = 13 + nl
    dl = struct.unpack_from("<I", body, p)[0]
    data = body[p + 4:p + 4 + dl]
    opt = body[p + 8 + dl:]
    vals = []
    if len(data) >= 4:
        o = 4
        try:
            for _ in range(struct.unpack_from("<I", data, 0)[0]):
                v, o = tagged(data, o)
                vals.append(v)
        except (ValueError, struct.error, IndexError):
            pass
    sent = struct.unpack_from("<q", opt, 8)[0] if opt[:8] == SEND_TIME and len(opt) >= 16 else None
    return uid, name, vals, sent


class Clock:
    """send ms / timeline ms -> video seconds."""

    def __init__(self, send_offset_ms: float, sync: list[tuple[float, float]]):
        self.send_offset_ms, self.sync = send_offset_ms, sorted(sync)

    def video(self, timeline_s: float) -> float:
        s = self.sync
        if len(s) == 1:
            return timeline_s + s[0][1]
        (t0, o0), (t1, o1) = (s[0], s[1]) if timeline_s <= s[0][0] else (s[-2], s[-1])
        for a, b in zip(s, s[1:]):
            if a[0] <= timeline_s <= b[0]:
                (t0, o0), (t1, o1) = a, b
        return timeline_s + o0 + (o1 - o0) * (timeline_s - t0) / (t1 - t0)

    def at(self, t_ms: int, sent: int | None) -> float:
        tl = (sent - self.send_offset_ms) if sent is not None else t_ms
        return round(self.video(tl / 1000.0), 4)


def missing_spans(mrs_dir: Path, clock: Clock, motion: dict) -> list[list[float]]:
    """[start, end] video seconds with no motion because segments the .iarc lists are missing from
    the mirror (404 on the host). Segment N covers timeline [10 (N - 1), 10 N] s; a gap runs from the
    last frame before the missing segments to the first one after them (or the recording's end)."""
    iarc = next(mrs_dir.glob("*.iarc"), None)
    if iarc is None:
        return []
    listed = sorted({m.decode() for m in re.findall(rb"segment_[0-9a-f-]+_\d+\.ias", iarc.read_bytes())})
    missing = [int(n.rsplit("_", 1)[1][:-4]) for n in listed
               if not (mrs_dir / n).exists() or (mrs_dir / n).stat().st_size == 0]
    times = sorted({f[0] for m in motion.values() for fr in m.values() for f in fr})
    spans = []
    for n in missing:
        lo, hi = clock.video(10.0 * (n - 1)), clock.video(10.0 * n)
        k = bisect.bisect_right(times, lo + GAP_SECONDS)
        before = times[k - 1:k] or [lo]
        k = bisect.bisect_left(times, hi - GAP_SECONDS)
        after = times[k:k + 1] or [hi]
        span = [round(before[0], 3), round(after[0], 3)]
        if spans and span[0] <= spans[-1][1]:
            spans[-1][1] = max(spans[-1][1], span[1])
        else:
            spans.append(span)
    return spans


def fix_offset_muscles(motion: dict, packing: str = "auto") -> None:
    """103期2月度's ReceiveMotion packs each muscle as (value + 1) * 10000, not value * 1000 (ALST's
    MotionDataPacking, every other MRS recording, even 3月度). No client build we have holds the MRS-era
    communicators (5.x and 4.12.0 checked), so this was read from the data: the raw median is about 10000
    for a resting pose instead of about 0, and value = raw / 10000 - 1 gives muscle ranges like every
    other live. packing: "auto" (decide per member from a stride over the whole recording), "standard"
    or "offset"."""
    import numpy as np
    if packing == "standard":
        return
    per_cid: dict[int, list] = {}
    for idx in sorted(motion):
        for cid, frames in motion[idx].items():
            if frames and isinstance(frames[0][3], bytes):
                per_cid.setdefault(cid, []).append((idx, frames))
    for cid, parts in per_cid.items():
        if packing == "auto":
            sample = [f[3] for _, frames in parts for f in frames[::25]]
            if not sample or np.median(np.frombuffer(b"".join(sample), "<i2")) <= 5000:
                continue
        print(f"{A.CHARACTERS.get(cid, cid)}: muscles packed as (value + 1) * 10000; re-packing")
        for idx, frames in parts:
            raw = np.frombuffer(b"".join(f[3] for f in frames), "<i2").reshape(len(frames), 95).astype(np.float64)
            fixed = np.clip(np.round(raw / 10 - 1000), -32767, 32767).astype("<i2")
            motion[idx][cid] = [f[:3] + (fixed[k].tobytes(),) + f[4:] for k, f in enumerate(frames)]


def stage_id(value) -> str | None:
    """3d_stage_NN (zero-padded like the scene bundles) from 'NN', 'N', '3d_stage_N' or an int."""
    m = re.fullmatch(r"(?:3d_stage_)?(\d+)", str(value or ""))
    return f"3d_stage_{int(m.group(1)):02d}" if m else None


TALK_TIMELINES = {31016, 31036, 31049}  # 3d_timeline_00<family><NNN>: openings, MCs, interludes
NOT_SONGS = re.compile(r"^(MC\d*|幕間|OPENING|ENDING|本編開始|結果発表|Fes×LIVE AFTER.*|.*振り返り.*)$")


def label_setlist(index: dict, details: dict) -> None:
    """Label the timelines from the archive's chapters (video seconds; a song's timeline starts a few
    seconds after its chapter) and set the venue: live_location_id is the stage number. There are no
    timeline bundles for these lives, so live_setlist.py can't name them."""
    chapters = sorted(details.get("chapters", []), key=lambda c: c["play_time_second"])
    for t in index["timelines"]:
        before = [c for c in chapters if c["play_time_second"] <= t["start"] + 15]
        label = before[-1]["name"] if before else "opening"
        family = int(t["timeline"][-10:]) // 1000 % 100000
        t["label"] = label
        t["kind"] = "talk" if family in TALK_TIMELINES or NOT_SONGS.match(label) or not before else "song"
    # A song can start several stage timelines in a row (the 決勝大会 lives: one per unit or camera
    # set); keep the first, so the setlist lists it once and the song runs until the next part.
    index["timelines"] = [t for i, t in enumerate(index["timelines"])
                          if i == 0 or (t["label"], t["kind"]) != (index["timelines"][i - 1]["label"],
                                                                   index["timelines"][i - 1]["kind"])]
    if details.get("live_location_id"):
        index["stage"] = stage_id(details["live_location_id"])


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mrs_dir", type=Path)
    ap.add_argument("out_dir", type=Path)
    ap.add_argument("--sync", required=True,
                    help="timeline_s:video_minus_timeline_s pairs, comma-separated (mrs_audio_sync.py)")
    ap.add_argument("--chunk-seconds", type=float, default=60.0)
    ap.add_argument("--title", default="")
    ap.add_argument("--live-start", default="", help="archive list live_start_time (the video's start)")
    ap.add_argument("--video", default="", help="video playlist path, recorded in index.json")
    ap.add_argument("--details", type=Path,
                    help="the archive's get_fes_archive_data JSON: setlist labels from its chapters, stage")
    ap.add_argument("--stage", help="venue (3d_stage_NN) when the archive details have no live_location_id "
                    "(the 2023 to 2024-04 lives; matched by eye against the archive video, see CLAUDE.md)")
    ap.add_argument("--muscle-packing", choices=("auto", "standard", "offset"), default="auto",
                    help="ReceiveMotion muscle packing: value*1000 (standard) or (value+1)*10000 (offset, "
                    "103期2月度); auto decides per member")
    ap.add_argument("--avatars", type=Path,
                    help="costume dir (<id>/<id>_avatar.json + .glb) for 2023 SyncMotionData recordings")
    a = ap.parse_args()

    segments = sorted(a.mrs_dir.glob("segment_*.ias"))
    if not segments:
        sys.exit(f"no segment_*.ias in {a.mrs_dir}")
    sync = [tuple(float(x) for x in p.split(":")) for p in a.sync.split(",")]

    # Pass 1: the sender clock against the timeline clock, from a sample of segments.
    diffs = []
    for seg in segments[:: max(1, len(segments) // 20)]:
        for t, pt, body in records(seg.read_bytes())[1]:
            if pt == RPC and (body[13:26] == b"ReceiveMotion" or body[13:27] == b"SyncMotionData"):
                sent = rpc(body)[3]
                if sent is not None:
                    diffs.append(sent - t)
    if len(diffs) < 2:
        sys.exit("no motion packets with a send time in the sampled segments: is this an MRS recording?")
    send_offset = statistics.median(diffs)
    spread = statistics.quantiles(diffs, n=20)
    print(f"{len(segments)} segments; send - timeline = {send_offset:.0f} ms "
          f"(5-95%: {spread[0] - send_offset:+.0f} / {spread[-1] - send_offset:+.0f} ms)")
    clock = Clock(send_offset, sync)

    objects: dict[int, tuple[str, int | None]] = {}  # object id -> (prefab, character id)
    costumes: dict[int, dict[str, float]] = {}
    roots: dict[tuple[int, str], set] = {}
    motion: dict[int, dict[int, list]] = {}  # chunk -> character -> frames
    seen: set[tuple[int, int]] = set()
    faces = {"lip": {}, "expr": {}}
    visibility: dict[int, set] = {}
    items: dict = {"open": {}, "all": []}
    timelines = []
    pre_video: dict[int, tuple[float, bool]] = {}  # last visibility change before the video starts
    pre_expr: dict[int, tuple[float, tuple]] = {}  # last expression before the video starts
    last_t = 0.0
    converters: dict = {}  # costume -> mrs_smd.Converter
    odd_sizes: set = set()  # (costume, size) of SyncMotionData layouts already warned about

    def convert_smd(batch: dict) -> None:
        """2023 SyncMotionData frames of one segment {(cid, costume, size): [(t, blob)]} -> motion frames."""
        nonlocal last_t
        import mrs_smd  # numpy; only these recordings need it
        assert tuple(mrs_smd.SMD_SIZES) == SMD_SIZES
        for (cid, costume, _size), rows in batch.items():
            if costume not in converters:
                if a.avatars is None:
                    sys.exit("this recording has SyncMotionData (2023 format): pass --avatars <costume dir>")
                converters[costume] = mrs_smd.Converter(a.avatars, costume)
            pos, rot, mus, sub_p, sub_r = converters[costume].convert([b for _, b in rows])
            for k, (t, _) in enumerate(rows):
                fr = (t, tuple(pos[k]), tuple(rot[k]), mus[k].tobytes(), (sub_p[k], sub_r[k]))
                motion.setdefault(max(0, int(t // a.chunk_seconds)), {}).setdefault(cid, []).append(fr)
                last_t = max(last_t, t)

    def spawn(uid: int, name: str, params: bytes, t: float, live: bool) -> None:
        vals, root = spawn_params(params)
        cid = vals[0] if vals and vals[0] in A.CHARACTERS else None
        if not live and uid in objects:
            return  # already known from the timeline
        objects[uid] = (name, cid)
        if name.startswith("3d_costume_") and cid:
            costumes.setdefault(cid, {}).setdefault(name, t)
            if root:
                roots.setdefault((cid, name), set()).add((tuple(root[0]), tuple(root[1])))
        elif name == "CharacterItemManipulator" and cid and len(vals) >= 2 and uid not in items["open"]:
            entry = {"cid": cid, "item": vals[1], "from": round(max(0.0, t), 3), "until": None,
                     "visible": [[round(max(0.0, t), 3), int(bool(vals[2]) if len(vals) > 2 else 1)]]}
            items["open"][uid] = entry
            items["all"].append(entry)

    for i, seg in enumerate(segments):
        smd: dict = {}
        data = seg.read_bytes()
        start, recs = records(data)
        seg_t = clock.at(recs[0][0], None) if recs else 0.0
        for m in INIT_SPAWN.finditer(data, 0, start):
            if struct.unpack("<I", m.group(2))[0] == len(m.group(3)):
                plen = struct.unpack("<I", m.group(4))[0]
                spawn(struct.unpack("<I", m.group(1))[0] & 0xFFFF, m.group(3).decode(),
                      data[m.end():m.end() + plen], seg_t, live=False)
        for t_ms, pt, body in recs:
            if pt == SPAWN and len(body) >= 8:
                uid, nl = struct.unpack_from("<II", body, 0)
                name = body[8:8 + nl].decode("ascii", "replace")
                plen = struct.unpack_from("<I", body, 8 + nl)[0]
                spawn(uid & 0xFFFF, name, body[12 + nl:12 + nl + plen], clock.at(t_ms, None), live=True)
            elif pt == DESTROY and len(body) >= 4:
                uid = struct.unpack_from("<I", body, 0)[0] & 0xFFFF
                objects.pop(uid, None)
                if uid in items["open"]:
                    items["open"].pop(uid)["until"] = round(clock.at(t_ms, None), 3)
            elif pt == COMMAND and b"CommandPacket" in body:
                tail = body[body.find(b"CommandPacket") + 13:]
                if tail.startswith(LIP_COMMAND):
                    # 2023 lip-sync: object[6] {u32 LipCommunicator object id << 16, byte A, I, U, E, O}
                    o = len(LIP_COMMAND)
                    uid = struct.unpack_from("<I", tail, o)[0] >> 16
                    mouth = [tail[o + 5 + 2 * k] for k in range(5)]
                    prefab, cid = objects.get(uid, ("", None))
                    t = clock.at(t_ms, None)
                    if cid and prefab == "LipCommunicator" and t >= -1.0:
                        faces["lip"].setdefault(cid, {})[t] = [x / 100 for x in mouth] + [0.0]
                    continue
                if tail.startswith(EXPR_COMMAND) and len(tail) >= 35 and tail[20:21] == tail[25:26] == b"\x85" \
                        and tail[30:31] == b"\x8b":
                    # 2023 expression: object[4] {u32 ExpressionCommunicator object id << 16, i32 NextId,
                    # i32 LastId, f32 Weight 0-100}; no IsSwitchControl (the viewer doesn't use it)
                    uid = struct.unpack_from("<I", tail, 16)[0] >> 16
                    nxt, last, w = struct.unpack_from("<i", tail, 21)[0], struct.unpack_from("<i", tail, 26)[0], \
                        struct.unpack_from("<f", tail, 31)[0]
                    prefab, cid = objects.get(uid, ("", None))
                    if cid and prefab == "ExpressionCommunicator":
                        t = clock.at(t_ms, None)
                        e = (nxt, last, w / 100, False)
                        if t >= -1.0:
                            faces["expr"].setdefault(cid, {})[t] = e
                        elif t >= pre_expr.get(cid, (-1e9, None))[0]:
                            pre_expr[cid] = (t, e)
                    continue
                j = tail.find(b"\xc0\x02\x00\x00\x00\x86")
                if j >= 0 and len(body) == 102:
                    tl_id = struct.unpack_from("<q", tail, j + 6)[0]
                    timelines.append({"start": round(clock.at(t_ms, None), 3), "timeline": f"3d_timeline_{tl_id:010d}"})
            elif pt == RPC and len(body) >= 13:
                uid, name, vals, sent = rpc(body)
                prefab, cid = objects.get(uid, ("", None))
                if not cid or not vals:
                    continue
                t = clock.at(t_ms, sent)
                v = vals[0]
                if t < -1.0:  # recorded before the archive video starts: keep the state at its start
                    if name == "UpdateAvatarVisibility" and prefab == "VisibleCommunicator":
                        if t >= pre_video.get(cid, (-1e9, None))[0]:
                            pre_video[cid] = (t, bool(v))
                    elif name == "ReceiveExpression" and len(v) == 4:
                        if t >= pre_expr.get(cid, (-1e9, None))[0]:
                            pre_expr[cid] = (t, (v[0], v[1], v[2] / 100, bool(v[3])))
                    elif name == "ReceiveItemVisible" and uid in items["open"]:
                        vis = items["open"][uid]["visible"]
                        if vis[-1][0] <= 0:
                            vis[-1][1] = int(bool(v))
                    continue
                key = (cid, sent if sent is not None else -t_ms)  # segments overlap; bursts share t_ms
                if name == "ReceiveMotion" and prefab == "MotionCommunicator" and len(v) == MOTION_BYTES:
                    if key in seen:
                        continue
                    seen.add(key)
                    p = A.decode_motion_packet(v + struct.pack("<d", t))
                    fr = (t, p["body_position"], p["body_rotation"], v[16:206], v[206:542])
                    motion.setdefault(max(0, int(t // a.chunk_seconds)), {}).setdefault(cid, []).append(fr)
                    last_t = max(last_t, t)
                elif name == "SyncMotionData" and prefab.startswith("3d_costume_"):
                    if len(v) not in SMD_SIZES:
                        if (prefab, len(v)) not in odd_sizes:  # an unknown layout: say so, don't drop silently
                            odd_sizes.add((prefab, len(v)))
                            print(f"  warning: {prefab} sends SyncMotionData of {len(v)} bytes (known: {SMD_SIZES}); skipped")
                        continue
                    if key in seen:
                        continue
                    seen.add(key)
                    smd.setdefault((cid, prefab, len(v)), []).append((t, v))  # one layout per batch
                elif name == "ReceiveLipSync" and len(v) == 6:
                    faces["lip"].setdefault(cid, {})[t] = [x / 100 for x in v]
                elif name == "ReceiveExpression" and len(v) == 4:
                    faces["expr"].setdefault(cid, {})[t] = (v[0], v[1], v[2] / 100, bool(v[3]))
                elif name == "UpdateAvatarVisibility" and prefab == "VisibleCommunicator":
                    visibility.setdefault(cid, set()).add((t, bool(v)))
                elif name == "ReceiveItemVisible" and uid in items["open"]:
                    vis = items["open"][uid]["visible"]
                    if vis[-1][1] != int(bool(v)):
                        vis.append([round(t, 3), int(bool(v))])
        if smd:
            convert_smd(smd)
        if i % 50 == 0:
            print(f"  segment {i}/{len(segments)} (video t = {last_t:.0f}s)", flush=True)

    fix_offset_muscles(motion, a.muscle_packing)
    for cid, (_, vis) in pre_video.items():
        visibility.setdefault(cid, set()).add((0.0, vis))
    for cid, (_, e) in pre_expr.items():
        events = faces["expr"].setdefault(cid, {})
        if not any(t <= 0 for t in events):  # one kept from the last second before the video is newer
            events[0.0] = e
    # setlist: each (timeline, start) once, in time order (retransmitted commands repeat)
    timelines = [dict(start=s, timeline=tl) for s, tl in sorted({(t["start"], t["timeline"]) for t in timelines})]
    (a.out_dir / "motion").mkdir(parents=True, exist_ok=True)
    (a.out_dir / "sub").mkdir(parents=True, exist_ok=True)
    chunks, total, frames = [], 0, {}
    for idx, members in sorted(motion.items()):
        members = drop_reset_frames(members)
        if not members:
            continue
        s, e = idx * a.chunk_seconds, (idx + 1) * a.chunk_seconds
        name = f"chunk_{idx:04d}.bin"
        total += write_chunk(a.out_dir / "motion" / name, s, e, members, 0.0)
        if any(isinstance(f[0][4], tuple) for f in members.values()):  # decoded (SyncMotionData)
            import mrs_smd
            import numpy as np
            total += mrs_smd.write_sub_chunk_decoded(a.out_dir / "sub" / name, {
                c: (np.array([x[0] for x in f]), np.array([x[4][0] for x in f]), np.array([x[4][1] for x in f]))
                for c, f in members.items()})
        else:
            total += write_sub_chunk(a.out_dir / "sub" / name, members, 0.0)
        chunks.append({"file": f"motion/{name}", "start": s, "end": e,
                       "frames": {str(c): len(f) for c, f in members.items()}})
        for c, f in members.items():
            frames[c] = frames.get(c, 0) + len(f)
    write_faces(a.out_dir, faces, 0.0, a.chunk_seconds)
    write_items(items, a.out_dir)

    def changes(events: set) -> list[dict]:
        out, prev = [], None
        for t, vis in sorted(events):
            if vis != prev:
                out.append({"t": round(t, 3), "visible": vis})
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

    gaps = missing_spans(a.mrs_dir, clock, motion)
    if gaps:
        last_t = max(last_t, gaps[-1][1])
        print(f"{len(gaps)} gaps (segments missing from the mirror): "
              + ", ".join(f"{g[0]:.0f}-{g[1]:.0f}s" for g in gaps))

    times = sorted(f[0] for m in motion.values() for f in next(iter(m.values())))
    fps = round(1 / statistics.median(b - a_ for a_, b in zip(times, times[1:]))) if len(times) > 1 else 15
    index = {
        "format": "mrs-motion-chunks/1",
        "title": a.title,
        "video": a.video,
        "liveStart": a.live_start,
        "clock": {"sendMinusTimelineMs": send_offset, "sync": [list(p) for p in sync]},
        "duration": last_t,
        "chunkSeconds": a.chunk_seconds,
        "fps": fps,
        "members": [{"characterId": cid, "name": A.CHARACTERS.get(cid, str(cid)),
                     "costumes": [costume_entry(cid, c, t)
                                  for c, t in sorted(costumes.get(cid, {}).items(), key=lambda kv: kv[1])],
                     "visibility": changes(visibility.get(cid, set())),
                     "frames": frames[cid]} for cid in sorted(frames)],
        "timelines": timelines,
        "chunks": chunks,
        "gaps": gaps,
    }
    if converters:
        # SyncMotionData rotations already place the twist (the forearm keeps its roll, the hands show none):
        # the viewer skips Unity's twist distribution for them (humanoid.ts) and keeps the recorded helper bones
        index["twistDistribution"] = False
    if a.details:
        label_setlist(index, json.loads(a.details.read_text()))
    if a.stage:
        if index.get("stage") and index["stage"] != stage_id(a.stage):
            print(f"warning: --stage {a.stage} overrides the archive's {index['stage']}")
        index["stage"] = stage_id(a.stage) or sys.exit(f"--stage {a.stage!r}: expected 3d_stage_NN or NN")
    # keep what later steps added (stage, setlist labels), like alst_export.py
    prev_path = a.out_dir / "index.json"
    if prev_path.exists():
        prev = json.loads(prev_path.read_text())
        for k, v in prev.items():
            if k not in index:
                index[k] = stage_id(v) or v if k == "stage" else v  # older indexes wrote 3d_stage_2
        notes = {(t["timeline"], round(t["start"], 1)): t for t in prev.get("timelines", [])}
        for t in index["timelines"]:
            old_t = notes.get((t["timeline"], round(t["start"], 1)), {})
            keep = ("start", "timeline") + (("label", "kind") if a.details else ())
            t.update({k: v for k, v in old_t.items() if k not in keep})
    prev_path.write_text(json.dumps(index, indent=1, ensure_ascii=False))
    print(f"wrote {len(chunks)} chunks ({total / 1e6:.1f} MB), {len(frames)} members "
          f"({ {A.CHARACTERS[c]: n for c, n in frames.items()} }), {fps} fps, duration {last_t:.0f}s -> {a.out_dir}")


if __name__ == "__main__":
    main()
