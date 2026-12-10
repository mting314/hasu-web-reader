#!/usr/bin/env python3
"""Japanese + English subtitles for With×MEETS streams in the choreo viewer, via autosub.

autosub (github.com/mting314/autosub) does the speech work; this script feeds it one stream at a
time and turns its output into live/<id>/subs.json. Per stream (work files in
.inspect-tmp/withmeets-subs/<id>/):
  1. index.json, audio.m4a and lip/ from public/assets/live/<id>/, fetched from the bucket if missing
  2. speaker_map.toml: every character on the stream (live_index.json `characters`, which includes
     members on the call without a 3D model), named as the characters themselves with no `character`
     field, so autosub doesn't frame them as voice actors appearing as themselves
  3. autosub transcribe --backend gemini --gemini-model gemini-3.8-flash (cast list and the
     hasu/withmeets profile's vocabulary in the prompt) → transcript.json. With GEMINI_API_KEY in
     autosub's .env it runs on the Gemini API (a paid key: the free tier's 20 requests a day can't do a
     batch) instead of Vertex AI; on a used-up quota or prepaid credit the batch stops starting streams,
     and a rerun resumes (finished chunks are checkpointed). On wm-20250529 Flash matched gemini-4-carbon on speech (0.80 similarity per 30 s,
     names as often right) but made up dialogue over music, which step 4 drops.
  4. who is speaking (Gemini's own labels are poor: on wm-20250529 a voice classifier trained on them
     sided with the lip sync on 77% of the lines they disagreed on). Per segment, the first of:
       a. the recording's lip sync (alst_export.py --faces: A, I, U, E, O per member at ~30 Hz, from
          each member's voice), when one member's mouth clearly moves most (LIP_MIN, LIP_RATIO);
       b. a voice classifier (sherpa-onnx CAM++ + ERes2NetV2 fingerprints, the models autosub's
          subtitling-projects use, logistic regression) trained on the segments the lip sync
          settles beyond doubt (LIP_STRICT), when it is VOICE_P sure: 99% right on held-out
          lip-settled segments of wm-20250529;
       c. the lip sync's leading member by a smaller margin (LIP_LOOSE);
       d. Gemini's label.
     Characters on the call without a 3D model get voice training lines from Gemini's labels where
     every avatar's mouth is still. Streams with no 3D member keep Gemini's labels.
     Before that, lines in 20 s stretches with almost no speech (Silero VAD) are dropped as made up,
     and a line said in unison (returned once per voice) is kept once.
     → transcript_lip.json, before format so the line grouping and the translator use the result.
  5. autosub format → translate (--llm-provider claude-cli) → postprocess → report (report.html)
  6. subs.json: {version, source, cues: [{s, e, c, ja, en, r?}]} (seconds of archive video = audio time;
     c = character id or null; r = a backchannel such as うん), and `"subs": "subs.json"` in index.json

Stages whose output exists are skipped (Gemini and the translator also resume mid-stage), so a
failed run is rerun as is; --redo <stage> reruns a stage and everything after it.

Usage (from a worktree off origin/main):
  uv run --group subs scripts/withmeets_subs.py wm-20250529 [...] | --all  [--jobs 3] [--until format]
      [--autosub ~/github/autosub] [--upload]
The claude-cli translator can't run inside a Claude Code session (its sandbox doesn't nest): run the
translate stage from a terminal. With --jobs N each stream logs to its work folder's run.log.
Uploading puts subs.json and index.json in the bucket and refreshes src/assetVersions.ts (commit it).
"""
from __future__ import annotations

import argparse
import difflib
import gzip
import json
import os
import re
import struct
import subprocess
import sys
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
BUCKET = "gs://hasu-web-reader-assets"
WORK = ROOT / ".inspect-tmp" / "withmeets-subs"
STAGES = ["transcribe", "lip", "format", "translate", "postprocess", "report", "subs"]

# Cost guard for transcription. Prices per 1M tokens: Gemini 3.8 Flash on the Gemini API's paid tier
# (December 2026 promo; $1.50 / $7.50 from 2027-01-01). Flash used 136k input and 77k output tokens
# per audio hour on the Vertex tests (wm-20250529, wm-20251115): $0.39 per hour.
PRICE_IN, PRICE_OUT = 0.75, 3.75
EXPECTED_PER_HOUR = 0.39
COST_LOG = WORK / "costs.jsonl"

# Character id → (English name, colour). Colours as src/live/memberColors.ts; Sachi has none there.
CHARACTERS = {
    1011: ("Sachi Ogami", "#c8a0d8"),
    1021: ("Kozue Otomune", "#68be8d"),
    1022: ("Tsuzuri Yugiri", "#ba2636"),
    1023: ("Megumi Fujishima", "#e5a1c3"),
    1031: ("Kaho Hinoshita", "#f8b500"),
    1032: ("Sayaka Murano", "#5383c3"),
    1033: ("Rurino Osawa", "#e7609e"),
    1041: ("Ginko Momose", "#a2d7dd"),
    1042: ("Kosuzu Kachimachi", "#fad764"),
    1043: ("Hime Anyoji", "#9d8de2"),
    1051: ("Izumi Katsuragi", "#1ebecd"),
    1052: ("Ceras Yanagida Lilienfeld", "#f08a5d"),
}

# Speaker attribution. A member's lip activity over a segment is her mean mouth opening (strongest
# vowel) divided by her own 90th percentile over the stream, since members' lip sync runs at different
# levels. (min, ratio): the top member takes the segment when she reaches min and beats the runner-up
# by ratio. Measured on wm-20250529 against the voice classifier: (0.25, 1.5) covers 62% of segments
# at 96% agreement, (0.15, 1.2) 82% at 91%.
LIP_HZ = 30
LIP_MIN, LIP_RATIO = 0.25, 1.5
LIP_STRICT = (0.4, 2.5)  # voice training labels
LIP_LOOSE = (0.15, 1.2)
LIP_SILENT = 0.2
LIP_NORM_FLOOR = 0.1  # mouth opening (0-1) a member's 90th percentile is never taken below  # every avatar below this: someone without one may be talking
VOICE_P = 0.7
VOICE_MIN_SECONDS = 1.0  # fingerprints of shorter lines are unreliable (57% vs 94%, voice_speaker_check.py)
VOICE_MODELS = ["3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
                "3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx"]
VOICE_MODEL_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/"
# Silero VAD (sherpa-onnx): a segment is dropped when the 20 s around it hold under NO_SPEECH_MIN speech.
# Gemini 3.8 Flash wrote 2.5 minutes of dialogue nobody spoke over wm-20250529's waiting music (wrong
# honorifics, a sign-off as AFTER began); all 39 of those lines sat in stretches with no speech at all.
VAD_MODEL = "silero_vad.onnx"
VAD_MODEL_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx"
NO_SPEECH_PAD = 10.0
NO_SPEECH_MIN = 0.15
# Streams nobody appears in 3D in have no lip sync. Their speakers come from a voice bank: the lines
# the lip sync settles beyond doubt in every other stream (LIP_STRICT, >= VOICE_MIN_SECONDS), at most
# VOICE_BANK_CAP per member per stream. Leave-one-stream-out on 53 streams with avatars it named 96%
# of held-out lip-settled lines (98% at p >= 0.7; 98% with 2 members, 92% with 4 or more), where
# Gemini's labels agreed with it on 39-88% of the avatar-less streams' lines.
VOICE_BANK = WORK / "voice_bank.npz"
VOICE_BANK_CAP = 150
VOICE_MODEL_DIRS = [Path.home() / "github/autosub/subtitling-projects/.cache/voice_models", ROOT / ".inspect-tmp/voice_models"]


class CostGuard(Exception):
    """Transcription costs more than expected or would pass the budget: stop the batch."""


class DailyQuota(Exception):
    """The Gemini API key's requests-per-day cap (or its prepaid credit) is used up: stop starting
    streams; rerun once it resets."""


def run(cmd: list, log: Path | None = None, **kw) -> subprocess.CompletedProcess:
    """Run a command, echoing it (into `log` when given). autosub runs from its checkout: it finds
    profiles/ and .env there."""
    line = "+ " + " ".join(str(c) for c in cmd)
    if log is None:
        print(line, flush=True)
        return subprocess.run([str(c) for c in cmd], check=True, **kw)
    with log.open("a") as out:
        out.write(line + "\n")
        out.flush()
        start = out.tell()
        r = subprocess.run([str(c) for c in cmd], stdout=out, stderr=subprocess.STDOUT, **kw)
    if r.returncode:
        with log.open("rb") as f:  # only this command's output: the log keeps earlier runs too
            f.seek(start)
            tail = f.read().decode(errors="replace")[-4000:]
        if "daily request quota" in tail or "prepaid credit" in tail:
            raise DailyQuota()
        raise subprocess.CalledProcessError(r.returncode, cmd)
    return r


def fetch(live_id: str, live_dir: Path) -> None:
    """index.json, audio.m4a and lip/ from the bucket, for whatever isn't cached locally."""
    live_dir.mkdir(parents=True, exist_ok=True)
    for name in ("index.json", "audio.m4a"):
        if not (live_dir / name).exists():
            run(["gcloud", "storage", "cp", f"{BUCKET}/live/{live_id}/{name}", live_dir / name])
    index = json.loads((live_dir / "index.json").read_text())
    if index.get("members") and not (live_dir / "lip").exists():
        run(["gcloud", "storage", "cp", "-r", f"{BUCKET}/live/{live_id}/lip", live_dir])


def characters(live_id: str) -> list[int]:
    """Everyone on the stream: live_index.json's `characters` (3D members and voice-only guests)."""
    lives = json.loads((ROOT / "public/data/live_index.json").read_text())["lives"]
    for live in lives:
        if (live.get("viewer") or {}).get("id") == live_id:
            return list(live["characters"])
    raise SystemExit(f"{live_id} isn't in public/data/live_index.json")


def write_speaker_map(cids: list[int], path: Path) -> None:
    lines = []
    for slot, cid in enumerate(cids, 1):
        name, color = CHARACTERS[cid]
        lines += [f'[speakers."{name}"]', f'name = "{name}"', f'color = "{color}"', f"slot = {slot}", ""]
    path.write_text("\n".join(lines))


def read_lip(live_dir: Path) -> dict[int, tuple[np.ndarray, np.ndarray]]:
    """lip/chunk_NNNN.bin (alst_export.py write_faces) → {character id: (times, mouth A..Close 0–1)}."""
    parts: dict[int, list] = {}
    for f in sorted((live_dir / "lip").glob("chunk_*.bin")):
        b = f.read_bytes()
        if b[:4] != b"LLL1":
            raise ValueError(f"{f}: not a lip chunk")
        _, members = struct.unpack_from("<HH", b, 4)
        o = 8
        for _ in range(members):
            cid, _, n = struct.unpack_from("<HHI", b, o)
            o += 8
            t = np.frombuffer(b, "<f4", n, o)
            o += 4 * n
            m = np.frombuffer(b, "u1", n * 6, o).reshape(n, 6) / 255.0
            o = (o + 6 * n + 3) & ~3
            parts.setdefault(cid, []).append((t, m))
    out = {}
    for cid, chunks in parts.items():
        t = np.concatenate([c[0] for c in chunks])
        m = np.concatenate([c[1] for c in chunks])
        order = np.argsort(t, kind="stable")
        out[cid] = (t[order], m[order])
    return out


def lip_activity(lip: dict, duration: float) -> dict[int, np.ndarray]:
    """Per member, mouth opening on a LIP_HZ grid, normalised by her 90th percentile over the frames she
    has data for (floored at LIP_NORM_FLOOR, so a member who barely talks doesn't have her lip noise
    blown up to look like speech)."""
    grid = np.arange(int(duration * LIP_HZ) + 1) / LIP_HZ
    act = {}
    for cid, (t, m) in lip.items():
        mouth = m[:, :5].max(1)
        a = np.interp(grid, t, mouth, left=0, right=0)
        act[cid] = a / max(float(np.percentile(mouth, 90)), LIP_NORM_FLOOR)
    return act


def lip_pick(scores: dict[str, float], mn: float, ratio: float) -> str | None:
    ranked = sorted(((v, k) for k, v in scores.items()), reverse=True)
    if not ranked:
        return None
    best, name = ranked[0]
    second = ranked[1][0] if len(ranked) > 1 else 0.0
    return name if best >= mn and best >= ratio * second else None


def voice_models() -> list[Path]:
    for d in VOICE_MODEL_DIRS:
        if all((d / m).exists() for m in VOICE_MODELS):
            return [d / m for m in VOICE_MODELS]
    d = VOICE_MODEL_DIRS[-1]
    d.mkdir(parents=True, exist_ok=True)
    for m in VOICE_MODELS:
        if not (d / m).exists():
            run(["curl", "-L", "--fail", "-o", d / m, VOICE_MODEL_URL + m])
    return [d / m for m in VOICE_MODELS]


def fingerprints(audio: Path, spans: list[tuple[float, float]], cache: Path) -> np.ndarray:
    """Unit voice embeddings (both models concatenated) per span, cached by span."""
    import sherpa_onnx

    sr = 16000
    store = dict(np.load(cache)) if cache.exists() else {}
    keys = [f"{a:.2f}|{b:.2f}" for a, b in spans]
    missing = list({k: sp for k, sp in zip(keys, spans) if k not in store}.items())
    if missing:
        print(f"fingerprinting {len(missing)} segments …", flush=True)
        pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", str(audio), "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                             capture_output=True, check=True).stdout
        x = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
        parts: dict[str, list] = {k: [] for k, _ in missing}
        for model in voice_models():
            ext = sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(model), num_threads=4))
            for k, (a, b) in missing:
                st = ext.create_stream()
                st.accept_waveform(sr, x[int(a * sr):int(b * sr)])
                st.input_finished()
                v = np.array(ext.compute(st), dtype=np.float32)
                parts[k].append(v / np.linalg.norm(v))
        store.update({k: np.concatenate(v) for k, v in parts.items()})
        np.savez(cache, **store)
    return np.stack([store[k] for k in keys])


def speech_mask(audio: Path, cache: Path) -> np.ndarray:
    """Silero VAD over the stream: True per 10 ms frame with speech (cached)."""
    if cache.exists():
        return np.load(cache)
    import sherpa_onnx

    model = next((d / VAD_MODEL for d in VOICE_MODEL_DIRS if (d / VAD_MODEL).exists()), None)
    if model is None:
        model = VOICE_MODEL_DIRS[-1] / VAD_MODEL
        model.parent.mkdir(parents=True, exist_ok=True)
        run(["curl", "-L", "--fail", "-o", model, VAD_MODEL_URL])
    sr = 16000
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", str(audio), "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
                         capture_output=True, check=True).stdout
    x = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(model)
    cfg.silero_vad.threshold = 0.5
    cfg.silero_vad.min_silence_duration = 0.25
    cfg.silero_vad.min_speech_duration = 0.25
    cfg.sample_rate = sr
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=60)
    speech = np.zeros(len(x) // 160 + 1, bool)

    def drain() -> None:
        while not vad.empty():
            seg = vad.front
            speech[seg.start // 160:(seg.start + len(seg.samples)) // 160] = True
            vad.pop()

    w = cfg.silero_vad.window_size
    for i in range(0, len(x) - w, w):
        vad.accept_waveform(x[i:i + w])
        drain()
    vad.flush()
    drain()
    np.save(cache, speech)
    return speech


def build_voice_bank() -> Path:
    """VOICE_BANK from every stream with 3D members whose speakers step already ran."""
    index = json.loads((ROOT / "public/data/live_index.json").read_text())["lives"]
    ids = [v["id"] for v in (x.get("viewer") for x in index) if v and v["id"].startswith("wm-")]
    X, y, src = [], [], []
    for sid in ids:
        work = WORK / sid
        stats, emb_path = work / "speakers.json", work / "voice_embeddings.npz"
        if not stats.exists() or json.loads(stats.read_text()).get("note") or not emb_path.exists():
            continue
        emb = np.load(emb_path)
        per: dict[str, int] = {}
        for seg in json.loads((work / "transcript_lip.json").read_text())["segments"]:
            if seg["end_time"] - seg["start_time"] < VOICE_MIN_SECONDS or not seg.get("lip"):
                continue
            name = lip_pick(seg["lip"], *LIP_STRICT)
            key = f'{seg["start_time"]:.2f}|{seg["end_time"]:.2f}'
            if name and key in emb.files and per.get(name, 0) < VOICE_BANK_CAP:
                per[name] = per.get(name, 0) + 1
                X.append(emb[key])
                y.append(name)
                src.append(sid)
    np.savez(VOICE_BANK, X=np.array(X), y=np.array(y), src=np.array(src))
    print(f"voice bank: {len(y)} lines from {len(set(src))} streams", flush=True)
    return VOICE_BANK


def bank_labels(live_id: str, cids: list[int], segs: list[dict], audio: Path, work: Path) -> dict[str, tuple[str, float]]:
    """Speaker and confidence per >= VOICE_MIN_SECONDS segment ("start|end") from the voice bank, trained
    on the stream's cast in the other streams; also saved to voice_bank_labels.json."""
    from sklearn.linear_model import LogisticRegression

    bank = np.load(VOICE_BANK)
    cast = [CHARACTERS[c][0] for c in cids]
    use = np.isin(bank["y"], cast) & (bank["src"] != live_id)
    if len(set(bank["y"][use])) < 2:
        return {}
    long = [seg for seg in segs if seg["end_time"] - seg["start_time"] >= VOICE_MIN_SECONDS]
    if not long:
        return {}
    E = fingerprints(audio, [(seg["start_time"], seg["end_time"]) for seg in long], work / "voice_embeddings.npz")
    clf = LogisticRegression(max_iter=3000, class_weight="balanced").fit(bank["X"][use], bank["y"][use])
    P = clf.predict_proba(E)
    labels = {f'{seg["start_time"]:.2f}|{seg["end_time"]:.2f}': (str(clf.classes_[p.argmax()]), round(float(p.max()), 3))
              for seg, p in zip(long, P)}
    (work / "voice_bank_labels.json").write_text(json.dumps(labels, ensure_ascii=False))
    return labels


def attribute(transcript: Path, out: Path, live_dir: Path, cids: list[int], work: Path) -> dict:
    """Speaker per transcript segment (lip sync, then voice, then Gemini); returns how each was decided."""
    doc = json.loads(transcript.read_text())
    segs = doc["segments"]
    stats: dict = {"segments": len(segs), "by": {}, "agree_gemini": 0, "examples": []}
    # write_subs relabels from these: only a fresh voice-bank run below may leave them
    (work / "voice_bank_labels.json").unlink(missing_ok=True)
    # lines in long stretches without speech (waiting music) are made up
    speech = speech_mask(live_dir / "audio.m4a", work / "speech.npy")
    heard, dropped = [], []
    for seg in segs:
        a = max(0, int((seg["start_time"] - NO_SPEECH_PAD) * 100))
        b = int((seg["end_time"] + NO_SPEECH_PAD) * 100)
        (heard if speech[a:b].mean() >= NO_SPEECH_MIN else dropped).append(seg)
    stats["no_speech_dropped"] = len(dropped)
    stats["no_speech_examples"] = [f'{s["start_time"]:.1f} {s["text"][:30]}' for s in dropped[:40]]
    segs = heard
    # a line said in unison comes back once per voice: keep one (the first)
    kept = []
    for seg in sorted(segs, key=lambda s: s["start_time"]):
        same = [k for k in kept[-6:] if k["text"] == seg["text"]
                and min(k["end_time"], seg["end_time"]) - max(k["start_time"], seg["start_time"])
                >= 0.5 * min(k["end_time"] - k["start_time"], seg["end_time"] - seg["start_time"])]
        if same:
            same[0]["end_time"] = max(same[0]["end_time"], seg["end_time"])
            continue
        kept.append(seg)
    stats["unison_dropped"] = len(segs) - len(kept)
    stats["segments"] = len(kept)
    doc["segments"] = segs = kept
    index = json.loads((live_dir / "index.json").read_text())
    if not segs or not index.get("members") or not (live_dir / "lip").exists():
        stats["note"] = "no 3D members: Gemini's labels kept"
        names = [CHARACTERS[c][0] for c in cids]
        if len(names) == 1:
            for seg in segs:
                seg["speaker"] = names[0]
            stats["note"] = "no 3D members, one speaker"
        elif VOICE_BANK.exists():
            labels = bank_labels(live_dir.name, cids, segs, live_dir / "audio.m4a", work)
            for seg in segs:
                name, p = labels.get(f'{seg["start_time"]:.2f}|{seg["end_time"]:.2f}', (None, 0.0))
                by = "voice-bank" if name and p >= VOICE_P else "gemini"
                stats["by"][by] = stats["by"].get(by, 0) + 1
                if by == "voice-bank" and name != seg.get("speaker"):
                    seg["gemini_speaker"] = seg.get("speaker")
                    seg["speaker"] = name
            stats["note"] = "no 3D members: voice bank"
        for seg in segs:
            for wd in seg.get("words") or []:
                wd["speaker"] = seg.get("speaker")
        doc["words"] = [wd for seg in segs for wd in seg.get("words") or []]
        out.write_text(json.dumps(doc, ensure_ascii=False))
        return stats
    act = lip_activity(read_lip(live_dir), max(s["end_time"] for s in segs) + 1)
    name_of = {cid: CHARACTERS[cid][0] for cid in cids}
    avatars = {name_of[c] for c in act if c in name_of}
    for seg in segs:
        a = int(seg["start_time"] * LIP_HZ)
        b = max(int(seg["end_time"] * LIP_HZ), a + 1)
        seg["lip"] = {name_of[c]: round(float(v[a:b].mean()), 3) for c, v in act.items() if c in name_of}

    # voice classifier, trained on lip-settled segments (+ Gemini's voice-only characters)
    long = [i for i, s in enumerate(segs) if s["end_time"] - s["start_time"] >= VOICE_MIN_SECONDS]
    train = {}
    for i in long:
        s = segs[i]
        name = lip_pick(s["lip"], *LIP_STRICT)
        if name is None and s.get("speaker") in set(name_of.values()) - avatars and max(s["lip"].values(), default=0.0) < LIP_SILENT:
            name = s["speaker"]
        if name:
            train[i] = name
    voice: dict[int, tuple[str, float]] = {}
    if len(train) >= 30 and len(set(train.values())) >= 2:
        from sklearn.linear_model import LogisticRegression

        X = fingerprints(live_dir / "audio.m4a", [(segs[i]["start_time"], segs[i]["end_time"]) for i in long],
                         work / "voice_embeddings.npz")
        row = {i: r for r, i in enumerate(long)}
        clf = LogisticRegression(max_iter=3000, class_weight="balanced")
        clf.fit(X[[row[i] for i in train]], [train[i] for i in train])
        P = clf.predict_proba(X)
        for i in long:
            p = P[row[i]]
            voice[i] = (str(clf.classes_[p.argmax()]), float(p.max()))
        stats["voice_trained_on"] = {n: list(train.values()).count(n) for n in sorted(set(train.values()))}

    # One voice can't say two things at once: longest first, a segment that mostly overlaps one already
    # decided ("うんうん" under someone's sentence, crosstalk) is decided without that speaker, whose
    # mouth is moving there for her own line.
    order = sorted(range(len(segs)), key=lambda i: segs[i]["start_time"] - segs[i]["end_time"])
    decided: list[int] = []
    for i in order:
        seg = segs[i]
        gemini = seg.get("speaker")
        a, b = seg["start_time"], seg["end_time"]
        busy = {segs[j]["speaker"] for j in decided
                if min(b, segs[j]["end_time"]) - max(a, segs[j]["start_time"]) >= 0.5 * (b - a)}
        lip = {k: v for k, v in seg["lip"].items() if k not in busy}
        v_name = voice[i][0] if i in voice and voice[i][1] >= VOICE_P else None
        others = sorted(((v, k) for k, v in lip.items()), reverse=True)
        picks = [("lip", lip_pick(lip, LIP_MIN, LIP_RATIO)),
                 ("voice", v_name if v_name not in busy else None),
                 ("lip-loose", lip_pick(lip, *LIP_LOOSE)),
                 ("gemini", gemini if gemini not in busy else None),
                 ("lip-other", others[0][1] if others else None)]
        by, name = next(((k, v) for k, v in picks if v), ("gemini", gemini))
        decided.append(i)
        stats["by"][by] = stats["by"].get(by, 0) + 1
        seg["speaker_by"] = by
        if name == gemini:
            stats["agree_gemini"] += 1
            continue
        if len(stats["examples"]) < 25:
            stats["examples"].append(f'{seg["start_time"]:7.1f} {gemini} → {name} ({by}): {seg["text"][:40]}')
        seg["gemini_speaker"] = gemini
        seg["speaker"] = name
        for w in seg.get("words") or []:
            w["speaker"] = name
    doc["words"] = [w for seg in segs for w in seg.get("words") or []]
    out.write_text(json.dumps(doc, ensure_ascii=False))
    return stats


# Backchannels (うん, はい, うーん …): a third of all cues. Marked "r" in subs.json so the viewer can drop
# the ones that play under someone else's line; on their own they're often an answer and stay.
BACKCHANNEL = re.compile(r"(うん|ううん|ん|はい|ええ|ああ|あ|へえ|へ|ふん|ふふ|ほう|お|おお|わあ|あは|は|ね|そう)+")


# Official English song titles (llernote) and spellings Gemini writes by sound (data_cache, committed).
SONG_TITLES = ROOT / "data_cache/hasu_song_titles.json"
_songs: list[tuple[str, str, bool]] | None = None
_heard: dict[str, str] = {}


def _norm(t: str) -> str:
    return unicodedata.normalize("NFKC", t).lower().replace(" ", "").replace("\u3000", "")


def _loose(t: str) -> str:
    """For finding a title in the Japanese: also ignore ! ? and ・ (ファンファーレ！ is ファンファーレ！！！, 全方位キュン is 全方位キュン♡)."""
    return re.sub(r"[!?・･.,~〜♡♥★☆]", "", _norm(t))


def song_keys() -> list[tuple[str, str, bool]]:
    """(normalised Japanese title or misheard spelling, official English, is a mishearing), longest first."""
    global _songs
    if _songs is None:
        d = json.loads(SONG_TITLES.read_text())
        _heard.update(d["asr_spellings"])
        keys = [(_loose(k), v, False) for k, v in d["titles"].items()]
        keys += [(_loose(k), d["titles"][jp], True) for k, jp in d["asr_spellings"].items()]
        _songs = sorted((k for k in keys if len(k[0]) >= 3), key=lambda k: -len(k[0]))
    return _songs


def fix_song_title_ja(ja: str) -> str:
    """Put the official Japanese title in place of a known mishearing (アイズミー -> アイドゥーミー！)."""
    song_keys()
    for heard, jp in _heard.items():
        ja = ja.replace(heard, jp)
    return ja


def fix_song_title(ja: str, en: str) -> str:
    """When the Japanese names a song and the English doesn't use its official title, replace the quoted
    title closest to it ("Aimai Mayday," -> "I My Mayday,"). Only for a title in 『』/「」 in the Japanese,
    a known mishearing, or an English quote that is plainly the title garbled ("Hajimari no Haoto"): plain
    words that happen to be a title (ドドド, a drumroll, is "Do! Do! Do!") mustn't overwrite whatever the
    English quotes. Lines without a quoted title are left alone."""
    nja = _loose(ja)
    hit = next(((k, v, heard) for k, v, heard in song_keys() if k in nja), None)
    if hit is None:
        return en
    key, official, heard = hit
    quoted = re.search(r"[『「][^』」]*" + re.escape(key) + r"[^』」]*[』」]", nja)
    if _norm(official) in _norm(en):
        return en
    # the text between every two neighbouring quote marks (a line can open with a stray one)
    marks = [i for i, ch in enumerate(en) if ch == '"']
    spans = [(a + 1, b) for a, b in zip(marks, marks[1:]) if 2 <= b - a - 1 <= 60]
    if not spans:
        return en
    score = lambda sp: difflib.SequenceMatcher(None, _norm(en[sp[0]:sp[1]]), _norm(official)).ratio()
    a, b = max(spans, key=score)
    # without 『』 or a known mishearing, only an English quote that is plainly a garbled form of the title
    if not (heard or quoted) and score((a, b)) < 0.55:
        return en
    # several quotes: the one like the title; a lone one from a mishearing is the title however it's spelled
    if score((a, b)) < (0.25 if heard and len(spans) == 1 else 0.35 if len(spans) > 1 else 0.2):
        return en
    trail = re.search(r"[,.]*$", en[a:b]).group(0)
    return en[:a] + official + trail + en[b:]


def is_backchannel(ja: str) -> bool:
    return bool(BACKCHANNEL.fullmatch(re.sub(r"[、。！？!?ー〜…\s]", "", ja)))


def speaker_for(cue: dict, segs: list[tuple[float, float, str]]) -> str | None:
    """The speaker of the labelled segment that is the same line as the cue (overlap at least half their
    combined span). A short line inside someone else's longer one has no fingerprint of its
    own and keeps its speaker: it's usually another member reacting."""
    best, best_iou = None, 0.5
    for a, b, name in segs:
        inter = min(cue["end_time"], b) - max(cue["start_time"], a)
        if inter <= 0:
            continue
        iou = inter / (max(cue["end_time"], b) - min(cue["start_time"], a))
        if iou >= best_iou:
            best, best_iou = name, iou
    return best


def write_subs(postprocessed: Path, out: Path, cids: list[int], source: dict, work: Path | None = None) -> int:
    doc = json.loads(postprocessed.read_text())
    cid_of = {CHARACTERS[c][0]: c for c in cids}
    # a lip stage redone after formatting changed speakers without retranslating: take cue speakers from
    # its segments, then from the voice-bank labels (streams translated before those existed). Only then:
    # crosstalk and repeated backchannels make the match ambiguous for ~0.2% of cues.
    attributed: dict[str, list[tuple[float, float, str]]] = {}
    lip, formatted = (work / "transcript_lip.json", work / "formatted.json") if work is not None else (None, None)
    if lip and lip.exists() and formatted.exists() and lip.stat().st_mtime > formatted.stat().st_mtime:
        for seg in json.loads(lip.read_text())["segments"]:
            if seg.get("speaker"):
                attributed.setdefault(_norm(seg.get("text", "")), []).append((seg["start_time"], seg["end_time"], seg["speaker"]))
    every = [x for v in attributed.values() for x in v]
    labelled: list[tuple[float, float, str]] = []
    if work is not None and (work / "voice_bank_labels.json").exists():
        for key, label in json.loads((work / "voice_bank_labels.json").read_text()).items():
            name, p = (label["speaker"], label["p"]) if isinstance(label, dict) else label
            if p >= VOICE_P:
                a, b = key.split("|")
                labelled.append((float(a), float(b), name))
    cues = []
    for cue in doc["cues"]:
        if attributed:  # the segment with the cue's words (crosstalk overlaps several), else the nearest
            cue["speaker"] = (speaker_for(cue, attributed.get(_norm(cue.get("source_text") or ""), []))
                              or speaker_for(cue, every) or cue.get("speaker"))
        if labelled:
            cue["speaker"] = speaker_for(cue, labelled) or cue.get("speaker")
        ja = (cue.get("source_text") or "").strip()
        en = (cue.get("final_text") or cue.get("translated_text") or "").strip()
        if not ja and not en:
            continue
        en = fix_song_title(ja, en)
        ja = fix_song_title_ja(ja)
        item = {"s": round(cue["start_time"], 2), "e": round(cue["end_time"], 2),
                "c": cid_of.get(cue.get("speaker")), "ja": ja, "en": en.replace("\\N", "\n")}
        if is_backchannel(ja):
            item["r"] = True
        cues.append(item)
    cues.sort(key=lambda c: (c["s"], c["e"]))
    out.write_text(json.dumps({"version": 1, "source": source, "cues": cues}, ensure_ascii=False, separators=(",", ":")))
    return len(cues)


_cost_lock = threading.Lock()
BATCH_START = time.time()  # the cost guard counts this run's transcriptions, not the log's whole history


def logged_costs() -> list[dict]:
    if not COST_LOG.exists():
        return []
    return [json.loads(line) for line in COST_LOG.read_text().splitlines() if line.strip()]


def account(live_id: str, transcript: Path, live_dir: Path, a: argparse.Namespace) -> None:
    """Price a fresh transcription from the tokens Gemini reported, log it, and stop the batch when the
    streams so far cost over a.max_ratio times the estimate per audio hour (after a.check_after of
    them) or the total reaches a.budget."""
    usage = (json.loads(transcript.read_text()).get("metadata") or {}).get("usage") or {}
    hours = float(json.loads((live_dir / "index.json").read_text()).get("duration") or 0) / 3600
    # chunks loaded from older checkpoints carry no token counts: price only the share that was billed
    # (chunks are ~60 s, so a stream has about duration/60 of them)
    if usage.get("uncounted_chunks"):
        hours *= max(0.1, 1 - usage["uncounted_chunks"] / max(1.0, hours * 60))
    cost = (usage.get("prompt", 0) * a.price_in + (usage.get("output", 0) + usage.get("thoughts", 0)) * a.price_out) / 1e6
    with _cost_lock:
        entry = {"live": live_id, "model": a.gemini_model, "hours": round(hours, 3), "usd": round(cost, 4),
                 "at": round(time.time()), **usage}
        with COST_LOG.open("a") as f:
            f.write(json.dumps(entry) + "\n")
        runs = [c for c in logged_costs() if c.get("model") == a.gemini_model and c.get("at", 0) >= BATCH_START - 1]
        total = sum(c["usd"] for c in runs)
        rate = total / (sum(c["hours"] for c in runs) or 1e-9)
        note = f" ({usage['uncounted_chunks']} chunks from checkpoints not counted)" if usage.get("uncounted_chunks") else ""
        print(f"{live_id}: transcription ${cost:.3f} for {hours:.2f} h (${cost / max(hours, 1e-9):.2f}/h); "
              f"this run ${total:.2f} for {len(runs)} streams, ${rate:.2f}/h vs ${a.expected_per_hour:.2f}/h expected{note}",
              flush=True)
        if len(runs) >= a.check_after and rate > a.max_ratio * a.expected_per_hour:
            raise CostGuard(f"COST WARNING: ${rate:.2f} per audio hour over {len(runs)} streams, "
                            f"{rate / a.expected_per_hour:.1f}x the ${a.expected_per_hour:.2f} expected. Batch stopped.")
        if total >= a.budget:
            raise CostGuard(f"COST WARNING: ${total:.2f} spent reaches the ${a.budget:.2f} budget. Batch stopped.")


def process(live_id: str, a: argparse.Namespace, autosub_dir: Path, log: Path | None) -> bool:
    """Run one stream's stages; True when its subs.json exists."""
    autosub = ["uv", "run", "--project", autosub_dir, "autosub"]
    say = (lambda m: print(m, flush=True))
    live_dir = ROOT / "public/assets/live" / live_id
    work = WORK / live_id
    work.mkdir(parents=True, exist_ok=True)
    fetch(live_id, live_dir)
    cids = characters(live_id)
    smap = work / "speaker_map.toml"
    write_speaker_map(cids, smap)
    audio = live_dir / "audio.m4a"
    f = {s: work / n for s, n in [("transcribe", "transcript.json"), ("lip", "transcript_lip.json"),
                                  ("format", "formatted.json"), ("translate", "translated.json"),
                                  ("postprocess", "postprocessed.json"), ("report", "report.html"),
                                  ("subs", live_dir / "subs.json")]}
    redo = STAGES.index(a.redo) if a.redo else len(STAGES)
    for i, stage in enumerate(STAGES):
        if f[stage].exists() and i < redo:
            if stage == a.until:
                break
            continue
        if log is not None:
            say(f"{live_id}: {stage}")
        if stage == "transcribe":
            run(autosub + ["transcribe", audio, "--backend", "gemini", "--gemini-model", a.gemini_model,
                           "--profile", a.profile, "--speaker-map", smap, "--out", f["transcribe"]], log, cwd=autosub_dir)
            account(live_id, f["transcribe"], live_dir, a)
        elif stage == "lip":
            stats = attribute(f["transcribe"], f["lip"], live_dir, cids, work)
            (work / "speakers.json").write_text(json.dumps(stats, ensure_ascii=False, indent=1))
            say(f"{live_id}: {stats['segments']} segments ({stats.get('no_speech_dropped', 0)} dropped as no speech, "
                f"{stats['unison_dropped']} unison duplicates); speakers by {stats['by']} {stats.get('note', '')}")
        elif stage == "format":
            run(autosub + ["format", f["lip"], "--profile", a.profile, "--speaker-map", smap,
                           "--json-out", f["format"], "--out", work / "original.ass"], log, cwd=autosub_dir)
        elif stage == "translate":
            run(autosub + ["translate", f["format"], "--profile", a.profile, "--speaker-map", smap,
                           "--llm-provider", a.translator, "--chunk-size", "40", "--save-log",
                           "--out", f["translate"], "--ass-out", work / "translated.ass"], log, cwd=autosub_dir)
        elif stage == "postprocess":
            run(autosub + ["postprocess", f["translate"], "--profile", a.profile, "--speaker-map", smap,
                           "--out", f["postprocess"], "--ass-out", work / "final.ass"], log, cwd=autosub_dir)
        elif stage == "report":
            title = json.loads((live_dir / "index.json").read_text()).get("title", "")
            run(autosub + ["report", work / "original.ass", work / "final.ass", "--out", f["report"],
                           "--video", audio, "--title", f"{live_id} {title}"], log, cwd=autosub_dir)
        elif stage == "subs":
            tdoc = json.loads(f["transcribe"].read_text())
            source = {"asr": (tdoc.get("metadata") or {}).get("model"), "mt": a.translator, "auto": True}
            n = write_subs(f["postprocess"], f["subs"], cids, source, work)
            index_path = live_dir / "index.json"
            index = json.loads(index_path.read_text())
            if index.get("subs") != "subs.json":
                index["subs"] = "subs.json"
                index_path.write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")))
            say(f"{live_id}: wrote {n} cues to {f['subs'].relative_to(ROOT)}")
        if stage == a.until:
            break
    return f["subs"].exists()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("lives", nargs="*", help="wm-<yyyymmdd> live ids")
    ap.add_argument("--all", action="store_true", help="every With×MEETS stream the viewer plays (live_index.json)")
    ap.add_argument("--jobs", type=int, default=1, help="streams at once (each logs to its work folder's run.log)")
    ap.add_argument("--autosub", type=Path, default=Path(os.environ.get("AUTOSUB_DIR", Path.home() / "github/autosub")))
    ap.add_argument("--profile", default="hasu/withmeets")
    ap.add_argument("--gemini-model", default="gemini-3.8-flash",
                    help="transcription model; with GEMINI_API_KEY set it runs on the Gemini API (use a paid key)")
    ap.add_argument("--translator", default="claude-cli", help="autosub --llm-provider for translation")
    ap.add_argument("--price-in", type=float, default=PRICE_IN, help="USD per 1M input tokens (cost guard)")
    ap.add_argument("--price-out", type=float, default=PRICE_OUT, help="USD per 1M output + thinking tokens")
    ap.add_argument("--expected-per-hour", type=float, default=EXPECTED_PER_HOUR, help="USD per audio hour expected")
    ap.add_argument("--max-ratio", type=float, default=1.5, help="stop when the cost per hour passes this x expected")
    ap.add_argument("--check-after", type=int, default=2, help="streams transcribed before the ratio check applies")
    ap.add_argument("--budget", type=float, default=20.0, help="stop once this run has spent this much (USD) on transcription")
    ap.add_argument("--redo", choices=STAGES, help="rerun this stage and the ones after it")
    ap.add_argument("--until", choices=STAGES, default="subs", help="stop after this stage")
    ap.add_argument("--upload", action="store_true", help="upload subs.json + index.json, refresh assetVersions.ts")
    ap.add_argument("--voice-bank", action="store_true",
                    help="first rebuild the voice bank from the streams with 3D members (for the ones without)")
    a = ap.parse_args()
    if a.voice_bank:
        build_voice_bank()
    autosub_dir = a.autosub.expanduser().resolve()
    # the hasu profile's vocab ends with all 163 song titles: let Gemini see them (about +$0.07 per hour)
    os.environ.setdefault("AUTOSUB_GEMINI_VOCAB_LIMIT", "250")
    lives = list(a.lives)
    if a.all:
        index = json.loads((ROOT / "public/data/live_index.json").read_text())["lives"]
        lives += [v["id"] for v in (x.get("viewer") for x in index) if v and v["id"].startswith("wm-") and v["id"] not in lives]
    if not lives:
        ap.error("name some live ids or pass --all")

    done: list[str] = []
    failed: dict[str, str] = {}
    stop = threading.Event()

    def one(live_id: str) -> None:
        if stop.is_set():
            return
        # always logged per stream: the quota and credit stops read the command's output
        log = WORK / live_id / "run.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        try:
            if process(live_id, a, autosub_dir, log):
                done.append(live_id)
        except CostGuard as e:
            stop.set()
            failed[live_id] = str(e)
            print(f"{live_id}: {e}", flush=True)
        except DailyQuota:
            stop.set()
            failed[live_id] = "daily Gemini quota used up"
            print(f"{live_id}: daily Gemini quota used up; not starting more streams. Rerun tomorrow.", flush=True)
        except Exception as e:  # one stream's failure shouldn't stop the batch
            failed[live_id] = f"{type(e).__name__}: {e}"
            print(f"{live_id}: FAILED ({failed[live_id]})" + (f", see {log}" if log else ""), flush=True)

    if a.jobs > 1:
        with ThreadPoolExecutor(max_workers=a.jobs) as pool:
            list(pool.map(one, lives))
    else:
        for live_id in lives:
            one(live_id)
    print(f"{len(done)} of {len(lives)} streams have subs.json" + (f"; {len(failed)} failed: {failed}" if failed else ""))

    if a.upload and done:
        # index.json may have changed in the bucket since it was fetched (another export): take the
        # bucket's copy and add only "subs"
        for d in done:
            path = ROOT / "public/assets/live" / d / "index.json"
            raw = subprocess.run(["gcloud", "storage", "cat", f"{BUCKET}/live/{d}/index.json"],
                                 capture_output=True, check=True).stdout
            current = json.loads(gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw)  # stored gzip-encoded
            current["subs"] = "subs.json"
            path.write_text(json.dumps(current, ensure_ascii=False, separators=(",", ":")))
        run([ROOT / "scripts/upload_assets_gcs.sh", *[p for d in done for p in (f"live/{d}/subs.json", f"live/{d}/index.json")]])


if __name__ == "__main__":
    sys.exit(main())
