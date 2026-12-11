#!/usr/bin/env python3
"""Export a SIFAS (Love Live! School Idol Festival ALL STARS) MV's dance as a Fes×LIVE viewer live folder,
so Hasu costumes perform it (experimental, local only: SIFAS data never goes to the bucket).

Sources (archive.org, untrusted data):
  ll-sifas-cdn-data/sifas-jp-decrypted-masterdata-*.tar.gz   masterdata.db, asset_a_ja.db (asset catalog),
                                                             dictionary_ja_k.db (song names); extract it into
                                                             <cache>/masterdata/
  love-live-all-stars/<pack_name>                            the CDN's packs, one file each (a metapack
                                                             holds several: m_asset_package_mapping)

The catalog chain for a song (music id, e.g. 1060 = WATER BLUE NEW WORLD):
  m_live (music_id -> live_id, live_member_mapping_id, bgm_path)
  m_live_mv (live_id, position 1 = the first stage) -> m_live_3d_asset.timeline = the MV's main timeline asset
  asset_a_ja.db live_timeline_dependency: the main timeline -> its member clips (one live_timeline asset per
      member, internal name chXXXX_soYYYY) and a shader asset; live_timeline gives each (pack_name, head,
      size, key1, key2)
  m_live_member_mapping (mapping_id): position 1..n -> member_master_id (101-109 Aqours, ...), is_center
  m_asset_sound (bgm_path, e.g. music_1060) -> acb / awb pack names, found inside a metapack

Encryption: every live_timeline slice pack[head:head + size] is XORed with an LCG keystream: state (key1,
key2, 12345), byte i ^= (s1 >> 24) ^ (s2 >> 24) ^ (s3 >> 24), then each s = s * 0x343FD + 0x269EC3 mod 2^32
(arina999999997/gohwdecrypt). The result is a plain UnityFS bundle (Unity 2018.4). Sound packs are not
encrypted: the ACB and AWB are plain CRI banks (HCA, no key needed).

Member clips are NOT humanoid muscle clips: each bundle holds the SIFAS skeleton (60 Transforms, Mixamo-style
names: Hips, Spine/Spine1/Spine2, LeftUpLeg, LeftForeArm, LeftHandIndex1, ...), a generic Avatar (no human
definition, so humanScale 1 and no muscle space) and one AnimationClip of Transform curves (genericBindings
typeID 4; attribute 1 position, 2 rotation, 3 scale, 4 euler; path = CRC32 of the transform path = the Avatar
skeleton's m_ID), 60 fps, the whole song (112.4 s for so1060). Root motion is Reference/Move (position: the
member's place in the formation, in metres) -> Hips_Position (position) -> Hips. Every character faces +z
(left on -x), like the Hasu avatars.

So the clip is retargeted by world rotation (Retarget): the SIFAS rest pose has the arms down, a Hasu Avatar's
is a T-pose, so each SIFAS bone's rest is first turned, parents first, until its segment points where the Hasu
bone's does; a frame's world rotation relative to that is put on the Hasu bone's rest. The wrist's roll moves
back to the forearm (the hand has no twist muscle; the viewer passes it on again with the Avatar's twist
setting). The Hasu local rotations are inverted to body position / rotation + 95 muscles with
mrs_smd.HumanPoseSolver (as for the 2023 MRS packets), on the costume each member wears, and the viewer
re-solves them on that Avatar (src/live/humanoid.ts). Hip height scales by the ratio of the two rest hip
heights; x/z stay in metres.

Checks (so1060): 0.3-1.2% of body-muscle values hit their limit; re-baked on the costumes the lowest foot or toe
joint has a median height of 0-2 cm (the SIFAS source: 2.6-3.1 cm), and the dips to -5..-15 cm are in the
source too (deep knee bends at 61.8 s).

The main timeline's camera shots become camera.json (export_camera; the viewer's On air view) and its per-member
lip-sync tracks the lip/ chunks (lip_tracks). Its eye, gaze and cheek tracks (MonoBehaviour clips) aren't read yet.

Writes <out>/index.json, motion/chunk_NNNN.bin (LLM1, alst_export.write_chunk), camera.json, lip/ chunks, empty sub/ chunks
and audio.m4a.

Usage:
  uv run python -I scripts/sifas_export.py 1060 public/assets/live/sifas-so1060 \
      [--cache .inspect-tmp/sifas] [--members 1031,1032,...] [--costumes 3d_costume_...,...]
"""
from __future__ import annotations

import argparse
import datetime
import json
import sqlite3
import struct
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

import numpy as np
import UnityPy

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import unity_assets as UA  # noqa: E402
from alst_export import drop_reset_frames, write_chunk  # noqa: E402
from mrs_smd import HumanPoseSolver  # noqa: E402

ROOT = HERE.parent
PACKS_URL = "https://archive.org/download/love-live-all-stars/"
# vgmstream's wasm CLI (export_bgm.py's); a worktree finds it in the main checkout above it
VGMSTREAM = next((p / ".inspect-tmp" / "tools" / "vgmstream-wasm" / "vgmstream-cli.js" for p in [ROOT, *ROOT.parents]
                  if (p / ".inspect-tmp" / "tools" / "vgmstream-wasm" / "vgmstream-cli.js").exists()),
                 ROOT / ".inspect-tmp" / "tools" / "vgmstream-wasm" / "vgmstream-cli.js")
VGM_DRIVER = HERE / "vgmstream_wasm.cjs"
CHUNK_SECONDS = 60.0

# the nine 102nd-104th term members, filled into the SIFAS positions in order (centre first)
HASU_MEMBERS = [1031, 1032, 1033, 1021, 1022, 1023, 1041, 1042, 1043, 1051, 1052]
HASU_NAMES = {1031: "Kaho", 1032: "Sayaka", 1033: "Rurino", 1021: "Kozue", 1022: "Tsuzuri", 1023: "Megumi",
              1041: "Ginko", 1042: "Kosuzu", 1043: "Hime", 1051: "Izumi", 1052: "Ceras"}
# Generic binding attributes (typeID 4, Transform) and their curve counts
POS, ROT, SCALE, EULER = 1, 2, 3, 4
CURVES = {POS: 3, ROT: 4, SCALE: 3, EULER: 3}

# LCG keystream, applied in blocks: state after k steps = A[k] * s + C[k] (mod 2^32)
_MUL, _INC, _M32, _BLOCK = 0x343FD, 0x269EC3, 0xFFFFFFFF, 4096


def _lcg_tables():
    a_k, c_k = np.empty(_BLOCK, np.uint64), np.empty(_BLOCK, np.uint64)
    a, c = 1, 0
    for k in range(_BLOCK):
        a_k[k], c_k[k] = a, c
        a, c = (a * _MUL) & _M32, (c * _MUL + _INC) & _M32
    return a_k, c_k, np.uint64(a), np.uint64(c)


_A, _C, _AB, _CB = _lcg_tables()


def decrypt(buf: bytes, key1: int, key2: int) -> bytes:
    """XOR with the (key1, key2, 12345) LCG keystream (uint64 products wrap mod 2^64, a multiple of 2^32)."""
    data = np.frombuffer(buf, np.uint8)
    out = np.empty_like(data)
    s = np.array([key1 & _M32, key2 & _M32, 12345], np.uint64)
    for o in range(0, len(data), _BLOCK):
        n = min(_BLOCK, len(data) - o)
        st = (_A[:n, None] * s[None, :] + _C[:n, None]) & _M32
        out[o:o + n] = data[o:o + n] ^ ((st[:, 0] >> 24) ^ (st[:, 1] >> 24) ^ (st[:, 2] >> 24)).astype(np.uint8)
        s = (_AB * s + _CB) & _M32
    return out.tobytes()


class Catalog:
    def __init__(self, cache: Path):
        self.cache = cache
        md = cache / "masterdata"
        self.master = sqlite3.connect(md / "masterdata.db")
        self.assets = sqlite3.connect(md / "asset_a_ja.db")
        self.dictionary = sqlite3.connect(md / "dictionary_ja_k.db")

    def text(self, key: str) -> str:
        row = self.dictionary.execute("select message from m_dictionary where id = ?", (key.removeprefix("k."),)).fetchone()
        return row[0] if row else key

    def song(self, music_id: int) -> dict:
        live_id, mapping, bgm, name = self.master.execute(
            "select live_id, live_member_mapping_id, bgm_path, name from m_live where music_id = ? and is_2d_live = 0"
            " order by live_id limit 1", (music_id,)).fetchone()
        timeline = self.master.execute(
            "select a.timeline from m_live_mv v join m_live_3d_asset a on a.id = v.live_3d_asset_master_id"
            " where v.live_id = ? order by v.position limit 1", (live_id,)).fetchone()[0]
        clips = [r[0] for r in self.assets.execute(
            "select d.dependency from live_timeline_dependency d join live_timeline t on t.asset_path = d.dependency"
            " where d.asset_path = ?", (timeline,))]
        members = self.master.execute(
            "select position, member_master_id, is_center from m_live_member_mapping where mapping_id = ?"
            " order by position", (mapping,)).fetchall()
        return {"live_id": live_id, "name": self.text(name), "bgm": bgm, "timeline": timeline, "clips": clips,
                "members": [{"position": p, "member": m, "center": bool(c)} for p, m, c in members]}

    def pack(self, name: str) -> bytes:
        """A pack's bytes: its own file in the archive item, or its slice of a metapack."""
        row = self.assets.execute("select metapack_name, metapack_offset, file_size from m_asset_package_mapping"
                                  " where pack_name = ? limit 1", (name,)).fetchone()
        if row and row[0]:
            meta, offset, size = row
            return self._download(meta)[offset:offset + size]
        return self._download(name)

    def _download(self, name: str) -> bytes:
        path = self.cache / "packs" / name
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            with urllib.request.urlopen(PACKS_URL + name, timeout=300) as r:
                data = r.read()
            if data[:6] == b"<html>":
                raise SystemExit(f"pack {name}: not in the archive item")
            path.write_bytes(data)
        return path.read_bytes()

    def timeline_bundle(self, asset_path: str) -> bytes:
        pack, head, size, k1, k2 = self.assets.execute(
            "select pack_name, head, size, key1, key2 from live_timeline where asset_path = ?", (asset_path,)).fetchone()
        data = decrypt(self.pack(pack)[head:head + size], k1, k2)
        if not data.startswith(b"UnityFS"):
            raise SystemExit(f"timeline {asset_path!r}: doesn't decrypt to a UnityFS bundle")
        return data

    def sound(self, sheet: str) -> tuple[bytes, bytes]:
        acb, awb = self.assets.execute("select acb_pack_name, awb_pack_name from m_asset_sound where sheet_name = ?",
                                       (sheet,)).fetchone()
        return self.pack(acb), self.pack(awb)


def euler_to_quat(e: np.ndarray) -> np.ndarray:
    """Unity's Quaternion.Euler (degrees; z, then x, then y) for [F, 3]."""
    h = np.radians(e) / 2
    qx = np.stack([np.sin(h[:, 0]), 0 * h[:, 0], 0 * h[:, 0], np.cos(h[:, 0])], 1)
    qy = np.stack([0 * h[:, 1], np.sin(h[:, 1]), 0 * h[:, 1], np.cos(h[:, 1])], 1)
    qz = np.stack([0 * h[:, 2], 0 * h[:, 2], np.sin(h[:, 2]), np.cos(h[:, 2])], 1)
    return UA.qmul(UA.qmul(qy, qx), qz)


class MemberClip:
    """One member's clip bundle: the SIFAS Avatar and its Transform clip, sampled on the clip's frames."""

    def __init__(self, bundle: bytes):
        env = UnityPy.load(bundle)
        objs = {o.type.name: o for o in env.objects if o.type.name in ("Avatar", "AnimationClip")}
        self.av = UA.Avatar(objs["Avatar"].read_typetree())
        clip = objs["AnimationClip"].read_typetree()
        self.name = clip["m_Name"]
        self.times, values, _ = UA.decode_clip(clip)
        ids = objs["Avatar"].read_typetree()["m_Avatar"]["m_AvatarSkeleton"]["data"]["m_ID"]
        node_of = {h & 0xFFFFFFFF: i for i, h in enumerate(ids)}
        self.curves: dict[tuple[int, int], np.ndarray] = {}  # (full-skeleton node, attribute) -> [F, n]
        k = 0
        for b in clip["m_ClipBindingConstant"]["genericBindings"]:
            n = CURVES[b["attribute"]] if b["typeID"] == 4 else 1
            if b["typeID"] == 4 and b["path"] in node_of:
                self.curves[(node_of[b["path"]], b["attribute"])] = values[k:k + n].T
            k += n
        if k != len(values):
            raise SystemExit(f"{self.name}: {k} curves from the bindings, {len(values)} in the clip")

    def local(self, node: int) -> tuple[np.ndarray, np.ndarray]:
        """Local position [F, 3] and rotation [F, 4] of a full-skeleton node (rest where not animated)."""
        F = len(self.times)
        t = self.curves.get((node, POS))
        if t is None:
            t = np.broadcast_to(self.av.node_t[node], (F, 3))
        r = self.curves.get((node, ROT))
        if r is not None:
            r = UA.qnorm(r)
        elif (node, EULER) in self.curves:
            r = euler_to_quat(self.curves[(node, EULER)])
        else:
            r = np.broadcast_to(self.av.node_r[node], (F, 4))
        return t, r

    def globals(self) -> tuple[np.ndarray, np.ndarray]:
        """World (root-frame) positions [F, nodes, 3] and rotations [F, nodes, 4] of the full skeleton."""
        av, F = self.av, len(self.times)
        n = len(av.node_names)
        gt, gr = np.zeros((F, n, 3)), np.zeros((F, n, 4))
        for i in range(n):
            t, r = self.local(i)
            p = av.node_parent[i]
            if p < 0:
                gt[:, i], gr[:, i] = t, r
            else:
                gt[:, i] = gt[:, p] + UA.qrot(gr[:, p], t)
                gr[:, i] = UA.qmul(gr[:, p], r)
        return gt, gr


# SIFAS bone name -> the Hasu human bone it plays (Mixamo-style names; fingers "Thumb1" -> "HandThumb_01")
SIFAS_BONES = {"Hips": "Hips", "Spine": "Spine", "Spine1": "Chest", "Spine2": "UpperChest", "Neck": "Neck",
               "Head": "Head",
               **{f"{side}{s}": f"{side}{h}" for side in ("Left", "Right") for s, h in (
                   ("Shoulder", "Shoulder"), ("Arm", "UpperArm"), ("ForeArm", "LowerArm"), ("Hand", "Hand"),
                   ("UpLeg", "UpperLeg"), ("Leg", "LowerLeg"), ("Foot", "Foot"), ("ToeBase", "Toes"))}}
SIFAS_FINGERS = {f"{side}Hand{f}{k}": f"{side[0]}Hand{h}_0{k}" for side in ("Left", "Right")
                 for f, h in (("Thumb", "Thumb"), ("Index", "Index"), ("Middle", "Middle"), ("Ring", "Ring"),
                              ("Pinky", "Pinky")) for k in (1, 2, 3)}
# Hasu bone -> the bone its segment points at, for lining the SIFAS rest pose up with the Hasu one
SEGMENT = {"Hips": "Spine", "Spine": "Chest", "Chest": "UpperChest", "UpperChest": "Neck", "Neck": "Head",
           **{f"{side}{a}": f"{side}{b}" for side in ("Left", "Right") for a, b in (
               ("Shoulder", "UpperArm"), ("UpperArm", "LowerArm"), ("LowerArm", "Hand"), ("UpperLeg", "LowerLeg"),
               ("LowerLeg", "Foot"), ("Foot", "Toes"))},
           **{f"{side}Hand": f"{side[0]}HandMiddle_01" for side in ("Left", "Right")},
           **{f"{s}Hand{f}_0{k}": f"{s}Hand{f}_0{k + 1}" for s in "LR"
              for f in ("Thumb", "Index", "Middle", "Ring", "Pinky") for k in (1, 2)}}


def arc(u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """The shortest rotation taking direction u onto v."""
    u, v = u / np.linalg.norm(u), v / np.linalg.norm(v)
    return UA.qnorm(np.concatenate([np.cross(u, v), [1.0 + float(np.dot(u, v))]]))


class Retarget:
    """SIFAS bone rotations -> a Hasu Avatar's human-skeleton local rotations, by world rotation from rest.

    The SIFAS skeleton has no humanoid Avatar (the clip bundles' Avatar is generic), so there is no muscle
    space to read. Its rest pose has the arms down; a Hasu Avatar's is a T-pose. Each SIFAS bone's rest is
    turned, parents first, so its segment points where the Hasu bone's does (a SIFAS "T-pose"); a frame's
    world rotation relative to that is applied to the Hasu bone's rest. Hips height scales by the ratio of
    rest hip heights; x/z stay in metres (the formation)."""

    def __init__(self, sifas: UA.Avatar, hasu: dict):
        self.hasu = hasu
        names = [nd["name"].split("_", 1)[1] for nd in hasu["nodes"]]
        bone_of = {v: k for k, v in hasu["bones"].items()}  # human node -> HumanBodyBones name
        self.hkey = [bone_of.get(i, names[i]) for i in range(len(names))]  # "LeftUpperArm", "LHandIndex_01"
        node = {k: i for i, k in enumerate(self.hkey)}
        self.parent = [nd["parent"] for nd in hasu["nodes"]]
        rest_t = np.array([nd["t"] for nd in hasu["nodes"]])
        rest_r = np.array([nd["r"] for nd in hasu["nodes"]])
        self.rest_r = rest_r
        n = len(names)
        ht, hr = np.zeros((n, 3)), np.zeros((n, 4))
        for i in range(n):
            p = self.parent[i]
            ht[i], hr[i] = (rest_t[i], rest_r[i]) if p < 0 else (ht[p] + UA.qrot(hr[p], rest_t[i]), UA.qmul(hr[p], rest_r[i]))
        # SIFAS rest globals
        sn = len(sifas.node_names)
        st, sr = np.zeros((sn, 3)), np.zeros((sn, 4))
        for i in range(sn):
            p = sifas.node_parent[i]
            st[i], sr[i] = ((sifas.node_t[i], sifas.node_r[i]) if p < 0 else
                            (st[p] + UA.qrot(sr[p], sifas.node_t[i]), UA.qmul(sr[p], sifas.node_r[i])))
        snode = {nm: i for i, nm in enumerate(sifas.node_names)}
        to_hasu = {**SIFAS_BONES, **SIFAS_FINGERS}
        self.map = {node[h]: snode[s] for s, h in to_hasu.items() if s in snode and h in node}  # hasu -> sifas
        sifas_of = {h: snode[s] for s, h in to_hasu.items() if s in snode}
        # SIFAS T-pose: per mapped bone, parents first, the rotation that lines its segment up
        align: dict[int, np.ndarray] = {}
        self.offset: dict[int, np.ndarray] = {}  # hasu node -> constant Q with G_hasu = G_sifas * Q
        for i in range(n):
            p, acc = self.parent[i], np.array([0.0, 0.0, 0.0, 1.0])
            while p >= 0 and p not in align:
                p = self.parent[p]
            if p >= 0:
                acc = align[p]
            if i not in self.map:
                continue
            child = SEGMENT.get(self.hkey[i])
            if child in node and child in sifas_of:
                d_s = UA.qrot(acc, st[sifas_of[child]] - st[self.map[i]])
                acc = UA.qmul(arc(d_s, ht[node[child]] - ht[i]), acc)
            align[i] = acc
            g_t = UA.qmul(acc, sr[self.map[i]])  # SIFAS "T-pose" global
            self.offset[i] = UA.qmul(UA.qconj(g_t), hr[i])
        self.hips = hasu["hips"]
        self.forearms = [(node[f"{s}LowerArm"], node[f"{s}Hand"]) for s in ("Left", "Right")]
        self.hand_axis = {h: rest_t[h] / np.linalg.norm(rest_t[h]) for _, h in self.forearms}
        self.k = float(ht[self.hips][1] / (st[snode["Hips"]][1] - min(st[snode["LeftToeBase"]][1], 0.0)))
        missing = [self.hkey[i] for i in range(n) if i not in self.map and hasu["nodes"][i]["axes"] >= 0]
        if missing:
            print(f"  Hasu bones without a SIFAS bone (kept at rest): {', '.join(missing)}")

    def pose(self, gt: np.ndarray, gr: np.ndarray):
        """SIFAS globals [F, nodes, ...] -> Hasu locals [F, human nodes, 4], hips rotation [F, 4], position [F, 3]."""
        F, n = len(gr), len(self.parent)
        g = np.zeros((F, n, 4))
        local = np.broadcast_to(self.rest_r, (F, n, 4)).copy()
        for i in range(n):
            p = self.parent[i]
            if i in self.map:
                g[:, i] = UA.qnorm(UA.qmul(gr[:, self.map[i]], self.offset[i]))
                if p >= 0:
                    local[:, i] = UA.qnorm(UA.qmul(UA.qconj(g[:, p]), g[:, i]))
            else:
                g[:, i] = self.rest_r[i] if p < 0 else UA.qmul(g[:, p], self.rest_r[i])
        # the hand has no twist muscle: hand the wrist's roll (about the forearm) back to the forearm
        for fa, hand in self.forearms:
            ax = self.hand_axis[hand]
            q = local[:, hand]
            proj = (q[:, :3] @ ax)[:, None] * ax
            twist = UA.qnorm(np.concatenate([proj, q[:, 3:4]], 1))
            local[:, fa] = UA.qnorm(UA.qmul(local[:, fa], twist))
            local[:, hand] = UA.qnorm(UA.qmul(UA.qconj(twist), q))
        hips_t = gt[:, self.map[self.hips]] * np.array([1.0, self.k, 1.0])
        return local, g[:, self.hips], hips_t


def pick_costumes(members: list[int], series: str | None) -> list[str]:
    """One live costume series every member has exported (public/data/live_costumes.json)."""
    cat = json.loads((ROOT / "public" / "data" / "live_costumes.json").read_text())
    have: dict[str, dict[int, str]] = {}
    for c in cat["costumes"]:
        if c.get("exported"):
            have.setdefault(str(c["seriesId"]), {}).setdefault(c["characterId"], c["id"])
    options = [s for s, chars in have.items() if all(m in chars for m in members)]
    if series:
        if series not in options:
            raise SystemExit(f"series {series} doesn't have every member exported")
        options = [series]
    if not options:
        raise SystemExit("no costume series has every member exported: pass --costumes")
    s = max(options, key=lambda s: (int(s) >= 3000, int(s)))  # live costumes (3xxx) first, the newest
    print(f"costume series {s}: {cat['series'].get(s, {}).get('en', '')}")
    return [have[s][m] for m in members]


def export_camera(env, out: Path) -> int:
    """The MV's camera work -> camera.json as one moving "virtual" camera (src/live/broadcastCamera.ts; the
    viewer's On air view). The main timeline holds one AnimationClip per shot, named so<id>_<first>f_<last>f_camera
    (60 fps frames; the shots tile the song). Each animates the camera object itself: localPosition (attribute 1)
    and localEulerAngles (attribute 4, Unity's ZXY order) in the stage's frame, and one MonoBehaviour float that
    is the vertical field of view (16.7 in every so1060 shot)."""
    shots = []
    for o in env.objects:
        if o.type.name != "AnimationClip":
            continue
        tt = o.read_typetree()
        parts = tt["m_Name"].split("_")
        if len(parts) != 4 or parts[3] != "camera":
            continue
        first, last = int(parts[1][:-1]), int(parts[2][:-1])
        times, values, _ = UA.decode_clip(tt)
        pos, euler, fov, k = None, None, None, 0
        for b in tt["m_ClipBindingConstant"]["genericBindings"]:
            n = CURVES[b["attribute"]] if b["typeID"] == 4 else 1
            if b["typeID"] == 4 and b["attribute"] == POS:
                pos = values[k:k + 3].T
            elif b["typeID"] == 4 and b["attribute"] == EULER:
                euler = values[k:k + 3].T
            elif b["typeID"] == 114:
                fov = values[k]
            k += n
        # the rendering camera looks down the animated object's -z (a half-turn about y below it, like the
        # Hasu timelines' Cam_Offset): flipped, 88% of so1060's frames aim within 15 degrees of a member, unflipped 3%
        rot = UA.qmul(euler_to_quat(euler), np.array([0.0, 1.0, 0.0, 0.0]))
        shots.append((first, last, times, pos, rot, fov))
    shots.sort(key=lambda s: s[0])
    virtual, fovs = [], []
    for i, (first, last, times, pos, rot, fov) in enumerate(shots):
        for f in range(last - first + 1):
            j = min(f, len(times) - 1)
            t = (first + f) / 60
            virtual.append([round(t, 4), *np.round(pos[j], 4).tolist(), *np.round(rot[j], 5).tolist()])
            if not fovs or abs(fovs[-1][1] - fov[j]) > 1e-3:
                fovs.append([round(t, 4), round(float(fov[j]), 3)])
        # a cut: hold this shot until just before the next one, so the viewer doesn't blend across it
        if i + 1 < len(shots):
            virtual.append([round(shots[i + 1][0] / 60 - 1e-4, 4), *virtual[-1][1:]])
    cam = {"format": "sifas-camera/1", "switch": [[0.0, 3, 0]], "cameraman": [], "virtual": virtual,
           "virtualFov": fovs}
    (out / "camera.json").write_text(json.dumps(cam, separators=(",", ":")))
    return len(shots)


# MemberLipSyncClip.index -> the viewer's lip channel (src/live/face.ts LipSyncData order A, I, U, E, O, Close).
# The index matches each clip's display name in all 1,982 of so1060's: 1 A, 2 I, 3 U, 4 E, 5 O, 6 N (mouth
# closed), 7 Smile, 8 Laugh, 13 E2 (the most common: an E variant). Smile and Laugh (9 clips) aren't mapped.
LIP_CHANNEL = {1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 13: 3}
LIP_FPS = 60


def lip_tracks(env, duration: float) -> dict[int, tuple[np.ndarray, np.ndarray]]:
    """The MV's lip-sync: SIFAS position -> (times [F], mouth [F, 6] in 0..1). Group track Member<n> (n = the
    position; the bindings put it on /EntryPoint/Live/Members/Member<n>) holds a LipSync track
    (LLAS.Components.Timeline.MemberLipSyncTrack) of TimelineClips whose assets are MemberLipSyncClip
    {paramName "a", index, weight}. A clip's weight fades in over its blend-in (an overlap with the previous
    clip) or else its ease-in, and out likewise, through Timeline's default mix curves (keys 0 -> 1 with flat
    tangents: smoothstep); overlapping clips add. Close is what the vowels leave (1 - their sum), the closed
    mouth the viewer's rest pose is."""
    scripts = {o.path_id: o.read().m_ClassName for o in env.objects if o.type.name == "MonoScript"}
    objs = {o.path_id: o for o in env.objects}
    trees = {pid: o.read_typetree() for pid, o in objs.items() if o.type.name == "MonoBehaviour"}
    cls = lambda tt: scripts.get(tt["m_Script"]["m_PathID"], "")  # noqa: E731
    times = np.arange(0, duration, 1 / LIP_FPS)
    out = {}
    for tt in trees.values():
        if cls(tt) != "GroupTrack" or not tt["m_Name"].startswith("Member") or not tt["m_Name"][6:].isdigit():
            continue
        lip = next((trees[c["m_PathID"]] for c in tt["m_Children"]
                    if cls(trees.get(c["m_PathID"], {"m_Script": {"m_PathID": 0}})) == "MemberLipSyncTrack"), None)
        if lip is None:
            continue
        mouth = np.zeros((len(times), 6))
        for c in lip["m_Clips"]:
            a = trees[c["m_Asset"]["m_PathID"]]
            ch = LIP_CHANNEL.get(a["index"])
            if ch is None:
                continue
            start, end = c["m_Start"], c["m_Start"] + c["m_Duration"]
            fade_in = c["m_BlendInDuration"] if c["m_BlendInDuration"] > 0 else c["m_EaseInDuration"]
            fade_out = c["m_BlendOutDuration"] if c["m_BlendOutDuration"] > 0 else c["m_EaseOutDuration"]
            sel = (times >= start) & (times <= end)
            t = times[sel]
            w = np.ones_like(t)
            if fade_in > 0:
                x = np.clip((t - start) / fade_in, 0, 1)
                w *= x * x * (3 - 2 * x)
            if fade_out > 0:
                x = np.clip((end - t) / fade_out, 0, 1)
                w *= x * x * (3 - 2 * x)
            mouth[sel, ch] += a["weight"] * w
        mouth[:, :5] = np.clip(mouth[:, :5], 0, 1)
        mouth[:, 5] = np.clip(np.maximum(mouth[:, 5], 1 - mouth[:, :5].sum(1)), 0, 1)
        out[int(tt["m_Name"][6:])] = (times, mouth)
    return out


def write_lip_chunk(path: Path, members: dict[int, tuple[np.ndarray, np.ndarray]]) -> None:
    """alst_export.py's lip chunk: "LLL1", u16 version, u16 members; per member u16 character id, u16, u32 n,
    f32 time[n], u8 mouth[n][6] (0..255), padding to 4 bytes."""
    buf = bytearray(b"LLL1") + struct.pack("<HH", 1, len(members))
    for cid in sorted(members):
        t, m = members[cid]
        buf += struct.pack("<HHI", cid, 0, len(t)) + t.astype("<f4").tobytes()
        buf += np.clip(np.round(m * 255), 0, 255).astype(np.uint8).tobytes()
        while len(buf) % 4:
            buf += b"\0"
    path.write_bytes(bytes(buf))


def costume_avatar(costume: str, cache: Path) -> dict:
    """A live costume's <id>_avatar.json: public/assets if it's there, else the bucket (cached)."""
    path = ROOT / "public" / "assets" / "live" / "costume" / costume / f"{costume}_avatar.json"
    if not path.exists():
        path = cache / "avatars" / f"{costume}_avatar.json"
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["gcloud", "storage", "cp", "-q", f"gs://hasu-web-reader-assets/live/costume/{costume}/"
                            f"{costume}_avatar.json", str(path)], check=True, capture_output=True)
    return json.loads(path.read_text())


def export_audio(cat: Catalog, sheet: str, out: Path) -> float:
    acb, awb = cat.sound(sheet)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        (work / f"{sheet}.acb").write_bytes(acb)
        (work / f"{sheet}.awb").write_bytes(awb)
        subprocess.run(["node", str(VGM_DRIVER), str(VGMSTREAM), str(work), str(work / f"{sheet}.acb"),
                        str(work / f"{sheet}.awb"), "--", "-i", "-o", f"{sheet}.wav", f"{sheet}.awb"],
                       check=True, capture_output=True)
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(work / f"{sheet}.wav"), "-c:a", "aac",
                        "-b:a", "192k", "-movflags", "+faststart", str(out / "audio.m4a")], check=True)
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0",
                            str(out / "audio.m4a")], check=True, capture_output=True, text=True)
    return float(probe.stdout.strip())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("music_id", type=int)
    ap.add_argument("out", type=Path)
    ap.add_argument("--cache", type=Path, default=ROOT / ".inspect-tmp" / "sifas")
    ap.add_argument("--members", help="Hasu character ids for the SIFAS positions, in position order")
    ap.add_argument("--costumes", help="costume ids, one per member (default: a series they all have)")
    ap.add_argument("--series", help="costume series id (live_costumes.json) for the default costumes")
    ap.add_argument("--no-audio", action="store_true")
    args = ap.parse_args()
    if args.cache.resolve() == ROOT.resolve() and not (args.cache / "masterdata").exists():
        raise SystemExit(f"extract the masterdata tar into {args.cache / 'masterdata'} first")

    cat = Catalog(args.cache)
    song = cat.song(args.music_id)
    print(f"so{args.music_id} {song['name']}: live {song['live_id']}, timeline {song['timeline']!r}, "
          f"{len(song['clips'])} member clips, {len(song['members'])} positions")

    clips = [MemberClip(cat.timeline_bundle(a)) for a in song["clips"]]
    by_member = {int(c.name[2:6]): c for c in clips}  # chXXXX_soYYYY
    slots = song["members"]
    centre = [s for s in slots if s["center"]] + [s for s in slots if not s["center"]]
    hasu = [int(x) for x in args.members.split(",")] if args.members else HASU_MEMBERS[:len(slots)]
    if len(hasu) < len(slots):
        raise SystemExit(f"{len(slots)} positions, {len(hasu)} members given")
    assign = {s["position"]: hasu[i] for i, s in enumerate(centre)}  # centre gets the first member
    order = [s["position"] for s in slots]
    cids = [assign[p] for p in order]
    costumes = args.costumes.split(",") if args.costumes else pick_costumes(cids, args.series)

    out = args.out
    (out / "motion").mkdir(parents=True, exist_ok=True)
    duration = max(float(c.times[-1]) for c in clips)
    fps = round(1 / float(clips[0].times[1] - clips[0].times[0]))
    frames: dict[int, list] = {}
    members = []
    for pos, cid, costume in zip(order, cids, costumes):
        slot = next(s for s in slots if s["position"] == pos)
        clip = by_member[slot["member"]]
        av = costume_avatar(costume, args.cache)  # the muscles are solved on the Avatar that will play them
        rt = Retarget(clip.av, av)
        local, hips_q, hips_t = rt.pose(*clip.globals())
        body_t, body_q, muscles = HumanPoseSolver(av).solve(local, hips_q, hips_t)
        k = rt.k
        m16 = np.round(muscles * 1000).astype("<i2")
        frames[cid] = [(float(t), [float(x) for x in p], [float(x) for x in q], m.tobytes())
                       for t, p, q, m in zip(clip.times, body_t, body_q, m16)]
        sat = float(np.mean(np.abs(muscles[:, :55]) >= 0.999))
        print(f"  position {pos} ch{slot['member']:04d} -> {cid} {HASU_NAMES.get(cid, '')} ({costume}): {clip.name}, "
              f"{len(clip.times)} frames, body start {np.round(body_t[0], 2).tolist()}, "
              f"x [{body_t[:, 0].min():.2f}, {body_t[:, 0].max():.2f}] z [{body_t[:, 2].min():.2f}, "
              f"{body_t[:, 2].max():.2f}] y [{body_t[:, 1].min():.2f}, {body_t[:, 1].max():.2f}], "
              f"height scale {k:.3f}, body muscles at the limit {sat:.1%}")
        members.append({"characterId": cid, "name": HASU_NAMES.get(cid, str(cid)),
                        "costumes": [{"from": 0, "costume": costume, "root": [0.0, 0.0, 0.0],
                                      "rootRotation": [0.0, 0.0, 0.0, 1.0]}],
                        "sifasMember": slot["member"], "sifasClip": clip.name})
    kept = drop_reset_frames(frames)
    for m in members:
        m["frames"] = len(kept.get(m["characterId"], []))

    env = UnityPy.load(cat.timeline_bundle(song["timeline"]))
    by_pos = lip_tracks(env, duration)
    lips = {cid: by_pos[pos] for pos, cid in zip(order, cids) if pos in by_pos}
    print(f"  lip-sync: {len(lips)} members, mouth open {np.mean([np.mean(m[:, 5] < 0.99) for _, m in lips.values()]):.0%} of the time")
    (out / "lip").mkdir(exist_ok=True)
    (out / "sub").mkdir(exist_ok=True)
    chunks = []
    t0 = 0.0
    while t0 < duration:
        t1 = min(duration, t0 + CHUNK_SECONDS)
        last = t1 >= duration
        part = drop_reset_frames({cid: [f for f in fs if t0 <= f[0] < t1 or (last and f[0] == t1)]
                                  for cid, fs in frames.items()})
        name = f"chunk_{len(chunks):04d}.bin"
        write_chunk(out / "motion" / name, t0, t1, part, 0.0)
        write_lip_chunk(out / "lip" / name, {cid: (t[k], m[k]) for cid, (t, m) in lips.items()
                                             if (k := (t >= t0) & ((t < t1) | last)).any()})
        # no helper-bone data: an empty chunk, so the viewer reads "nobody" instead of a miss
        (out / "sub" / name).write_bytes(b"LLS1" + struct.pack("<HH", 1, 0))
        chunks.append({"file": f"motion/{name}", "start": round(t0, 3), "end": round(t1, 3),
                       "frames": {str(c): len(f) for c, f in part.items()}})
        t0 = t1

    shots = export_camera(env, out)
    print(f"  camera.json: {shots} shots")
    if not args.no_audio:
        audio = export_audio(cat, song["bgm"], out)
        print(f"  audio.m4a: {audio:.2f} s ({(out / 'audio.m4a').stat().st_size / 1e6:.1f} MB), motion {duration:.2f} s")

    index = {
        "format": "alst-motion-chunks/1",
        "title": f"SIFAS: {song['name']}",
        "video": "",
        "liveStart": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "duration": round(duration, 3),
        "chunkSeconds": CHUNK_SECONDS,
        "fps": fps,
        "members": members,
        "timelines": [{"start": 0.0, "timeline": f"sifas_so{args.music_id}", "kind": "song",
                       "label": song["name"], "titleEn": song["name"], "titleJa": song["name"]}],
        "chunks": chunks,
        "camera": True,
        "sifas": {"musicId": args.music_id, "liveId": song["live_id"], "timeline": song["timeline"],
                  "sheet": song["bgm"]},
    }
    (out / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1))
    size = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
    print(f"-> {out} ({size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
