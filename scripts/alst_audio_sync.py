#!/usr/bin/env python3
"""Measure where an ALST recording's archive video starts, for alst_export.py --video-offset.

A recording starts when the archive's room opens (the archive list's live_start_time), but the
archive video of a With×MEETS starts when the stream went on air, about 540 s later (the archive
details' unixtime_live_rec_started, whole seconds); the concerts' videos start with the recording.
The recording carries the program audio: Prefabs/VoiceObject/MusicBroadcaster's SyncMusicReceive
.ReceiverVoiceData (RpcId 0, 50 updates a second), a MemoryPack VoicePacket (5.1.0 dump.cs): member
count 7, ushort CmpVersion, uint IndexOfSequence, int SamplingRate (48000), byte Channels (2), int
SyncCounter, double SendTimeSec (the sender's clock), byte[] VoiceData (i32 length + a 20 ms Opus frame). This places it on the record clock (seconds since
--live-start, the send-time offset calibrated like alst_export.py's motion clock), cross-correlates
its 10 ms loudness envelope with the video's audio around each probe, and prints the offset per
probe and the --video-offset argument (record time - video time). Probes whose correlation peak is
weak (< 0.5) are dropped.

Usage (needs PyAV and numpy, and ffmpeg on PATH):
  uv run --with av --with numpy python -I scripts/alst_audio_sync.py <alst dir> <audio.m4a> \
      --live-start 2025-09-11T11:20:00.461Z [--probes 900,1400,1900 (default: every 500 s)] [--search 900]
"""
from __future__ import annotations

import argparse
import datetime
import statistics
import struct
import sys
from pathlib import Path

import av
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import alst_decode as A  # noqa: E402
from alst_export import playlist_segments  # noqa: E402
from mrs_audio_sync import HOP, RATE, envelope, video_audio  # noqa: E402

SAMPLE_RATE = 48000
VOICE_PACKET = struct.Struct("<BHIiBid")  # MemoryPack VoicePacket: member count, then the unmanaged fields


def broadcaster_packets(segments: list[Path], live_start_us: int) -> tuple[dict[float, bytes], float]:
    """-> ({send time: Opus frame}, send time - record time), from the MusicBroadcaster updates."""
    packets, offsets = {}, []
    for seg in segments:
        for _, rec_ts, payload in A.iter_records(seg.read_bytes()):
            for field, wt, v in A.try_message(payload) or []:
                if field != 16 or wt != 2:
                    continue
                for kind, iwt, inner in A.try_message(v) or []:
                    if kind != 129 or iwt != 2:
                        continue
                    for f, _, b in A.try_message(inner) or []:
                        if f != 10 or not isinstance(b, bytes) or len(b) < VOICE_PACKET.size + 4:
                            continue
                        members, _ver, _seq, rate, channels, _sync, sent = VOICE_PACKET.unpack_from(b)
                        if members != 7 or rate != SAMPLE_RATE or channels != 2:
                            continue  # another component's update, not a VoicePacket
                        (n,) = struct.unpack_from("<i", b, VOICE_PACKET.size)
                        packets.setdefault(round(sent, 4), b[VOICE_PACKET.size + 4:VOICE_PACKET.size + 4 + n])
                        offsets.append(sent - (rec_ts - live_start_us) / 1e6)
    if not packets:
        raise SystemExit("no MusicBroadcaster audio in the recording")
    return packets, statistics.median(offsets)


def decode(packets: dict[float, bytes], offset: float) -> tuple[float, np.ndarray]:
    """-> (record seconds of the first sample, mono RATE Hz samples)."""
    times = sorted(packets)
    t0 = times[0]
    codec = av.CodecContext.create("libopus", "r")
    codec.sample_rate, codec.layout = SAMPLE_RATE, "stereo"
    out = np.zeros(int((times[-1] - t0 + 1) * SAMPLE_RATE), np.float32)
    for t in times:
        try:
            for fr in codec.decode(av.Packet(packets[t])):
                x = fr.to_ndarray().astype(np.float32).reshape(-1, 2).mean(1)  # s16 from libopus
                i = int(round((t - t0) * SAMPLE_RATE))
                out[i:i + len(x)] = x[:len(out) - i]
        except av.error.InvalidDataError:
            pass
    return t0 - offset, out[::SAMPLE_RATE // RATE]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("alst_dir", type=Path)
    ap.add_argument("audio", type=Path, help="the archive video's audio (the live's audio.m4a)")
    ap.add_argument("--live-start", required=True, help="the archive list's live_start_time (the recording's 0)")
    ap.add_argument("--probes", default="", help="record seconds to measure at (default: every 500 s)")
    ap.add_argument("--window", type=float, default=240.0, help="seconds of recording audio per probe")
    ap.add_argument("--search", type=float, default=900.0, help="max |record - video| offset, seconds")
    a = ap.parse_args()

    live_start = datetime.datetime.fromisoformat(a.live_start.replace("Z", "+00:00"))
    segments = [s for s in playlist_segments(a.alst_dir) if s.exists() and s.stat().st_size > 0]  # a mirror may lack a few
    packets, offset = broadcaster_packets(segments, int(live_start.timestamp() * 1e6))
    t0, rec = decode(packets, offset)
    end = t0 + len(rec) / RATE
    probes = ([float(x) for x in a.probes.split(",")] if a.probes
              else [float(t) for t in range(int(t0) + 400, int(end) - 150, 500)])
    results = []
    for probe in probes:
        lo, hi = max(t0, probe - a.window / 2), min(end, probe + a.window / 2)
        em = envelope(rec[int((lo - t0) * RATE):int((hi - t0) * RATE)])
        vid_lo = max(0.0, lo - a.search)
        ev = envelope(video_audio(a.audio, vid_lo, hi - lo + 2 * a.search))
        n = 1 << int(np.ceil(np.log2(len(em) + len(ev))))
        c = np.fft.irfft(np.fft.rfft(ev, n) * np.conj(np.fft.rfft(em, n)), n)
        lag = int(np.argmax(c))
        lag = lag if lag < n // 2 else lag - n
        video_t = vid_lo + lag * HOP / RATE  # where the window [lo, hi] starts in the video
        peak = c.max() / len(em)
        ok = peak >= 0.5
        print(f"record {probe:7.1f} s: record - video = {lo - video_t:+.3f} s (peak {peak:.2f}){'' if ok else '  dropped'}")
        if ok:
            results.append(lo - video_t)
    # the largest group of probes that agree within 0.5 s (a weak false match can pass 0.5)
    groups = [[r for r in results if abs(r - q) < 0.5] for q in results]
    best = max(groups, key=len) if groups else []
    if not best:
        sys.exit("no probe correlated with the video's audio (peak >= 0.5)")
    if len(best) < 2:
        print("warning: only one probe matched; the offset isn't cross-checked", file=sys.stderr)
    print(f"--video-offset {statistics.median(best):.3f}")


if __name__ == "__main__":
    main()
