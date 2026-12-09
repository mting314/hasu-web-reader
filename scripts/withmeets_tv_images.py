#!/usr/bin/env python3
"""Recover the With×MEETS whiteboard / TV pictures from the archive videos.

The streams set what a prop's screen shows by file name (AlstTvScreenReceiver.JoinedImageFileName,
props.json "images"); TvScreenObject.ShowTvScreenAsync downloads it from the asset server's
`wiht_fes_images/` (TextureDownloader.GetWithFesImageDownloadUrl, the client's spelling), which no
mirror kept. The screens are URP Unlit (texture × colour, no lighting) and the archive video is the
switcher's fixed camera (pose and vertical fov in index.json cameras), so the picture is recoverable:
for each name, frames from while it's shown and the fixed camera is on air (camera.json), the screen
mesh's corners (the prop GLB, placed where props.json puts the prop at that time) projected through
that camera into the 1920×1080 frame, and each frame's quad warped back to a rectangle. The per-pixel
median of those frames drops the members walking in front and the edited stretches of the video.

Writes public/assets/live/tv/<name>.webp (names are unique hashes) and prints a report.

The covers (CoverImageReceiver, index.json covers: the full-screen stills a stream shows instead of the 3D
view, from the same server) are the whole video frame while shown: --covers writes the median of the
agreeing frames from every stream that shows a cover to public/assets/live/cover/<name>.webp, at the
video's own aspect (the With×MEETS archives and their cards are portrait: 720×1280). See covers().

Usage (from a worktree; frames come from the bucket's archive/hls/ via gcloud and ffmpeg):
  uv run --with pygltflib --with numpy --with pillow python -I scripts/withmeets_tv_images.py wm-20250911 [...]
      [--frames 31] [--out public/assets/live/tv] [--force]
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import pygltflib
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
LIVE = ROOT / "public" / "assets" / "live"
BUCKET = "gs://hasu-web-reader-assets"
VIDEO_W, VIDEO_H = 1920, 1080
OUT_W = 1024


# -- math (Unity space) --------------------------------------------------------
def qmul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz)


def qrot(q, v):
    u = np.array(q[:3])
    w = q[3]
    v = np.asarray(v, float)
    return 2 * np.dot(u, v) * u + (w * w - np.dot(u, u)) * v + 2 * w * np.cross(u, v)


def euler(e):
    """Unity Quaternion.Euler (ZXY: qy · qx · qz), degrees."""
    x, y, z = (math.radians(d) / 2 for d in e)
    return qmul(qmul((0, math.sin(y), 0, math.cos(y)), (math.sin(x), 0, 0, math.cos(x))), (0, 0, math.sin(z), math.cos(z)))


def project(p, cam_pos, cam_q, fov):
    """World point -> (px, py) in the video frame, or None behind the camera."""
    c = qrot((-cam_q[0], -cam_q[1], -cam_q[2], cam_q[3]), np.asarray(p) - cam_pos)
    if c[2] <= 0.05:
        return None
    t = math.tan(math.radians(fov) / 2)
    u, v = c[0] / c[2] / t / (VIDEO_W / VIDEO_H), c[1] / c[2] / t
    return ((u + 1) / 2 * VIDEO_W, (1 - v) / 2 * VIDEO_H)


def value_at(changes, t, default=None):
    v = default
    for at, x in changes:
        if at > t:
            break
        v = x
    return v


# -- the prop's screen ---------------------------------------------------------
def screen_quads(glb: Path) -> tuple[list, tuple, tuple]:
    """-> ([screen corner lists in the prefab root's local Unity space], root position, root rotation)
    for the meshes named like TvScreenObject's image renderer (`*screen*`), in TvScreenObject.Sort order
    (left to right as seen from the front)."""
    g = pygltflib.GLTF2().load(str(glb))
    blob = g.binary_blob()

    def acc(i):
        a = g.accessors[i]
        bv = g.bufferViews[a.bufferView]
        return np.frombuffer(blob, "<f4", a.count * 3, (bv.byteOffset or 0) + (a.byteOffset or 0)).reshape(a.count, 3)

    def mat(n):
        m = np.eye(4)
        if n.rotation:
            x, y, z, w = n.rotation
            m[:3, :3] = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                         [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                         [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
        if n.scale:
            m[:3, :3] = m[:3, :3] @ np.diag(n.scale)
        if n.translation:
            m[:3, 3] = n.translation
        return m

    root = g.nodes[g.scenes[0].nodes[0]]
    quads = []

    def visit(i, m):
        n = g.nodes[i]
        w = m @ mat(n)
        if n.mesh is not None and "screen" in (n.name or "").lower():
            pts = np.concatenate([acc(p.attributes.POSITION) for p in g.meshes[n.mesh].primitives])
            p = (w @ np.c_[pts, np.ones(len(pts))].T).T[:, :3]
            # a flat, upright quad (glTF space, relative to the root): its thin axis is the normal (a
            # screen facing ±z on a back wall, ±x on a side wall), the other horizontal axis its width
            lo, hi = p.min(0), p.max(0)
            ext = hi - lo
            u = 0 if ext[0] >= ext[2] else 2  # the horizontal axis it spans
            ax = 2 - u                         # the one it faces along
            depth = float(p[:, ax].mean())
            def pt(a, y):
                v = [0.0, y, 0.0]
                v[u], v[ax] = a, depth
                return (-v[0], v[1], v[2])  # glTF -> Unity
            corners = [pt(lo[u], lo[1]), pt(hi[u], lo[1]), pt(hi[u], hi[1]), pt(lo[u], hi[1])]  # bl, br, tr, tl
            quads.append((float(p[:, u].mean()) * (1 if u == 0 else 0), corners))
        for c in n.children or []:
            visit(c, w)

    for c in root.children or []:
        visit(c, np.eye(4))
    quads.sort(key=lambda q: -q[0])  # glTF x mirrors Unity's: Unity left to right = glTF right to left
    rp = root.translation or [0, 0, 0]
    rq = root.rotation or [0, 0, 0, 1]
    return [q for _, q in quads], (-rp[0], rp[1], rp[2]), (rq[0], -rq[1], -rq[2], rq[3])


# -- frames ------------------------------------------------------------------------
class Video:
    def __init__(self, hls_dir: str, tmp: Path):
        self.base = f"{BUCKET}/archive/hls/{hls_dir}"
        self.tmp = tmp
        self.cache: dict[float, Image.Image | None] = {}
        index = self.cat("index.m3u8")
        playlist = self.cat(next(l.strip() for l in index.splitlines() if l.startswith("mux-v")))
        lines = playlist.splitlines()
        init = next(l for l in lines if l.startswith("#EXT-X-MAP"))
        self.file = init.split('URI="')[1].split('"')[0]
        n, o = init.split('BYTERANGE="')[1].split('"')[0].split("@")
        self.init = (int(n), int(o))
        self.segs, t, d = [], 0.0, 0.0
        for l in lines:
            if l.startswith("#EXTINF"):
                d = float(l.split(":")[1].split(",")[0])
            elif l.startswith("#EXT-X-BYTERANGE"):
                n, o = l.split(":")[1].split("@")
                self.segs.append((t, d, int(n), int(o)))
                t += d
        self.init_bytes = self.range(*self.init)

    def cat(self, name: str) -> str:
        return subprocess.run(["gcloud", "storage", "cat", f"{self.base}/{name}"], capture_output=True, text=True, check=True).stdout

    def range(self, n: int, o: int) -> bytes:
        return subprocess.run(["gcloud", "storage", "cat", "-r", f"{o}-{o + n - 1}", f"{self.base}/{self.file}"],
                              capture_output=True, check=True).stdout

    def frame(self, t: float) -> Image.Image | None:
        """The frame at t (cached: every screen of a prop warps the same frames)."""
        if t not in self.cache:
            self.cache[t] = self._frame(t)
        return self.cache[t]

    def _frame(self, t: float) -> Image.Image | None:
        native = self.native_frame(t)
        return None if native is None else native.resize((VIDEO_W, VIDEO_H))

    def native_frame(self, t: float) -> Image.Image | None:
        """The frame at t at the video's own size (1920×1080, or 1080×1920 for an upright stream). Each
        segment is fetched once (several sample times often fall in one)."""
        k = next((i for i, s in enumerate(self.segs) if s[0] <= t < s[0] + s[1]), None)
        if k is None:
            return None
        seg = self.segs[k]
        clip = self.tmp / f"seg{k}.mp4"
        if not clip.exists():
            clip.write_bytes(self.init_bytes + self.range(seg[2], seg[3]))
        out = self.tmp / "frame.png"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{t - seg[0]:.3f}", "-i", str(clip),
                        "-frames:v", "1", str(out)], check=True)
        return Image.open(out).convert("RGB")


class Members:
    """Where each member's body was (alst_export.py motion chunks: body position relative to the avatar root and
    divided by humanScale; placed like LiveStage.stageRoot), to mask her out of the screen in a frame."""

    def __init__(self, d: Path, index: dict):
        self.d, self.index = d, index
        self.chunks: dict[int, dict] = {}
        self.scale = {}
        for m in index["members"]:
            for c in m["costumes"]:
                av = LIVE / "costume" / c["costume"] / f"{c['costume']}_avatar.json"
                self.scale[c["costume"]] = json.loads(av.read_text())["scale"] if av.exists() else 1.0

    def chunk(self, i: int) -> dict:
        if i not in self.chunks:
            out = {}
            meta = next((c for c in self.index["chunks"] if round(c["start"] / self.index["chunkSeconds"]) == i), None)
            if meta:
                b = (self.d / meta["file"]).read_bytes()
                o, (nm,) = 16, np.frombuffer(b, "<u2", 1, 6)
                for _ in range(int(nm)):
                    cid, _, n = np.frombuffer(b, "<u2", 2, o).tolist() + np.frombuffer(b, "<u4", 1, o + 4).tolist()
                    o += 8
                    t = np.frombuffer(b, "<f4", n, o); o += 4 * n
                    p = np.frombuffer(b, "<f4", 3 * n, o).reshape(n, 3); o += 12 * n
                    o += 16 * n + 190 * n
                    o += (-o) % 4
                    out[int(cid)] = (t, p)
            self.chunks[i] = out
        return self.chunks[i]

    def bodies(self, t: float):
        """-> [Unity world body (hips) positions] of the members present at t."""
        out = []
        for m in self.index["members"]:
            tr = self.chunk(int(t // self.index["chunkSeconds"])).get(m["characterId"])
            if tr is None or not len(tr[0]):
                continue
            k = int(np.clip(np.searchsorted(tr[0], t), 0, len(tr[0]) - 1))
            if abs(tr[0][k] - t) > 0.5:
                continue
            started = [c for c in m["costumes"] if c["from"] <= t + 1e-6]
            if not started:
                continue  # motion just before her first costume spawns: nothing to mask yet
            c = started[-1]
            hs = self.scale.get(c["costume"], 1.0)
            out.append(np.array(c.get("root", [0, 0, 0])) + qrot(c.get("rootRotation", [0, 0, 0, 1]), tr[1][k] * hs))
        return out


def occlusion_mask(bodies, board_depth, cam_pos, cam_q, fov) -> Image.Image:
    """A frame-sized mask (255 = a member may cover it): each body nearer the camera than the board, as the
    projected box 0.8 m wide, from the floor to 1.8 m (arms and hair included generously)."""
    mask = Image.new("L", (VIDEO_W, VIDEO_H), 0)
    from PIL import ImageDraw
    draw = ImageDraw.Draw(mask)
    inv = (-cam_q[0], -cam_q[1], -cam_q[2], cam_q[3])
    for b in bodies:
        if qrot(inv, b - cam_pos)[2] >= board_depth - 0.05:
            continue  # behind the board
        pts = [project((b[0] + dx, y, b[2] + dz), cam_pos, cam_q, fov) for dx in (-0.4, 0.4) for dz in (-0.3, 0.3) for y in (0.0, 1.8)]
        pts = [p for p in pts if p]
        if pts:
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            draw.rectangle([min(xs), min(ys), max(xs), max(ys)], fill=255)
    return mask


def perspective_coeffs(src_quad, w, h):
    """PIL PERSPECTIVE coefficients mapping the output rectangle (0..w, 0..h) onto src_quad (tl, tr, br, bl)."""
    dst = [(0, 0), (w, 0), (w, h), (0, h)]
    a, b = [], []
    for (x, y), (u, v) in zip(dst, src_quad):
        a += [[x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]]
        b += [u, v]
    return np.linalg.solve(np.array(a, float), np.array(b, float)).tolist()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("lives", nargs="+")
    ap.add_argument("--frames", type=int, default=31)
    ap.add_argument("--out", type=Path, default=LIVE / "tv")
    ap.add_argument("--force", action="store_true", help="redo pictures that exist")
    ap.add_argument("--covers", action="store_true", help="the covers instead of the screen pictures")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    if a.covers:
        return covers(a)
    for live in a.lives:
        d = LIVE / live
        index = json.loads((d / "index.json").read_text())
        if not (d / "props.json").exists() or not (d / "camera.json").exists():
            print(f"{live}: no props.json / camera.json")
            continue
        props = json.loads((d / "props.json").read_text())["props"]
        cam = json.loads((d / "camera.json").read_text())
        fixed = {c["index"]: c for c in index.get("cameras", [])}
        wanted = [(p, name) for p in props for name in {v for _, v in p.get("images", [])} if name]
        if not wanted:
            continue
        hls = index["video"].split("/archive/hls/")[1].rsplit("/", 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            video = Video(hls, Path(tmp))
            members = Members(d, index)
            end = video.segs[-1][0] + video.segs[-1][1]
            for prop, joined in wanted:
                video.cache.clear()  # frames are shared by one prop's screens, not across props
                glb = LIVE / "prop" / f"3d_prop_{prop['prop']:03d}" / f"3d_prop_{prop['prop']:03d}.glb"
                quads, rest_pos, rest_q = screen_quads(glb)
                names = joined.split(",")
                todo = [(i, n) for i, n in enumerate(names) if n and i < len(quads) and (a.force or not (a.out / f"{Path(n).stem}.webp").exists())]
                if not todo:
                    continue
                # times this name is up and a known fixed camera is on air, away from the changes
                times = [t for t in np.arange(2, end - 2, 1.0)
                         if prop["from"] <= t and (prop["until"] is None or t < prop["until"])  # spawned, not destroyed
                         and not value_at(index.get("covers") or [], t, "")  # no full-screen still over the view
                         and value_at(prop["images"], t) == joined and value_at(prop["visible"], t, 1)
                         and (s := value_at([(r[0], r[1:]) for r in cam["switch"]], t)) and s[0] == 1 and s[1] in fixed]
                if not times:
                    print(f"{live}: {joined}: never on screen under a fixed camera")
                    continue
                pick = [times[int(k)] for k in np.linspace(0, len(times) - 1, min(a.frames, len(times)))]
                for i, name in todo:
                    corners = quads[i]
                    w_m = float(np.linalg.norm(np.subtract(corners[1], corners[0])))
                    h_m = float(np.linalg.norm(np.subtract(corners[2], corners[1])))
                    out_h = max(16, round(OUT_W * h_m / w_m))
                    stack, masks = [], []
                    for t in pick:
                        pos = np.array(value_at(prop["position"], t, rest_pos))
                        rot = value_at(prop["rotation"], t, rest_q)
                        f = fixed[value_at([(r[0], r[1:]) for r in cam["switch"]], t)[1]]
                        pts = [project(pos + qrot(rot, c), np.array(f["position"]), euler(f["euler"]), f["fov"]) for c in corners]
                        if any(p is None or not (0 <= p[0] < VIDEO_W and 0 <= p[1] < VIDEO_H) for p in pts):
                            continue
                        frame = video.frame(t)
                        if frame is None:
                            continue
                        bl, br, tr, tl = pts  # corners were bottom-left, bottom-right, top-right, top-left (Unity local)
                        # Unity local -x mirrored into the frame: as seen from the front, local +x is screen left
                        quad = [tr, tl, bl, br] if pts[0][0] > pts[1][0] else [tl, tr, br, bl]
                        coeffs = perspective_coeffs(quad, OUT_W, out_h)
                        warped = frame.transform((OUT_W, out_h), Image.PERSPECTIVE, coeffs, Image.BICUBIC)
                        cam_pos, cam_q = np.array(f["position"]), euler(f["euler"])
                        depth = float(np.mean([qrot((-cam_q[0], -cam_q[1], -cam_q[2], cam_q[3]), pos + qrot(rot, c) - cam_pos)[2] for c in corners]))
                        occ = occlusion_mask(members.bodies(t), depth, cam_pos, cam_q, f["fov"])
                        masks.append(np.asarray(occ.transform((OUT_W, out_h), Image.PERSPECTIVE, coeffs, Image.NEAREST)) > 0)
                        stack.append(np.asarray(warped, np.float32))
                    if len(stack) < 3:
                        print(f"{live}: {name}: only {len(stack)} usable frames, skipped")
                        continue
                    arr = np.stack(stack)
                    hidden = np.stack(masks)[..., None].repeat(3, axis=-1)
                    # pixels a member covers in a frame don't vote (unless every frame has someone there)
                    covered = np.where(hidden, np.nan, arr)
                    all_hidden = hidden.all(axis=0)
                    med = np.where(all_hidden, np.median(arr, axis=0), np.nanmedian(np.where(all_hidden, 0, covered), axis=0))
                    # whole frames that aren't this view (the video's mirrored or zoomed stretches) disagree
                    # everywhere: drop those, then the median of the rest drops the members passing in front
                    err = np.abs(arr - med).mean(axis=(1, 2, 3))
                    keep = err <= 2 * np.median(err) + 1
                    if keep.sum() >= 3:
                        arr, hidden = arr[keep], hidden[keep]
                        covered = np.where(hidden, np.nan, arr)
                        all_hidden = hidden.all(axis=0)
                        med = np.where(all_hidden, np.median(arr, axis=0), np.nanmedian(np.where(all_hidden, 0, covered), axis=0))
                    spread = float(np.median(np.abs(arr - med)))
                    Image.fromarray(med.clip(0, 255).astype(np.uint8)).save(a.out / f"{Path(name).stem}.webp", quality=90)
                    print(f"{live}: prop {prop['prop']} {name}: {len(arr)} of {len(stack)} frames, median deviation {spread:.1f} -> tv/{Path(name).stem}.webp")


COVER_STREAMS = 6  # streams that give a shared cover its frames (the first ones with usable spans)
COVER_FRAMES = 5  # frames per stream, spread over all its spans of that cover
COVER_KEEP = 12.0  # mean absolute difference (0-255) a frame of the same still stays well under
COVER_LONG = 1280  # long side of a written cover; the video's aspect is kept (portrait 720×1280)


def covers(a) -> None:
    """Each cover from the frames of every given stream that shows it, at the video's own aspect.

    One cover name is shared by many streams (the "starting soon" card opens 21), and a stream's video
    isn't always on the still while its covers row says so (an older export's timing put wm-20250619's
    opening minute on the 3D view): a median of frames of a moving member is a ghosted blend, and that
    blend became every stream's opening cover. So frames are pooled across streams, the reference is
    the frame that agrees with the most others (the still's frames are near-identical, a moving
    member's aren't, so a bad majority can't pull it into a blend), only frames within COVER_KEEP of it
    are kept, and a cover without 3 agreeing frames isn't written. The archives are portrait (1080×1920)
    and so are the cards: covers keep that shape (the viewer letterboxes them like the stream)."""
    out = LIVE / "cover"
    out.mkdir(parents=True, exist_ok=True)
    spans: dict[str, list[tuple[str, float, float | None]]] = {}  # name -> (live, from, to or None = the end)
    indexes = {}
    for live in a.lives:
        index = indexes[live] = json.loads((LIVE / live / "index.json").read_text())
        rows = index.get("covers") or []
        for i, (t, name) in enumerate(rows):
            if name:
                spans.setdefault(name, []).append((live, t, rows[i + 1][0] if i + 1 < len(rows) else None))
    todo = sorted(n for n in spans if a.force or not (out / f"{Path(n).stem}.webp").exists())
    with tempfile.TemporaryDirectory() as tmp:
        videos: dict[str, Video | None] = {}

        def video_of(live: str) -> Video | None:
            if live not in videos:
                try:
                    hls = indexes[live]["video"].split("/archive/hls/")[1].rsplit("/", 1)[0]
                    d = Path(tmp) / live
                    d.mkdir()
                    videos[live] = Video(hls, d)
                except (KeyError, IndexError, subprocess.CalledProcessError, StopIteration) as e:
                    print(f"{live}: no archive video ({type(e).__name__}); skipped for covers")
                    videos[live] = None
            return videos[live]

        for name in todo:
            frames: list[tuple[str, np.ndarray]] = []
            used = 0
            for live in dict.fromkeys(l for l, _, _ in spans[name]):
                if used >= COVER_STREAMS:
                    break
                video = video_of(live)
                if video is None or not video.segs:
                    continue
                end = video.segs[-1][0] + video.segs[-1][1]
                ranges = [(lo + 1, (end if hi is None else hi) - 1) for l, lo, hi in spans[name] if l == live]
                ranges = [(lo, hi) for lo, hi in ranges if hi > lo]
                total = sum(hi - lo for lo, hi in ranges)
                if not total:
                    continue
                # COVER_FRAMES times spread evenly over all of this stream's spans of the cover
                times, acc = [], 0.0
                marks = [total * (k + 0.5) / COVER_FRAMES for k in range(COVER_FRAMES)]
                for lo, hi in ranges:
                    times += [lo + m - acc for m in marks if acc <= m < acc + (hi - lo)]
                    acc += hi - lo
                got = 0
                for t in times:
                    try:
                        f = video.native_frame(t)
                    except subprocess.CalledProcessError:
                        f = None
                    if f is not None:
                        scale = COVER_LONG / max(f.size)
                        frames.append((live, np.asarray(f.resize((round(f.width * scale), round(f.height * scale))), np.uint8)))
                        got += 1
                used += got > 0
            shapes = [f.shape for _, f in frames]
            if shapes:  # pool only frames of the common size (a stream in another orientation stays out)
                common = max(set(shapes), key=shapes.count)
                frames = [(l, f) for l, f in frames if f.shape == common]
            if len(frames) < 3:
                print(f"cover {name}: only {len(frames)} frames, skipped")
                continue
            small = np.stack([f[::8, ::8].astype(np.float32) for _, f in frames])  # for the comparisons
            dist = np.array([[np.abs(x - y).mean() for y in small] for x in small])
            ref = int(np.argmax((dist <= COVER_KEEP).sum(1)))  # the frame most others agree with
            keep = dist[ref] <= COVER_KEEP
            if keep.sum() < 3:
                print(f"cover {name}: frames disagree ({len(frames)} from {len({l for l, _ in frames})} streams), skipped")
                continue
            kept = [f for (_, f), k in zip(frames, keep) if k]
            med = np.median(np.stack(kept), axis=0).astype(np.uint8)
            Image.fromarray(med).save(out / f"{Path(name).stem}.webp", quality=88)
            dropped = sorted({frames[i][0] for i in np.flatnonzero(~keep)})
            note = f"; dropped {int((~keep).sum())} from {', '.join(dropped)}" if dropped else ""
            print(f"cover {name}: {int(keep.sum())} frames from {len({frames[i][0] for i in np.flatnonzero(keep)})} streams, "
                  f"{med.shape[1]}×{med.shape[0]} (max {dist[ref][keep].max():.1f}/255){note} -> cover/{Path(name).stem}.webp")


if __name__ == "__main__":
    main()
