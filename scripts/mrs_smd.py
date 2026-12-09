"""SyncMotionData: the motion packet of the 2023 MRS recordings (103期 10月度 to 1月度), and its
conversion to what the viewer plays (HumanPose body position / rotation + muscles, sub-bones).

The client code that wrote these packets isn't in any dump we have (4.12.0 already uses ALST's
MotionPacket), so the layout was read from the data and checked against the costume Avatars:
SyncMotionData(byte[668], or 672, see below) is an RPC on the costume's own spawned object
(3d_costume_<id>), 30 Hz.

  @0     16 x float3   position sub-bones (not used: they don't match the rig's local positions;
                       the viewer keeps those bones at rest)
  @192   u32           0
  @196   float3        hips position (m) in the same frame as the later MRS packets' body position
                       (members at x = -100 +- 7; the viewer adds the spawn root, +100)
  @208   91 x u32      local rotations (Transform.localRotation, Unity space), each the
                       quaternion's x, y, z in 11 / 11 / 10 bits from the bottom, centred
                       (x - 1023) / 1023, (y - 1023) / 1023, (z - 511) / 511, w = +sqrt(1 - ...):
                       0-13   LeftLowerLeg, RightLowerLeg, LeftFoot, RightFoot, Spine, Chest, Neck,
                              Head, LeftUpperArm, RightUpperArm, LeftLowerArm, RightLowerArm,
                              LeftHand, RightHand
                       14-17  LeftToes, RightToes, LeftEye, RightEye
                       18-47  fingers, HumanBodyBones order (left thumb .. little, then right)
                       48     UpperChest
                       49-74  rotation sub-bones in subbone_gate4_scs_base definition order (per
                              side ArmBendHalf, ArmRoll, ArmRollHalf, ForeArmBendHalf, HandBendHalf,
                              HandRoll, HandRollHalf, UpLegBendHalf, UpLegRoll, UpLegRollHalf,
                              LegBendHalf, LegSlide; then LHandRollHalf2, RHandRollHalf2)
                       75-90  position sub-bones' rotations (definition order; static)
  @572   5 x float4    Hips (world), then LeftShoulder, RightShoulder, LeftUpperLeg, RightUpperLeg
                       (local): the bones whose rest rotation the packed form can't hold well. Some
                       costumes send the four as LeftUpperLeg, RightUpperLeg, LeftShoulder,
                       RightShoulder instead (HumanBodyBones order): 103期10月度 第1部's Tsuzuri
                       (3d_costume_3011102205). The order is read from the data (Converter._float_order).
  @652   16 bytes      unidentified

The packed list is Unity's HumanBodyBones order without the float bones, over the bones the costume's
Avatar maps, so a 2023 Avatar with a Jaw has 92 words (the jaw as word 18, between RightEye and the
fingers; floats @576, 672 bytes): 103期12月度's Tsuzuri after the costume change
(3d_costume_3013102206) sends those, though the final dump's Avatar has no jaw. Word 18 is dropped.

Checks (103期11月度, Tsuzuri, 6300 frames): inverted through the Avatar's muscle axes, every limb,
spine, neck and head muscle stays within [-1, 1] at the 99th percentile, knees and elbows top out at
exactly 1.0, and one- and two-axis bones show 0 deg on the axes they have no muscle for. Right-hand
finger spreads overshoot (glove noise) and are clamped like Unity's HumanPoseHandler.
"""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

from unity_assets import qconj, qmul, qnorm, qrot

SMD_BYTES = 668
SMD_BYTES_JAW = 672  # the same with a Jaw word (see the docstring)
SMD_SIZES = (SMD_BYTES, SMD_BYTES_JAW)
SMD_OVERHEAD = 304  # bytes besides the packed words: 192 + 4 + 12 before them, 80 + 16 after
JAW_WORD = 18
WORD_BONES = ["LeftLowerLeg", "RightLowerLeg", "LeftFoot", "RightFoot", "Spine", "Chest", "Neck", "Head",
              "LeftUpperArm", "RightUpperArm", "LeftLowerArm", "RightLowerArm", "LeftHand", "RightHand",
              "LeftToes", "RightToes", "LeftEye", "RightEye"]
FINGERS = [("Thumb", "Thumb"), ("Index", "Index"), ("Middle", "Middle"), ("Ring", "Ring"), ("Little", "Pinky")]
FLOAT_BONES = ["Hips", "LeftShoulder", "RightShoulder", "LeftUpperLeg", "RightUpperLeg"]
# the other order of the four local float slots (see the docstring): slot k holds FLOAT_BONES[1 + order[k]]
FLOAT_ORDERS = ((0, 1, 2, 3), (2, 3, 0, 1))
ROTATE_DEFS = ["ArmBendHalf", "ArmRoll", "ArmRollHalf", "ForeArmBendHalf", "HandBendHalf", "HandRoll",
               "HandRollHalf", "UpLegBendHalf", "UpLegRoll", "UpLegRollHalf", "LegBendHalf", "LegSlide"]
ROTATE_ORDER = [s + n for s in "LR" for n in ROTATE_DEFS] + ["LHandRollHalf2", "RHandRollHalf2"]


def _half_turns() -> np.ndarray:
    """The 9 half-turns among the rotations that map the coordinate axes onto each other (about an axis or
    a face diagonal), as quaternions [9, 4] (x, y, z, w)."""
    import itertools
    out = []
    for perm in itertools.permutations(range(3)):
        for signs in itertools.product((1, -1), repeat=3):
            m = np.zeros((3, 3))
            for r, (c, sg) in enumerate(zip(perm, signs)):
                m[r, c] = sg
            if np.linalg.det(m) > 0 and np.allclose(m @ m, np.eye(3)) and not np.allclose(m, np.eye(3)):
                out.append(_mat_to_quat(m))
    return np.array(out)


class Converter:
    """One costume: SyncMotionData frames -> (body position, body rotation, muscles x1000, sub-bones)."""

    def __init__(self, costume_dir: Path, costume: str):
        av = json.loads((costume_dir / costume / f"{costume}_avatar.json").read_text())
        self.av = av
        names = [n["name"].split("_", 1)[1] for n in av["nodes"]]
        self.prefix = av["nodes"][0]["name"].split("_", 1)[0]
        self.parent = [n["parent"] for n in av["nodes"]]
        self.rest_t = np.array([n["t"] for n in av["nodes"]])
        self.rest_r = np.array([n["r"] for n in av["nodes"]])
        B = av["bones"]
        slots = [B[b] for b in WORD_BONES]
        for side in "LR":
            for _, tag in FINGERS:
                slots += [names.index(f"{side}Hand{tag}_0{ph}") for ph in (1, 2, 3)]
        slots.append(B.get("UpperChest", -1))
        self.word_nodes = slots  # 49 humanoid slots
        self.float_nodes = [B[b] for b in FLOAT_BONES[1:]]
        self.hips = av["hips"]
        # muscles: node -> [(muscle index, axis)]
        self.driven: dict[int, list[tuple[int, int]]] = {}
        for i, m in enumerate(av["muscles"]):
            if m and av["nodes"][m[0]]["axes"] >= 0:
                self.driven.setdefault(m[0], []).append((i, m[1]))
        zeroed = {self.hips}
        p = self.parent[self.hips]
        while p >= 0:
            zeroed.add(p)
            p = self.parent[p]
        self.zeroed = zeroed
        child = dict(av["segments"])
        self.mass = [(B[b], B.get(child.get(b)) if child.get(b) in B else None, m)
                     for b, m in av["mass"].items() if m > 0 and b in B]
        self.scale = av["scale"]
        # sub-bones: viewer order (avatar subBones), rotations from the packet, positions at rest
        sub = av["subBones"]
        self.rotate_slots = [ROTATE_ORDER.index(n.split("_", 1)[1]) for n in sub["rotate"]]
        self.move_rest = self._move_rest(costume_dir / costume / f"{costume}.glb", sub["move"])
        self.costume = costume
        self.float_fix: list[np.ndarray | None] | None = None  # see _float_frames
        self.float_order: tuple[int, ...] | None = None  # see _float_order

    @staticmethod
    def _move_rest(glb: Path, move: list[str]) -> np.ndarray:
        b = glb.read_bytes()
        n = struct.unpack_from("<I", b, 12)[0]
        nodes = {nd.get("name"): nd for nd in json.loads(b[20:20 + n])["nodes"]}
        out = []
        for name in move:
            t = nodes.get(name, {}).get("translation", [0.0, 0.0, 0.0])
            out.append([-t[0], t[1], t[2]])  # glTF -> Unity
        return np.array(out)

    def _axes(self, node: int):
        ax = self.av["axes"][self.av["nodes"][node]["axes"]]
        return (np.array(ax["pre"]), np.array(ax["post"]), np.array(ax["sgn"]), np.array(ax["min"]),
                np.array(ax["max"]))

    def muscles_of(self, node: int, q: np.ndarray) -> np.ndarray:
        """Local rotations [F, 4] -> muscle values [F, 3] (0 on axes without a muscle), clamped."""
        pre, post, sgn, lo, hi = self._axes(node)
        r = qnorm(qmul(qmul(np.broadcast_to(qconj(pre), q.shape), q), np.broadcast_to(post, q.shape)))
        r = np.where(r[:, 3:4] < 0, -r, r)
        w = np.maximum(r[:, 3], 1e-9)
        hx, a, b = r[:, 0] / w, r[:, 1] / w, r[:, 2] / w
        hy = (a - hx * b) / (1 + hx * hx)
        hz = (b + hx * a) / (1 + hx * hx)
        ang = 2 * np.arctan(np.stack([hx, hy, hz], 1)) * sgn
        with np.errstate(divide="ignore", invalid="ignore"):
            m = np.where(ang >= 0, ang / hi, -ang / lo)
        m[:, (hi - lo) < 1e-6] = 0.0
        return np.clip(np.nan_to_num(m), -1.0, 1.0)

    def unproject(self, node: int, m: np.ndarray) -> np.ndarray:
        pre, post, sgn, lo, hi = self._axes(node)
        ang = np.where(m >= 0, m * hi, -m * lo)
        h = np.tan(0.5 * ang * sgn)
        x, y, z = h[:, 0], h[:, 1], h[:, 2]
        zy = qnorm(np.stack([x, y + x * z, z - x * y, np.ones_like(x)], -1))
        return qnorm(qmul(qmul(np.broadcast_to(pre, zy.shape), zy), np.broadcast_to(qconj(post), zy.shape)))

    def _float_order(self, floats: np.ndarray) -> tuple[int, ...]:
        """Which bone each of the four local float slots holds (FLOAT_ORDERS). In the usual order the
        shoulders sit 3 to 15 degrees from their rest rotation and the upper legs 15 to 40; read in the
        other order, the same slots come out 160 to 180 degrees off, because a shoulder's rest
        rotation is about a half-turn from an upper leg's. So the order with the smaller total offset
        from rest wins (103期10月度 第1部's Tsuzuri: 57 degrees against 691; Kozue in the same live:
        45 against about 690). Decided once per costume, from the first batch with 60 valid frames."""
        if self.float_order is not None:
            return self.float_order
        q = floats[:, 1:5]
        ok = q[np.isfinite(q).all((1, 2)) & (np.linalg.norm(q, axis=2) > 0.5).all(1)]
        if len(ok) < 60:
            return FLOAT_ORDERS[0]  # judged again on the next batch

        def off(slot: int, node: int) -> float:
            v = qnorm(ok[:, slot])
            d = qmul(np.broadcast_to(qconj(self.rest_r[node]), v.shape), v)
            return float(np.degrees(2 * np.arccos(np.median(np.abs(d[:, 3])))))

        totals = [sum(off(k, self.float_nodes[o[k]]) for k in range(4)) for o in FLOAT_ORDERS]
        self.float_order = FLOAT_ORDERS[int(np.argmin(totals))]
        if self.float_order != FLOAT_ORDERS[0]:
            print(f"  {self.costume}: float bones sent as upper legs then shoulders "
                  f"({totals[1]:.0f} degrees from rest against {totals[0]:.0f})")
        return self.float_order

    def _float_frames(self, k: int, node: int, q: np.ndarray) -> np.ndarray:
        """Float-quaternion bone k's rotations in the current rig's frame: identity for a matching rig. A
        bone whose median rotation is over 120 degrees from rest (a real pose stays well under; a looser
        test could snap a 45-degree pose to a 90-degree change) is taken to be in another bone frame,
        and the half-turn H that brings H * recorded closest to rest is applied on the left. #53 added
        this for 103期10月度 第1部's Tsuzuri, whose shoulders and upper legs read 180 degrees off; that
        was the slot order (_float_order), and with the order read correctly no recording triggers it.
        Decided once per costume, from the first batch with 60 valid frames."""
        if self.float_fix is None:
            self.float_fix = [None] * len(self.float_nodes)
        c = self.float_fix[k]
        if c is None:
            rest = self.rest_r[node]
            ok = q[np.isfinite(q).all(1)]  # an empty (zero) quaternion normalizes to NaN
            B = lambda x: np.broadcast_to(x, ok.shape)  # noqa: E731
            closeness = lambda c: np.median(np.abs(qmul(B(qconj(rest)), qmul(B(c), ok))[:, 3]))  # noqa: E731
            c = np.array([0.0, 0.0, 0.0, 1.0])
            if len(ok) and 2 * np.degrees(np.arccos(min(1.0, closeness(c)))) >= 120:
                c = max(_half_turns(), key=closeness)  # a swapped pair of bone axes is a half-turn
            if len(ok) >= 60:  # decide on enough frames; a short first batch is judged again next time
                self.float_fix[k] = c
                if abs(c[3]) < 0.999:
                    bone = self.av["nodes"][node]["name"]
                    print(f"  {self.costume} {bone}: recorded in another bone frame, applying {np.round(c, 3).tolist()}")
        return q if abs(c[3]) >= 0.999 else qnorm(qmul(np.broadcast_to(c, q.shape), q))

    def convert(self, blobs: list[bytes]):
        """-> body position [F, 3] (/ humanScale, packet frame), body rotation [F, 4],
        muscles [F, 95] int16 x1000, sub-bone positions [F, 16, 3], sub-bone rotations [F, 26, 4]."""
        F = len(blobs)
        size = len(blobs[0])
        if size not in SMD_SIZES or any(len(b) != size for b in blobs):
            raise ValueError(f"{self.costume}: SyncMotionData of {sorted({len(b) for b in blobs})} bytes")
        raw = np.frombuffer(b"".join(blobs), dtype=np.uint8).reshape(F, size)
        hips_t = raw[:, 196:208].copy().view("<f4").astype(np.float64)
        n_words = (size - SMD_OVERHEAD) // 4
        words = raw[:, 208:208 + 4 * n_words].copy().view("<u4").astype(np.int64)
        if size == SMD_BYTES_JAW:
            # the final dump's Avatar has no Jaw node to drive, so the word goes (Unity's muscle array
            # has jaw muscles; the costumes we play don't map the bone)
            words = np.delete(words, JAW_WORD, axis=1)
        x = ((words & 0x7FF) - 1023) / 1023
        y = (((words >> 11) & 0x7FF) - 1023) / 1023
        z = ((words >> 22) - 511) / 511
        packed = np.stack([x, y, z, np.sqrt(np.clip(1 - x * x - y * y - z * z, 0, None))], -1)
        f0 = 208 + 4 * n_words
        floats = raw[:, f0:f0 + 80].copy().view("<f4").astype(np.float64).reshape(F, 5, 4)
        norms = np.linalg.norm(floats, axis=2)
        if not np.all(np.abs(np.nanmedian(norms, 0) - 1) < 0.05):  # a wrong layout reads garbage here
            raise ValueError(f"{self.costume}: {size}-byte SyncMotionData doesn't decode as expected "
                             f"(float-quaternion norms {np.round(np.nanmedian(norms, 0), 3).tolist()})")
        hips_q = qnorm(floats[:, 0])


        local = np.broadcast_to(self.rest_r, (F,) + self.rest_r.shape).copy()
        for k, node in enumerate(self.word_nodes):
            if node >= 0:
                local[:, node] = packed[:, k]
        order = self._float_order(floats)
        for k, node in enumerate(self.float_nodes):
            slot = order.index(k)  # the slot that holds float bone k
            local[:, node] = self._float_frames(k, node, qnorm(floats[:, slot + 1]))

        muscles = np.zeros((F, 95))
        model = local.copy()  # local rotations the viewer will rebuild from the muscles
        for node, chans in self.driven.items():
            m3 = self.muscles_of(node, local[:, node])
            for i, axis in chans:
                muscles[:, i] = m3[:, axis]
            only = np.zeros_like(m3)
            for _, axis in chans:
                only[:, axis] = m3[:, axis]
            model[:, node] = self.unproject(node, only)

        # body frame as the viewer computes it (HumanoidSolver.solve): hips and ancestors at origin
        n = len(self.parent)
        gt = np.zeros((F, n, 3))
        gr = np.zeros((F, n, 4))
        for i in range(n):
            p = self.parent[i]
            lt = np.zeros(3) if i in self.zeroed else self.rest_t[i]
            lr = np.broadcast_to([0.0, 0.0, 0.0, 1.0], (F, 4)) if i in self.zeroed else model[:, i]
            if p < 0:
                gt[:, i] = lt
                gr[:, i] = lr
            else:
                gt[:, i] = gt[:, p] + qrot(gr[:, p], np.broadcast_to(lt, (F, 3)))
                gr[:, i] = qmul(gr[:, p], lr)
        num, den = np.zeros((F, 3)), 0.0
        for b, c, m in self.mass:
            pt = (gt[:, b] + gt[:, c]) / 2 if c is not None else gt[:, b]
            num += m * pt
            den += m
        com = num / den
        B = self.av["bones"]
        up = (gt[:, B["LeftUpperArm"]] + gt[:, B["RightUpperArm"]]) / 2 - (gt[:, B["LeftUpperLeg"]] + gt[:, B["RightUpperLeg"]]) / 2
        right = (gt[:, B["RightUpperLeg"]] - gt[:, B["LeftUpperLeg"]]) + (gt[:, B["RightUpperArm"]] - gt[:, B["LeftUpperArm"]])
        up /= np.linalg.norm(up, axis=1, keepdims=True)
        fwd = np.cross(right, up)
        fwd /= np.linalg.norm(fwd, axis=1, keepdims=True)
        right = np.cross(up, fwd)
        qb = np.array([_mat_to_quat(np.stack([right[f], up[f], fwd[f]], 1)) for f in range(F)])
        # hips = rootQ * conj(qb), hipsT = rootT - hips * com  =>  rootQ = hips * qb, rootT = hipsT + hips * com
        # like ReceiveMotion's HumanPose: body position / humanScale in the packet frame (the viewer
        # places it at root + rootRotation * (position * humanScale), as for the later recordings)
        body_q = qnorm(qmul(hips_q, qb))
        body_t = (hips_t + qrot(hips_q, com)) / self.scale

        sub_rot = packed[:, 49:75][:, self.rotate_slots]
        sub_pos = np.broadcast_to(self.move_rest, (F,) + self.move_rest.shape)
        return body_t, body_q, np.round(muscles * 1000).astype("<i2"), sub_pos, sub_rot


def _mat_to_quat(m):
    t = m[0, 0] + m[1, 1] + m[2, 2]
    if t > 0:
        s = np.sqrt(t + 1.0) * 2
        q = [(m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s, 0.25 * s]
    else:
        i = int(np.argmax([m[0, 0], m[1, 1], m[2, 2]]))
        if i == 0:
            s = np.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2]) * 2
            q = [0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s, (m[2, 1] - m[1, 2]) / s]
        elif i == 1:
            s = np.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2]) * 2
            q = [(m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s, (m[0, 2] - m[2, 0]) / s]
        else:
            s = np.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1]) * 2
            q = [(m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s, (m[1, 0] - m[0, 1]) / s]
    q = np.array(q)
    return q / np.linalg.norm(q)


def write_sub_chunk_decoded(path: Path, members: dict[int, tuple]) -> int:
    """alst_export.write_sub_chunk's format from decoded arrays: members {cid: (times [F],
    positions [F, 16, 3], rotations [F, 26, 4])}."""
    buf = bytearray(b"LLS1") + struct.pack("<HH", 1, len(members))
    for cid in sorted(members):
        t, pos, rot = members[cid]
        order = np.argsort(t, kind="stable")
        buf += struct.pack("<HHI", cid, 0, len(t))
        buf += np.asarray(t, dtype="<f4")[order].tobytes()
        buf += np.clip(np.round(pos[order] * 10000), -32767, 32767).astype("<i2").tobytes()
        buf += np.clip(np.round(rot[order] * 32767), -32767, 32767).astype("<i2").tobytes()
        while len(buf) % 4:
            buf += b"\0"
    path.write_bytes(bytes(buf))
    return len(buf)
