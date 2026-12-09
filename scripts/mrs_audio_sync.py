#!/usr/bin/env python3
"""Measure the clock of an MRS recording against its archive video, for mrs_export.py --sync.

The recording carries the program audio the game client played (MusicBroadcaster, payload type 18:
Opus 20 ms 48 kHz stereo, one packet per record) on the timeline clock. This decodes a window of it
around each probe time, cross-correlates its 10 ms loudness envelope with the video's audio over the
same span (± --search seconds), and prints "timeline s:video - timeline s" per probe and the --sync
argument. Probes whose correlation peak is weak (< 0.5) are reported and dropped.

MusicBroadcaster record payload: u8 | u32 owner | u16 | u16 object id | u32 | u32 length, then the header
82 85 08 02 00 11 0a <w> <sequence, w bytes> 09 02 80 bb 05 02 47, then 74 <u16 len> or 73 <u8 len>
and the Opus packet.

Usage (needs PyAV and numpy, and ffmpeg on PATH):
  uv run --with av --with numpy python -I scripts/mrs_audio_sync.py <mrs dir> <audio.m4a>
      [--probes 800,2400,4200 (default: every 600 s)] [--window 240] [--search 30]
"""
from __future__ import annotations

import argparse
import re
import struct
import subprocess
import sys
from pathlib import Path

import av
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mrs_export import records  # noqa: E402

BROADCASTER = re.compile(rb"(....)\x24\x00\x00\x00Prefabs/VoiceObject/MusicBroadcaster", re.S)
RATE = 8000  # Hz the envelopes are computed at
HOP = 80  # samples per envelope step: 10 ms


def broadcaster_audio(segments: list[Path], start_s: float, end_s: float) -> tuple[float, np.ndarray]:
    """-> (timeline seconds of the first sample, mono RATE Hz samples) for [start_s, end_s]."""
    ids, packets = set(), {}
    for seg in segments:
        data = seg.read_bytes()
        ids |= {struct.unpack("<I", m.group(1))[0] & 0xFFFF for m in BROADCASTER.finditer(data)}
        for t, pt, body in records(data)[1]:
            if pt != 18 or not start_s * 1000 <= t <= end_s * 1000 or len(body) < 40:
                continue
            if struct.unpack_from("<H", body, 7)[0] not in ids:
                continue
            h = body[17:17 + struct.unpack_from("<I", body, 13)[0]]
            w = h[7]
            p = 8 + w
            if not 1 <= w <= 4 or h[p + 6] != 0x47:
                continue
            seq = int.from_bytes(h[8:p], "little")
            packets.setdefault(seq, (t, h[p + 10:] if h[p + 7] == 0x74 else h[p + 9:]))
    if not packets:
        raise SystemExit(f"no MusicBroadcaster audio between {start_s} and {end_s} s")
    seqs = sorted(packets)
    s0 = seqs[0]
    # timeline ms = a * (seq - s0) + b: the packets are 20 ms apart; b is the first one's time
    b = np.polyfit(np.array(seqs) - s0, [packets[s][0] for s in seqs], 1)[1]
    codec = av.CodecContext.create("libopus", "r")
    codec.sample_rate, codec.layout = 48000, "stereo"
    out = np.zeros((seqs[-1] - s0 + 1) * 960, np.float32)
    for s in seqs:
        try:
            for fr in codec.decode(av.Packet(packets[s][1])):
                x = fr.to_ndarray().astype(np.float32).reshape(-1, 2).mean(1)
                i = (s - s0) * 960
                out[i:i + len(x)] = x[:len(out) - i]
        except av.error.InvalidDataError:
            pass
    return b / 1000, out[::48000 // RATE]


def video_audio(path: Path, start_s: float, dur_s: float) -> np.ndarray:
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{max(0.0, start_s)}", "-t", f"{dur_s}", "-i", str(path),
                          "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, "<i2").astype(np.float32)


def envelope(x: np.ndarray) -> np.ndarray:
    e = np.abs(x[:len(x) // HOP * HOP]).reshape(-1, HOP).mean(1)
    return (e - e.mean()) / (e.std() or 1)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mrs_dir", type=Path)
    ap.add_argument("audio", type=Path, help="the archive video's audio (e.g. the live's audio.m4a)")
    ap.add_argument("--probes", default="", help="timeline seconds to measure at (default: every 600 s)")
    ap.add_argument("--window", type=float, default=240.0, help="seconds of recording audio per probe")
    ap.add_argument("--search", type=float, default=30.0, help="max |video - timeline| offset, seconds")
    a = ap.parse_args()

    segments = sorted(a.mrs_dir.glob("segment_*.ias"))
    pairs = []
    probes = ([float(x) for x in a.probes.split(",")] if a.probes
              else [float(t) for t in range(300, 10 * len(segments) - 150, 600)])
    def measure(probe: float, search: float) -> tuple[float, float]:
        lo, hi = probe - a.window / 2, probe + a.window / 2
        segs = [s for s in segments if lo - 10 <= 10 * (int(s.stem.rsplit("_", 1)[1]) - 1) <= hi + 10]
        t0, mrs = broadcaster_audio(segs or segments, lo, hi)
        vid_t0 = t0 - search
        em = envelope(mrs)
        ev = envelope(video_audio(a.audio, vid_t0, len(mrs) / RATE + 2 * search))
        n = 1 << int(np.ceil(np.log2(len(em) + len(ev))))
        c = np.fft.irfft(np.fft.rfft(ev, n) * np.conj(np.fft.rfft(em, n)), n)
        lag = int(np.argmax(c))
        lag = lag if lag < n // 2 else lag - n
        return max(0.0, vid_t0) + lag * HOP / RATE - t0, c.max() / len(em)

    # Some archive videos are cut minutes after the recording starts (AUTUMN LINKED CARNIVAL: 539 s),
    # so unless at least two probes agree within --search, look again over 15 minutes (a lone weak
    # match there can be a false one: 103期3月度 gave -122 s at peak 0.54, the real offset is -515.5 s).
    for search in (a.search, 900.0):
        pairs = []
        for probe in probes:
            offset, peak = measure(probe, search)
            ok = peak >= 0.5
            print(f"timeline {probe:7.1f} s: video - timeline = {offset:+.3f} s (peak {peak:.2f}){'' if ok else '  dropped'}")
            if ok:
                pairs.append((probe, offset))
        # keep the largest group of probes that agree within 1 s (a weak false match can pass 0.5)
        groups = [[p for p in pairs if abs(p[1] - q[1]) < 1.0] for q in pairs]
        pairs = max(groups, key=len) if groups else []
        if len(pairs) >= 2:
            break
    if not pairs:
        sys.exit("no probe correlated with the video's audio (peak >= 0.5): sync it by hand")
    if len(pairs) < 2:
        print(f"warning: only one probe matched; the offset isn't cross-checked", file=sys.stderr)
    print("--sync " + ",".join(f"{t:g}:{o:.3f}" for t, o in pairs))


if __name__ == "__main__":
    main()
