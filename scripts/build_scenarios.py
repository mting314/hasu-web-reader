#!/usr/bin/env python3
"""
ADV Script Compiler & Bilingual Translation Aligner for hasu-web-reader.

Compiles raw Link! Like! Love Live! story scripts (`story_main_<ScriptId>.txt`) into
seekable 3D scene snapshots + intra-turn choreography timelines + aligned multi-source
bilingual translations (`public/data/scenarios/<slug>.json`, e.g. 103-ep1-part1.json, and `public/data/catalog.json`).
"""

from __future__ import annotations

import copy
import difflib
import html
import json
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_CACHE_DIR = ROOT_DIR / "data_cache"
PUBLIC_DIR = ROOT_DIR / "public"
PUBLIC_ASSETS_DIR = PUBLIC_DIR / "assets"
PUBLIC_DATA_DIR = PUBLIC_DIR / "data"
HASU_DUB_DIR = Path("/Users/michaelting/github/hasu-dub")
# the game's story scripts (story_main_txt.zip, backed up to the bucket's dump/; see CLAUDE.md)
STORY_DIR = ROOT_DIR / "data-inspect" / "story_main_txt"

sys.path.insert(0, str(Path(__file__).resolve().parent))
import idolst_en  # noqa: E402
import riimuda_en  # noqa: E402
import jp_lexer  # noqa: E402

JMDICT_RELEASE_URL = (
    "https://github.com/scriptin/jmdict-simplified/releases/download/"
    "3.6.2%2B20261123231529/jmdict-eng-3.6.2%2B20261123231529.json.zip"
)
SE_DURATIONS_CACHE = DATA_CACHE_DIR / "se_durations.json"
# Some exported "ambience" cues are a single sub-second fragment (e.g. one footstep);
# looping those turns into an endless tapping sound, so only real beds loop.
MIN_LOOP_SE_SEC = 3.0


def load_lexer() -> jp_lexer.Lexer | None:
    jm_dir = DATA_CACHE_DIR / "jmdict"
    jm_json = jp_lexer.find_jmdict_json(jm_dir)
    if not jm_json:
        jm_dir.mkdir(parents=True, exist_ok=True)
        zip_path = jm_dir / "jmdict-eng.json.zip"
        try:
            print("Downloading JMdict (scriptin/jmdict-simplified)...")
            req = urllib.request.Request(JMDICT_RELEASE_URL, headers={"User-Agent": "hasu-web-reader/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                zip_path.write_bytes(resp.read())
            shutil.unpack_archive(str(zip_path), str(jm_dir))
        except Exception as e:  # noqa: BLE001
            print(f"[WARN] JMdict unavailable ({e}); Japanese word lookup will be disabled.")
            return None
        jm_json = jp_lexer.find_jmdict_json(jm_dir)
        if not jm_json:
            return None
    dictionary = jp_lexer.Dictionary(jm_json, Path(__file__).resolve().parent / "hasu_terms.json")
    zipf = jp_lexer.load_zipf_table(DATA_CACHE_DIR / "wordfreq_ja.json")
    if not zipf:
        print("[WARN] data_cache/wordfreq_ja.json missing; segmentation falls back to dictionary-only scoring.")
    return jp_lexer.Lexer(dictionary, zipf)


_se_durations: dict[str, float] | None = None


def se_duration_sec(se_id: str) -> float | None:
    """Duration of a cached SE clip (ffprobe, memoised in data_cache/se_durations.json)."""
    global _se_durations
    if _se_durations is None:
        _se_durations = json.loads(SE_DURATIONS_CACHE.read_text(encoding="utf-8")) if SE_DURATIONS_CACHE.exists() else {}
    if se_id in _se_durations:
        return _se_durations[se_id]
    local = PUBLIC_ASSETS_DIR / "sound" / "effects" / f"{se_id}.webm"
    if not local.exists() or not shutil.which("ffprobe"):
        return None
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(local)],
            capture_output=True, text=True, timeout=20, check=True,
        ).stdout.strip()
        dur = round(float(out), 3)
    except Exception:  # noqa: BLE001
        return None
    _se_durations[se_id] = dur
    SE_DURATIONS_CACHE.write_text(json.dumps(_se_durations, indent=2, sort_keys=True), encoding="utf-8")
    return dur


def is_looping_se(se_id: str) -> bool:
    if "ambience" not in se_id:
        return False
    dur = se_duration_sec(se_id)
    return dur is None or dur >= MIN_LOOP_SE_SEC

CHAR_META: dict[str, dict[str, Any]] = {
    "花帆": {"id": 1031, "en": "Kaho", "enLower": "kaho", "color": "#f8b500", "lightColor": "#fff3d1"},
    "さやか": {"id": 1032, "en": "Sayaka", "enLower": "sayaka", "color": "#5383c3", "lightColor": "#dce8f7"},
    "瑠璃乃": {"id": 1033, "en": "Rurino", "enLower": "rurino", "color": "#e7609e", "lightColor": "#fce0ee"},
    "梢": {"id": 1021, "en": "Kozue", "enLower": "kozue", "color": "#68be8d", "lightColor": "#dff3e7"},
    "綴理": {"id": 1022, "en": "Tsuzuri", "enLower": "tsuzuri", "color": "#ba2636", "lightColor": "#f7d9dc"},
    "慈": {"id": 1023, "en": "Megumi", "enLower": "megumi", "color": "#c8c2c6", "lightColor": "#f2f0f1"},
    "吟子": {"id": 1041, "en": "Ginko", "enLower": "ginko", "color": "#a2d7dd", "lightColor": "#e9f6f8"},
    "小鈴": {"id": 1042, "en": "Kosuzu", "enLower": "kosuzu", "color": "#fad764", "lightColor": "#fef6dc"},
    "姫芽": {"id": 1043, "en": "Hime", "enLower": "hime", "color": "#9d8de2", "lightColor": "#ece8fa"},
    "セラス": {"id": 1052, "en": "Ceras", "enLower": "ceras", "color": "#f56565", "lightColor": "#fde2e2"},
    "泉": {"id": 1051, "en": "Izumi", "enLower": "izumi", "color": "#4fd1c5", "lightColor": "#ddf7f5"},
    "沙知": {"id": 1011, "en": "Sachi", "enLower": "sachi", "color": "#8c9eff", "lightColor": "#e8ecff"},
}

SPEAKER_EN_MAP: dict[str, str] = {
    **{k: v["en"] for k, v in CHAR_META.items()},
    "寮母": "Dorm Mother",
    "二人": "Both",
    "一同": "Everyone",
    "生徒A": "Student A",
    "生徒B": "Student B",
    "部員A": "Club Member A",
    "部員B": "Club Member B",
    "NARRATION": "Narration",
}

BGM_ALIASES = {
    "BgmAdvMorning0001": "bgm_adv_morning_0001",
    "Morning_0001": "bgm_adv_morning_0001",
    "BgmAdvComical0001": "bgm_adv_comical_0001",
    "Comical_0001": "bgm_adv_comical_0001",
    "BgmAdvSentimental0001": "bgm_adv_sentimental_0001",
    "Sentimental_0001": "bgm_adv_sentimental_0001",
    "BgmAdvEvening0001": "bgm_adv_evening_0001",
    "Evening_0001": "bgm_adv_evening_0001",
    "BgmAdvAfternoon0001": "bgm_adv_afternoon_0001",
    "Afternoon_0001": "bgm_adv_afternoon_0001",
    "BgmAdvSerious0001": "bgm_adv_serious_0001",
    "Serious_0001": "bgm_adv_serious_0001",
}


def normalize_bgm_id(raw_bgm: str) -> str:
    if raw_bgm in BGM_ALIASES:
        return BGM_ALIASES[raw_bgm]
    if raw_bgm.startswith("Bgm"):
        s = re.sub(r"([a-z])([A-Z])", r"\1_\2", raw_bgm)
        s = re.sub(r"([A-Za-z])(\d+)", r"\1_\2", s)
        return s.lower()
    return raw_bgm.lower()


def parse_vec(s: str, default: list[float]) -> list[float]:
    try:
        parts = [float(x) for x in s.split(",")]
        return parts if len(parts) == len(default) else default
    except Exception:
        return default


def split_mnemonic(args: list[str]) -> tuple[list[str], list[list[float]]]:
    """The game's StoryMnemonic keeps a command's vector arguments (`x,y,z`) in a list of their own,
    apart from the plain strings, and commands index each list separately: in
    `[キャラ小物直接表示 さやか RightHand ppadv441_sp_sayaka sayakasp  kahosp pos rot scale]`
    the stray `kahosp` is string 4 (unused) and pos/rot/scale are still vectors 0-2."""
    strings: list[str] = []
    vectors: list[list[float]] = []
    for a in args:
        parts = a.split(",")
        try:
            if len(parts) > 1:
                vectors.append([float(x) for x in parts])
                continue
        except ValueError:
            pass
        strings.append(a)
    return strings, vectors


def clean_text(raw_text: str) -> str:
    return (
        raw_text.replace("[r]", "\n")
        .replace("[Space]", " ")
        .replace("\\n", "\n")
        .replace("\\s", " ")
        .strip()
    )


def extract_hasuko_html_lines(html_text: str) -> list[dict[str, str]]:
    rows = re.findall(
        r'<div class="chara_[^"]+">(.*?)</div><div class="message_[^"]+">(.*?)</div>',
        html_text,
        re.S,
    )
    out = []
    for chara, msg in rows:
        c = html.unescape(re.sub(r"<[^>]+>", "", chara)).strip()
        m = html.unescape(re.sub(r"<br\s*/?>", "\n", msg)).strip()
        m = re.sub(r"<[^>]+>", "", m).strip()
        out.append({"speaker": c, "text": m})
    return out


def fetch_or_load_hasuko(script_id: str, lang: str = "en", quiet: bool = False) -> list[dict[str, str]]:
    cache_file = DATA_CACHE_DIR / f"hasuko_{lang}_{script_id}.html"
    if not cache_file.exists():
        if lang == "en" and script_id == "10300101" and (HASU_DUB_DIR / "hasu_ko_10300101.html").exists():
            cache_file.write_text((HASU_DUB_DIR / "hasu_ko_10300101.html").read_text(encoding="utf-8"), encoding="utf-8")
        else:
            url = (
                f"https://hasu-ko.vercel.app/en/story/{script_id}"
                if lang == "en"
                else f"https://hasu-ko.vercel.app/story/{script_id}"
            )
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "hasu-web-reader/1.0"})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    cache_file.write_text(resp.read().decode("utf-8"), encoding="utf-8")
            except Exception as e:
                if not quiet:
                    print(f"[WARN] Could not fetch {url}: {e}")
                return []
    return extract_hasuko_html_lines(cache_file.read_text(encoding="utf-8"))


def hasuko_page_candidates(script_id: str) -> list[str]:
    """Hasu-KO pages that may hold a part, most likely first. Most series are numbered by the
    part's position in the game's order (104007 opens with the interlude 10400791, so Hasu-KO's
    10400701 is that interlude and our 10400701 is their 10400702), but some interludes keep their
    own script id (10300391, 10500191, 10501291) and 105001 numbers every part by script id."""
    out = []
    if STORY_INDEX_PATH.exists():
        for s in json.loads(STORY_INDEX_PATH.read_text(encoding="utf-8"))["series"]:
            ids = [p["scriptId"] for p in s["parts"]]
            if script_id in ids:
                out.append(f"{s['id']}{ids.index(script_id) + 1:02d}")
    return list(dict.fromkeys(out + [script_id]))


def pick_hasuko_page(speakers: list[str], candidates: list[str]) -> tuple[str, list[dict[str, str]]]:
    """The candidate page whose speaker sequence matches our lines best (the first on a tie), with
    its English rows; the first candidate and no rows when none has any."""
    best: tuple[float, str, list[dict[str, str]]] = (-1.0, candidates[0], [])
    for i, cid in enumerate(candidates):
        rows = fetch_or_load_hasuko(cid, "en", quiet=i > 0)
        if not rows:
            continue
        score = difflib.SequenceMatcher(None, speakers, [r["speaker"] for r in rows], autojunk=False).ratio()
        if score > best[0]:
            best = (score, cid, rows)
    return best[1], best[2]


def align_rows(ours: list[str], theirs: list[str]) -> dict[int, int]:
    """Pair our lines with a translation's rows by their speaker sequence: by position when the
    counts agree, else through difflib's matching runs (equal runs, and replaced runs of the same
    length); lines in the unmatched gaps get no translation rather than a neighbour's."""
    if len(ours) == len(theirs):
        return {i: i for i in range(len(ours))}
    pairs: dict[int, int] = {}
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, ours, theirs, autojunk=False).get_opcodes():
        if tag == "equal" or (tag == "replace" and i2 - i1 == j2 - j1):
            pairs.update({i1 + k: j1 + k for k in range(i2 - i1)})
    return pairs


def load_ep1_part1_dub_script() -> list[dict[str, str]]:
    p = HASU_DUB_DIR / "ep1-part1-script.txt"
    if not p.exists():
        return []
    out = []
    for line in p.read_text(encoding="utf-8").splitlines():
        parts = [x.strip() for x in line.split("|", 2)]
        if len(parts) == 3:
            out.append({"speaker": parts[1], "text": parts[2]})
    return out


def motion_start(
    script_id: str,
    line_num: int,
    n_turns: int,
    immediate: bool,
    play_type: int = 2,
    breathing: float | None = None,
    normalized_time: float | None = None,
) -> dict[str, Any]:
    """Which command started a character's current motion, and how, carried in every snapshot.

    The player plays a motion's opening only when the motion starts on screen. A snapshot alone
    can't say that (the same motion can be started again, and a jump lands mid-motion), so each
    start is identified by its script line and the turn it falls in (commands before the first
    message belong to turn 0; commands after a line's last wait belong to the next line, which
    compile_script patches in when that line's message arrives). How it starts comes from the command's arguments, as the game reads
    them (CLAUDE.md, "Story motions"):
      キャラモーション再生 <char> <mot> <playType> [breathing]
      キャラモーション即時再生 <char> <mot> <playType> <normalizedTime>
    playType picks the starting state (0 in, 1 loop, 2 action); breathing is the weight of the
    additive breathing layer (the game uses 0.2 when it's omitted).
    """
    return {
        "motionCmd": f"{script_id}:{line_num}",
        "motionStartTurn": max(n_turns - 1, 0),
        "motionImmediate": immediate,
        "motionPlayType": play_type,
        "motionBreathing": breathing,
        "motionNormalizedTime": normalized_time,
    }


def slug_for_script_id(script_id: str) -> str:
    """Human-readable story id: 10300101 (term 103, episode 001, part 01) -> "103-ep1-part1".

    Keep in sync with slugForScriptId() in src/storySlug.ts.
    """
    m = re.fullmatch(r"(\d{3})(\d{3})(\d{2})", script_id)
    if not m:
        return script_id
    return f"{m.group(1)}-ep{int(m.group(2))}-part{int(m.group(3))}"


# Asset paths referenced by the script but absent from public/assets (reported after the build).
MISSING_ASSETS: dict[str, str] = {}

# What's in our asset store (bucket), from scripts/update_store_manifest.sh, so the compiled JSON
# is the same whether or not public/assets/ is populated locally. Without the manifest, fall back
# to the local cache.
STORE_MANIFEST_PATH = DATA_CACHE_DIR / "asset_store_manifest.txt"
STORE_MANIFEST: set[str] | None = (
    set(STORE_MANIFEST_PATH.read_text(encoding="utf-8").split()) if STORE_MANIFEST_PATH.exists() else None
)

# The game's ModelSocketData assets, where `[キャラ小物表示]` attaches a hand prop
# (scripts/export_item_sockets.py).
ITEM_SOCKETS_PATH = DATA_CACHE_DIR / "item_sockets.json"
ITEM_SOCKETS: dict[str, dict[str, Any]] = (
    json.loads(ITEM_SOCKETS_PATH.read_text(encoding="utf-8")) if ITEM_SOCKETS_PATH.exists() else {}
)


# Loop regions of the BGM re-exported from the game's CRI banks (scripts/export_bgm.py), in samples.
BGM_LOOPS_PATH = DATA_CACHE_DIR / "bgm_loops.json"
BGM_LOOPS: dict[str, dict[str, Any]] = (
    json.loads(BGM_LOOPS_PATH.read_text(encoding="utf-8")) if BGM_LOOPS_PATH.exists() else {}
)


def bgm_source(bgm_id: str, script_id: str) -> tuple[str, list[float] | None, str | None]:
    """URL, loop region [start, end] (seconds) and fallback URL for a BGM: the CRI re-export with
    the game's loop points when it's in the store (the old MP3 as the fallback for browsers that
    can't decode Opus), else the old MP3, looped whole by the player."""
    info = BGM_LOOPS.get(bgm_id)
    webm_rel, mp3_rel = f"bgm/{bgm_id}.webm", f"bgm/{bgm_id}.mp3"
    if info and asset_in_store(webm_rel):
        loop = None
        if info.get("loopStart") is not None and info.get("loopEnd"):
            rate = info["sampleRate"]
            loop = [round(info["loopStart"] / rate, 6), round(info["loopEnd"] / rate, 6)]
        fallback = asset_url(mp3_rel, script_id) if asset_in_store(mp3_rel) else None
        return asset_url(webm_rel, script_id), loop, fallback
    return asset_url(mp3_rel, script_id), None, None


def hamproductions_prop_complete(pinfo: dict[str, Any]) -> bool:
    """Whether the store holds a hamproductions prop as their index describes it (main GLB, extra
    GLBs, texture-map files). Only a few early props are; the others are our exports from the raw
    data, written to the index's main path but self-contained."""
    tex_dir = pinfo.get("textureDir") or ""
    if tex_dir and not tex_dir.endswith("/"):
        tex_dir += "/"
    files = [pinfo["glbPath"], *(pinfo.get("extraGlbs") or [])]
    for entry in (pinfo.get("textureMap") or {}).values():
        if isinstance(entry, dict):
            files += [f"{tex_dir}{t}" for t in entry.values() if isinstance(t, str)]
    return all(asset_in_store(f"3d/{f}") for f in files)


# The story camera (resources.assets StoryCamera prefab): vertical field of view 10.
STORY_CAMERA_FOV = 10.0
# A background is a SpriteRenderer (StoryModelSpace.SetBackgroundSprite): its size is the sprite's
# pixels / pixels-per-unit (scripts/export_backgrounds.py records both); most are 1940x1100 @ 100.
BACKGROUND_SIZES_PATH = DATA_CACHE_DIR / "background_sizes.json"
BACKGROUND_SIZES: dict[str, list[float]] = (
    json.loads(BACKGROUND_SIZES_PATH.read_text(encoding="utf-8")) if BACKGROUND_SIZES_PATH.exists() else {}
)
STANDARD_BG_SIZE = (19.4, 11.0)


def background_size(bg_id: str, script_id: str) -> list[float]:
    """World size [w, h] in metres of a background sprite at scale 1."""
    if bg_id in BACKGROUND_SIZES:
        w, h, ppu = BACKGROUND_SIZES[bg_id]
        return [round(w / ppu, 4), round(h / ppu, 4)]
    if bg_id != "story_bg_image_000":
        print(f"[WARN] {script_id}: no size for {bg_id} in {BACKGROUND_SIZES_PATH.name} "
              "(export_backgrounds.py records it); using the standard 19.4 x 11.0 m")
    return list(STANDARD_BG_SIZE)


def asset_available(rel_path: str) -> bool:
    local_file = PUBLIC_ASSETS_DIR / rel_path
    return local_file.exists() and local_file.stat().st_size > 0


def asset_in_store(rel_path: str) -> bool:
    """Whether our asset store has the file (the bucket manifest, else the local cache)."""
    if STORE_MANIFEST is not None:
        return rel_path in STORE_MANIFEST
    return asset_available(rel_path)


def asset_url(rel_path: str, script_id: str = "") -> str:
    """App URL for an asset in our own store: public/assets/ locally, mirrored to the
    gs://hasu-web-reader-assets bucket (the app swaps the base URL, see src/remoteAssets.ts).
    Nothing points at third-party hosting; assets missing from the cache are still referenced
    by path but reported, so the gap is visible instead of silently loading from elsewhere."""
    if not asset_available(rel_path):
        MISSING_ASSETS.setdefault(rel_path, script_id)
    return f"/assets/{rel_path}"


def compile_script(
    script_id: str,
    episode_meta: dict[str, Any],
    assets_by_id: dict[str, Any],
    motions_meta_by_id: dict[str, Any],
    bgm_titles: dict[str, str],
    lexer: jp_lexer.Lexer | None = None,
) -> dict[str, Any]:
    txt_path = STORY_DIR / f"story_main_{script_id}.txt"
    raw_lines = txt_path.read_text(encoding="utf-8").splitlines()

    # Load translations (Hasu-KO numbers a series' parts by their position, not by script id)
    hasuko_candidates = hasuko_page_candidates(script_id)
    en_dub = load_ep1_part1_dub_script() if script_id == "10300101" else []

    # Mutable running state of the 3D ADV stage
    state: dict[str, Any] = {
        "background": {
            "bgId": None,
            "url": None,
            "comment": None,
            "position": [0.0, 0.0, 50.0],
            "scale": [1.0, 1.0],
            "rotation": [0.0, 0.0, 0.0],
            "size": list(STANDARD_BG_SIZE),
        },
        "camera": {
            "position": [0.0, 0.0, -10.0],
            "rotation": [0.0, 0.0, 0.0],
            # the StoryCamera prefab's field of view; only [カメラズーム] changes it
            "fov": STORY_CAMERA_FOV,
            "duration": 0.0,
            "easing": 0,
        },
        "lighting": {
            "rotation": [0.0, 0.0, 0.0],
            "color": [1.0, 1.0, 1.0],
            "postEffect": None,
            "dof": {"enabled": False, "focalLength": 3.1, "focusDistance": 30.0, "aperture": 1.0},
            "sepia": False,
            "monochrome": False,
        },
        "fade": {
            "active": False,
            "color": "#000000",
            "duration": 0.0,
        },
        "audio": {
            "bgmId": None,
            "bgmUrl": None,
            "bgmLoop": None,
            "bgmFallbackUrl": None,
            "bgmTitle": None,
            "bgmVolume": 1.0,
            # Looping ambience beds active at this point: [{id, url, volume}]
            "ambience": [],
        },
        "novelMode": False,
        "characters": {},
        "props": {},
    }

    turns: list[dict[str, Any]] = []
    pending_events: list[dict[str, Any]] = []
    clock_sec = 0.0
    turn_elapsed_sec = 0.0

    def event_state(ev: dict[str, Any]) -> dict[str, Any]:
        """The part of the stage an event leaves behind, so the player can apply a mid-line event
        with the same code it uses for a line's starting snapshot. (Every handler updates `state`
        before calling attach_event.)"""
        t = ev["type"]
        if t.startswith("camera_"):
            return {"camera": copy.deepcopy(state["camera"])}
        if t.startswith("bg_"):
            return {"background": copy.deepcopy(state["background"])}
        if t == "fade":
            return {"fade": copy.deepcopy(state["fade"])}
        if t.startswith("bgm_"):
            return {"audio": copy.deepcopy(state["audio"])}
        if t.startswith("prop_"):
            return {"props": copy.deepcopy(state["props"])}
        if t.startswith("light_") or t == "post_effect":
            return {"lighting": copy.deepcopy(state["lighting"])}
        if t in ("char_spawn", "char_move", "char_lookat", "char_item") and ev.get("character") in state["characters"]:
            return {"characterState": copy.deepcopy(state["characters"][ev["character"]])}
        return {}

    # Where a command lands. The game's story is one timeline: a voiced message doesn't block
    # (MessageCommand.IsWaitPlayEnd, RVA 0x413A9C0, is false); only `待機` and `完了待ち` fades
    # advance it. Tapping "next" (StoryUIWindow.OnClickMessageArea, RVA 0x41724A8) skips to the
    # next message command's line. So the commands after a line's last wait run when the *next*
    # message appears: they're held in `tail` until we know whether time passes before the next
    # message (they stay in this line) or not (they open the next line).
    tail: list[dict[str, Any]] = []

    def anim_fields(s: dict[str, Any]) -> dict[str, Any]:
        """The stage values a timed command animates, keyed by the field it changes."""
        return copy.deepcopy({
            "camera.position": s["camera"]["position"],
            "camera.rotation": s["camera"]["rotation"],
            "camera.fov": s["camera"]["fov"],
            "background.position": s["background"]["position"],
            "fade": s["fade"],
            **{f"characters.{n}.position": c["position"] for n, c in s["characters"].items()},
        })

    def anim_field_of(ev: dict[str, Any]) -> str | None:
        t = ev["type"]
        if t == "camera_move":
            return "camera.position"
        if t == "camera_rotate":
            return "camera.rotation"
        if t == "camera_zoom":
            return "camera.fov"
        if t == "bg_move":
            return "background.position"
        if t == "fade":
            return "fade"
        if t == "char_move":
            return f"characters.{ev['character']}.position"
        return None

    def is_timed(ev: dict[str, Any]) -> bool:
        return anim_field_of(ev) is not None and float(ev.get("duration") or 0) > 0

    def fields_set_by(ev: dict[str, Any]) -> list[str]:
        """Animatable fields an instant command sets outright."""
        if ev["type"] == "bg_show":
            return ["background.position"]
        if ev["type"] == "char_spawn":
            return [f"characters.{ev['character']}.position"]
        field = anim_field_of(ev)
        return [field] if field else []

    def set_field(s: dict[str, Any], field: str, value: Any) -> None:
        *path, leaf = field.split(".")
        node = s
        for key in path:
            node = node.get(key)
            if node is None:
                return
        node[leaf] = copy.deepcopy(value)

    # The animatable values before the command being attached: where a timed command's
    # animation starts (kept on the event as `_animFrom`, stripped before output).
    prev_anim = anim_fields(state)
    # The current line's opening: per field, the value its first timed command starts from,
    # and the timed commands scheduled on it.
    line_start_overrides: dict[str, Any] = {}
    opening_timed: dict[str, list[dict[str, Any]]] = {}

    def add_line_start_event(turn: dict[str, Any], ev: dict[str, Any]) -> None:
        """A command of the line's opening moment (with its message, before its first wait).

        Instant changes fold into the line's starting snapshot. One-shot sounds and mouth flaps
        carry no state, so they're scheduled at offset 0 or they would never play; ambience
        starts/stops are too, for their fade times (the snapshot only lists the beds). Timed
        changes (pans, moves, fades) are scheduled at offset 0, and the snapshot keeps the
        value the first one starts from, so they play out instead of cutting to their end. An
        instant change to the same field afterwards supersedes them.
        """
        ev["turnOffsetSec"] = 0.0
        if is_timed(ev):
            field = anim_field_of(ev)
            line_start_overrides.setdefault(field, ev.get("_animFrom"))
            opening_timed.setdefault(field, []).append(ev)
            turn["intraEvents"].append(ev)
            return
        for field in fields_set_by(ev):
            line_start_overrides.pop(field, None)
            for timed in opening_timed.pop(field, []):
                turn["intraEvents"].remove(timed)
        if ev["type"] in ("se_play", "se_stop", "char_lip"):
            turn["intraEvents"].append(ev)

    def refresh_opening(turn: dict[str, Any]) -> None:
        """Snapshot the line's opening state, with timed fields at their start values. The
        timed events carry their section of the stage as it ends up, apart from the value
        they animate, so they don't undo later instant changes to the rest of it."""
        snap = copy.deepcopy(state)
        for field, value in line_start_overrides.items():
            if value is not None:
                set_field(snap, field, value)
        turn["stateBefore"] = snap
        turn["stateAfter"] = copy.deepcopy(state)
        for events in opening_timed.values():
            for ev in events:
                t = ev["type"]
                if t in ("camera_move", "camera_rotate"):
                    ev["camera"] = copy.deepcopy(state["camera"])
                    key = "position" if t == "camera_move" else "rotation"
                    ev["camera"][key] = copy.deepcopy(ev[key])
                elif t == "bg_move":
                    ev["background"] = copy.deepcopy(state["background"])
                    ev["background"]["position"] = copy.deepcopy(ev["position"])
                elif t == "char_move" and ev["character"] in state["characters"]:
                    ev["characterState"] = copy.deepcopy(state["characters"][ev["character"]])
                    ev["characterState"]["position"] = copy.deepcopy(ev["position"])

    def prop_model(prop_id: str) -> dict[str, Any] | None:
        """Where a prop's model is in our store (set props and hand props alike), or None if it
        isn't: then it's left off the stage rather than shipping a reference that can only 404."""
        # props missing from hamproductions' index (ppadv006_pamphlet) are exported from the raw
        # data by scripts/export_costume.py to the same layout: ppadv/<id>/<id>.glb
        pinfo = assets_by_id.get(prop_id) or {}
        if pinfo and not hamproductions_prop_complete(pinfo):
            # our export from the raw data: one self-contained GLB at the same path, with none of
            # the index's extra GLBs or texture map
            pinfo = {}
        glb_rel = f"3d/{pinfo.get('glbPath', f'ppadv/{prop_id}/{prop_id}.glb')}"
        if not asset_in_store(glb_rel):
            MISSING_ASSETS.setdefault(glb_rel, script_id)
            return None
        tex_dir = pinfo.get("textureDir") or f"ppadv/{prop_id}/"
        if not tex_dir.endswith("/"):
            tex_dir += "/"
        return {
            "glbUrl": asset_url(glb_rel, script_id),
            "extraGlbUrls": [asset_url(f"3d/{e}", script_id) for e in (pinfo.get("extraGlbs") or [])],
            "textureDir": f"/assets/3d/{tex_dir}",
            "textureMap": pinfo.get("textureMap") or {},
        }

    def attach_event(ev: dict[str, Any]) -> None:
        nonlocal prev_anim
        ev["timestampSec"] = round(clock_sec, 3)
        ev["turnOffsetSec"] = round(turn_elapsed_sec, 3)
        ev.update(event_state(ev))
        if is_timed(ev):
            ev["_animFrom"] = prev_anim.get(anim_field_of(ev))
        prev_anim = anim_fields(state)
        if not turns:
            pending_events.append(ev)
        elif turn_elapsed_sec == 0.0:
            add_line_start_event(turns[-1], ev)
            refresh_opening(turns[-1])
        else:
            tail.append(ev)

    def flush_tail() -> None:
        """Time passes before the next message: the held commands run mid-line."""
        if turns and tail:
            turns[-1]["intraEvents"].extend(tail)
            turns[-1]["stateAfter"] = copy.deepcopy(state)
        tail.clear()

    def advance_time(sec: float) -> None:
        """`待機` or a `完了待ち` fade: the timeline moves on by `sec`."""
        nonlocal clock_sec, turn_elapsed_sec
        flush_tail()
        ev = {"type": "wait", "seconds": sec, "timestampSec": round(clock_sec, 3),
              "turnOffsetSec": round(turn_elapsed_sec, 3)}
        clock_sec += sec
        turn_elapsed_sec += sec
        if turns:
            turns[-1]["durationSec"] = round(turns[-1]["durationSec"] + sec, 3)
            turns[-1]["intraEvents"].append(ev)
        else:
            pending_events.append(ev)

    for line_num, raw_line in enumerate(raw_lines, start=1):
        line = raw_line.strip()
        if not line:
            continue
        # Capture location comments like `#背景　市内バス車内（朝）`
        if line.startswith("#"):
            if line.startswith("#背景") and not line.startswith("#["):
                loc = line.lstrip("#").replace("背景", "").strip(" 　\t:：")
                if loc:
                    state["background"]["comment"] = loc
            continue

        m = re.match(r"^\[([^\s\]]+)(?:\s+(.+?))?\](?:\s*#(.*))?$", line)
        if not m:
            continue
        cmd, arg_str, comment = m.groups()
        arg_str = (arg_str or "").strip()
        comment = (comment or "").strip() or None
        args = arg_str.split() if arg_str else []

        # 1. Character Spawn: [キャラ表示 花帆 3d_costume_1001103101 emotion_kaho 0.3,-1.15,-2 0,210,0]
        if cmd == "キャラ表示" and len(args) >= 3:
            char_name = args[0]
            costume_id = args[1]
            emotion_ctrl = args[2]
            pos = parse_vec(args[3], [0.0, -1.0, -2.0]) if len(args) >= 4 else [0.0, -1.0, -2.0]
            rot = parse_vec(args[4], [0.0, 180.0, 0.0]) if len(args) >= 5 else [0.0, 180.0, 0.0]
            cmeta = CHAR_META.get(char_name, {"id": 0, "en": char_name, "enLower": "kaho", "color": "#ffffff", "lightColor": "#ffffff"})
            asset_info = assets_by_id.get(costume_id, {})
            glb_rel = f"3d/{asset_info.get('glbPath', f'costume/{costume_id}/{costume_id}.glb')}"
            tex_dir = asset_info.get("textureDir") or f"costume/{costume_id}/"
            if not tex_dir.endswith("/"):
                tex_dir += "/"
            char_prefix = cmeta["en"][:3].lower()
            prev = state["characters"].get(char_name) or {}
            prev_costume, prev_items = prev.get("costumeId"), prev.get("items") or {}
            eye_tex = None
            for t in asset_info.get("textures") or []:
                # only old hamproductions GLBs use it; costumes re-exported by export_costume.py
                # embed every texture, so a missing one isn't a gap
                if f"{char_prefix}_eye" in t.lower() and asset_in_store(f"3d/{tex_dir}{t}"):
                    eye_tex = asset_url(f"3d/{tex_dir}{t}", script_id)
                    break

            state["characters"][char_name] = {
                "name": char_name,
                "nameEn": cmeta["en"],
                "characterId": cmeta["id"],
                "color": cmeta["color"],
                "costumeId": costume_id,
                "glbUrl": asset_url(glb_rel, script_id),
                "eyeHighlightUrl": eye_tex,
                # the character's Tecotec.EmotionData, named by the command (scripts/export_emotions.py)
                "emotionDataUrl": asset_url(f"3d/emotions/{emotion_ctrl}.json", script_id),
                "emotionController": emotion_ctrl,
                "visible": True,
                "position": pos,
                "rotation": rot,
                "emotion": "NORMAL_TUUJO",
                " emotionComment": "通常",
                "motionId": "mot_00_00010",
                "motionUrl": asset_url("3d/motions/mot_00_00010.glb", script_id),
                "motionDescription": "通常立ち",
                **motion_start(script_id, line_num, len(turns), immediate=True, play_type=1),
                "lookAt": {"mode": "angle", "value": 0.0},
                "blush": 0.0,
                "tears": False,
                # hand props by key (キャラ小物表示 / 直接表示); they hang off the costume's model, so
                # they're kept while the costume stays the same
                "items": prev_items if prev_costume == costume_id else {},
            }
            attach_event({"type": "char_spawn", "character": char_name, "costumeId": costume_id, "position": pos, "rotation": rot,
                          "motionCmd": state["characters"][char_name]["motionCmd"]})
            continue

        if cmd == "キャラ非表示" and args:
            char_name = args[0]
            if char_name in state["characters"]:
                state["characters"][char_name]["visible"] = False
            attach_event({"type": "char_hide", "character": char_name})
            continue

        if cmd == "キャラ描画有効" and args:
            char_name = args[0]
            if char_name in state["characters"]:
                state["characters"][char_name]["visible"] = True
            attach_event({"type": "char_visibility", "character": char_name, "visible": True})
            continue

        if cmd == "キャラ描画無効" and args:
            char_name = args[0]
            if char_name in state["characters"]:
                state["characters"][char_name]["visible"] = False
            attach_event({"type": "char_visibility", "character": char_name, "visible": False})
            continue

        if cmd == "キャラ移動" and len(args) >= 2:
            char_name = args[0]
            pos = parse_vec(args[1], [0.0, -1.0, -2.0])
            dur = float(args[2]) if len(args) >= 3 and re.match(r"^[\d.]+$", args[2]) else 0.0
            if char_name in state["characters"]:
                state["characters"][char_name]["position"] = pos
            attach_event({"type": "char_move", "character": char_name, "position": pos, "duration": dur})
            continue

        if cmd == "キャラ向き変更" and len(args) >= 3:
            char_name = args[0]
            rot = parse_vec(args[2], [0.0, 180.0, 0.0])
            if char_name in state["characters"]:
                state["characters"][char_name]["rotation"] = rot
            attach_event({"type": "char_rotate", "character": char_name, "rotation": rot})
            continue

        if cmd == "キャラ視線変更" and len(args) >= 2:
            char_name = args[0]
            mode = args[1]
            val: float | list[float] | str = 0.0
            dur = 0.0
            number = r"^-?(\d+(\.\d*)?|\.\d+)$"
            if len(args) >= 3:
                if "," in args[2]:
                    val = parse_vec(args[2], [0.0, 0.0, 0.0])
                elif re.match(number, args[2]):
                    val = float(args[2])
                elif mode in ("向き指定", "角度指定"):
                    # A malformed number in the script (10301205: `向き指定 0.3.5 0.7`). The game
                    # reads it with Operands.GetRValue (RVA 0x4146280), which only indexes the
                    # pre-parsed StoryMnemonic.operands.rValues (0 if the index is past the end);
                    # the text-to-operand parser isn't in the client dump, so what this becomes in
                    # the game is unknown, and the command is left out rather than guessed.
                    print(f"[WARN] {script_id}:{line_num} {cmd} {mode}: not a number {args[2]!r}, skipped")
                    continue
                else:
                    val = args[2]
            if len(args) >= 4 and re.match(number, args[3]):
                dur = float(args[3])
            elif (
                len(args) == 3
                and mode not in ("向き指定", "角度指定", "座標指定", "キャラ指定")
                and isinstance(val, float)
            ):
                dur = val
                val = 0.0
            look_obj: dict[str, Any] = {"mode": mode, "value": val}
            if dur > 0.0:
                look_obj["duration"] = dur
            if char_name in state["characters"]:
                state["characters"][char_name]["lookAt"] = look_obj
            attach_event(
                {
                    "type": "char_lookat",
                    "character": char_name,
                    "mode": mode,
                    "value": val,
                    **({"duration": dur} if dur > 0.0 else {}),
                }
            )
            continue

        if cmd == "キャラ表情変更" and len(args) >= 2:
            char_name, emo_id = args[0], args[1]
            if char_name in state["characters"]:
                state["characters"][char_name]["emotion"] = emo_id
                state["characters"][char_name]["emotionComment"] = comment
            # optional 3rd argument: transition seconds (CharaExpressionCommand rValues[0]; 0 = instant);
            # without it the character's EmotionData.TransitionTime applies
            transition = float(args[2]) if len(args) >= 3 and re.fullmatch(r"\d+(\.\d+)?", args[2]) else None
            if char_name in state["characters"]:
                state["characters"][char_name]["emotionTransitionSec"] = transition
            attach_event({"type": "char_emotion", "character": char_name, "emotion": emo_id, "comment": comment,
                          "transitionSec": transition})
            continue

        # [キャラ口パク開始 <char> <sec>]: mouth flap without a voice (CharaLipCommand -> PlayABLip)
        if cmd == "キャラ口パク開始" and len(args) >= 2:
            dur = float(args[1]) if re.fullmatch(r"\d+(\.\d+)?", args[1]) else 0.0
            interval = float(args[2]) if len(args) >= 3 and re.fullmatch(r"\d+(\.\d+)?", args[2]) else None
            attach_event({"type": "char_lip", "character": args[0], "durationSec": dur, "intervalSec": interval})
            continue

        if cmd in ("キャラモーション再生", "キャラモーション即時再生") and len(args) >= 2:
            char_name, mot_id = args[0], args[1]
            mot_rel = f"3d/motions/{mot_id}.glb"
            # A motion missing from the store leaves the character on its previous valid motion.
            mot_url = asset_url(mot_rel, script_id) if asset_in_store(mot_rel) else None
            if mot_url is None:
                MISSING_ASSETS.setdefault(mot_rel, script_id)
            mot_desc = comment or (motions_meta_by_id.get(mot_id) or {}).get("description") or mot_id
            immediate = cmd == "キャラモーション即時再生"
            play_type = int(args[2]) if len(args) >= 3 and re.fullmatch(r"[0-2]", args[2]) else 2
            extra = float(args[3]) if len(args) >= 4 and re.fullmatch(r"-?\d+(\.\d+)?", args[3]) else None
            start = motion_start(
                script_id, line_num, len(turns), immediate=immediate, play_type=play_type,
                breathing=None if immediate else extra, normalized_time=extra if immediate else None,
            )
            if char_name in state["characters"]:
                state["characters"][char_name]["motionId"] = mot_id
                state["characters"][char_name]["motionDescription"] = mot_desc
                state["characters"][char_name].update(start)
                if mot_url:
                    state["characters"][char_name]["motionUrl"] = mot_url
            attach_event({
                "type": "char_motion",
                "character": char_name,
                "motionId": mot_id,
                "motionUrl": mot_url,
                "description": mot_desc,
                "immediate": start["motionImmediate"],
                "motionCmd": start["motionCmd"],
                "motionPlayType": start["motionPlayType"],
                "motionBreathing": start["motionBreathing"],
                "motionNormalizedTime": start["motionNormalizedTime"],
            })
            continue

        # [顔紅潮操作 <char> [level] [fadeSec]] (FaceFlushingCommand: missing numbers read as 0)
        if cmd == "顔紅潮操作" and len(args) >= 1:
            char_name = args[0]
            num = lambda i: float(args[i]) if len(args) > i and re.match(r"^-?[\d.]+$", args[i]) else 0.0
            blush, fade = num(1), num(2)
            if char_name in state["characters"]:
                state["characters"][char_name]["blush"] = blush
                state["characters"][char_name]["blushFadeSec"] = fade
            attach_event({"type": "char_blush", "character": char_name, "blush": blush, "fadeSec": fade})
            continue

        # 2. 3D Story Props: [3Dオブジェクト表示 ppadv028_buswindow buswindow -2,-1.3,30 20,10,1 0,0,0]
        if cmd == "3Dオブジェクト表示" and len(args) >= 2:
            prop_id = args[0]
            alias = args[1]
            pos = parse_vec(args[2], [0.0, 0.0, 0.0]) if len(args) >= 3 else [0.0, 0.0, 0.0]
            scale = parse_vec(args[3], [1.0, 1.0, 1.0]) if len(args) >= 4 else [1.0, 1.0, 1.0]
            rot = parse_vec(args[4], [0.0, 0.0, 0.0]) if len(args) >= 5 else [0.0, 0.0, 0.0]
            model = prop_model(prop_id)
            if model is None:
                state["props"].pop(alias, None)  # the slot is emptied, not left with an older prop
                continue
            state["props"][alias] = {
                "id": prop_id,
                "alias": alias,
                **model,
                "visible": True,
                "position": pos,
                "scale": scale,
                "rotation": rot,
            }
            attach_event({"type": "prop_show", "id": prop_id, "alias": alias, "position": pos, "scale": scale, "rotation": rot})
            continue

        if cmd == "3Dオブジェクト非表示" and args:
            alias = args[0]
            if alias in state["props"]:
                state["props"].pop(alias, None)
            attach_event({"type": "prop_hide", "alias": alias})
            continue

        # Hand props, parented to a bone of the character (Tecotec.CharaItem*Command), keyed by name:
        #   [キャラ小物直接表示 <char> <HumanBodyBones> <prop> <key> pos rot scale]
        #     (CharaItemBoneShowCommand.DoExecute, RVA 0x41316F8: ModelHandler.GetHumanBone(bone),
        #     then ModelAttachItemHandler.Attach(item, AttachParentData), RVA 0x497A7EC:
        #     SetParent(bone, false), localPosition = pos, localEulerAngles = rot, localScale = scale)
        #   [キャラ小物表示 <char> <socket> <prop> <key>]: the same with a ModelSocketData asset
        #     (bone path under the costume root + offsets, data_cache/item_sockets.json)
        #   [キャラ小物非表示 <char> <key>]
        if cmd in ("キャラ小物直接表示", "キャラ小物表示") and len(args) >= 4:
            strings, vectors = split_mnemonic(args)
            if len(strings) < 4:
                continue
            char_name, where, prop_id, key = strings[:4]
            if cmd == "キャラ小物直接表示":
                vec_or = lambda i, d: vectors[i] if len(vectors) > i and len(vectors[i]) == 3 else d
                item = {"bone": where, "socketPath": None, "position": vec_or(0, [0.0, 0.0, 0.0]),
                        "rotation": vec_or(1, [0.0, 0.0, 0.0]), "scale": vec_or(2, [1.0, 1.0, 1.0])}
            else:
                socket = ITEM_SOCKETS.get(where)
                if socket is None:
                    print(f"  [warn] {script_id}:{line_num}: socket {where} isn't in {ITEM_SOCKETS_PATH.name}")
                item = socket and {"bone": None, "socketPath": socket["targetBone"], "position": socket["position"],
                                   "rotation": socket["rotation"], "scale": socket["scale"]}
            if char_name not in state["characters"]:
                continue
            held = state["characters"][char_name]["items"]
            model = prop_model(prop_id) if item else None
            if model is None:
                # can't be placed: the key is emptied, not left with an older prop
                if held.pop(key, None) is not None:
                    attach_event({"type": "char_item", "character": char_name, "key": key, "id": None})
                continue
            held[key] = {"id": prop_id, "key": key, **model, **item}
            attach_event({"type": "char_item", "character": char_name, "key": key, "id": prop_id})
            continue

        if cmd == "キャラ小物非表示" and len(args) >= 2:
            char_name, key = args[0], args[1]
            if char_name in state["characters"]:
                state["characters"][char_name]["items"].pop(key, None)
            attach_event({"type": "char_item", "character": char_name, "key": key, "id": None})
            continue

        # 3. Background Display & Movement: [背景表示 story_bg_image_049 0.00,2.00,50.00 1.50,1.50]
        if cmd == "背景表示" and args:
            bg_id = args[0]
            pos = parse_vec(args[1], [0.0, 0.0, 50.0]) if len(args) >= 2 else [0.0, 0.0, 50.0]
            scale = parse_vec(args[2], [1.0, 1.0]) if len(args) >= 3 else [1.0, 1.0]
            bg_url = None if bg_id == "story_bg_image_000" else asset_url(f"story/backgrounds/{bg_id}.webp", script_id)
            state["background"]["bgId"] = bg_id
            state["background"]["url"] = bg_url
            size = background_size(bg_id, script_id)
            state["background"]["position"] = pos
            state["background"]["scale"] = scale
            state["background"]["size"] = size
            if comment:
                state["background"]["comment"] = comment
            attach_event({"type": "bg_show", "bgId": bg_id, "url": bg_url, "position": pos, "scale": scale, "size": size, "comment": comment})
            continue

        if cmd == "背景移動" and args:
            pos = parse_vec(args[0], state["background"]["position"])
            dur = float(args[1]) if len(args) >= 2 and re.match(r"^[\d.]+$", args[1]) else 0.0
            state["background"]["position"] = pos
            attach_event({"type": "bg_move", "position": pos, "duration": dur})
            continue

        if cmd == "背景回転" and args:
            rot = parse_vec(args[0], [0.0, 0.0, 0.0])
            state["background"]["rotation"] = rot
            attach_event({"type": "bg_rotate", "rotation": rot})
            continue

        # Camera zoom: [カメラズーム fov [sec [ease]]] tweens the story camera's field of view
        # (CameraZoomCommand.DoZoom, RVA 0x41308DC: Camera.DOFieldOfView). TweenEase
        # (RVA 0x413065C) maps argument 2: 1 -> Linear, 0 / missing -> OutQuad, else Unset
        # (DOTween's default, OutQuad).
        number = r"^(\d+(\.\d*)?|\.\d+)$"
        if cmd == "カメラズーム" and args:
            if not re.match(number, args[0]) or (len(args) >= 2 and not re.match(number, args[1])):
                print(f"[WARN] {script_id}:{line_num} {cmd}: not a number in {args!r}, skipped")
                continue
            fov = float(args[0])
            dur = float(args[1]) if len(args) >= 2 else 0.0
            ease = "linear" if len(args) >= 3 and re.match(number, args[2]) and int(float(args[2])) == 1 else "outQuad"
            state["camera"]["fov"] = fov
            attach_event({"type": "camera_zoom", "fov": fov, "duration": dur, "ease": ease})
            continue

        # 4. Camera Movement & Rotation: [カメラ移動 0.00,4.96,-10.00 12.35 1]
        if cmd == "カメラ移動" and args:
            pos = parse_vec(args[0], state["camera"]["position"])
            dur = float(args[1]) if len(args) >= 2 and re.match(r"^[\d.]+$", args[1]) else 0.0
            ease = int(args[2]) if len(args) >= 3 and re.match(r"^\d+$", args[2]) else 0
            state["camera"]["position"] = pos
            state["camera"]["duration"] = dur
            state["camera"]["easing"] = ease
            attach_event({"type": "camera_move", "position": pos, "duration": dur, "easing": ease})
            continue

        if cmd == "カメラ回転" and args:
            rot = parse_vec(args[0], state["camera"]["rotation"])
            dur = float(args[1]) if len(args) >= 2 and re.match(r"^[\d.]+$", args[1]) else 0.0
            state["camera"]["rotation"] = rot
            attach_event({"type": "camera_rotate", "rotation": rot, "duration": dur})
            continue

        # 5. Lighting & Post Effects
        # [ライト回転 x,y,z] (LightRotateCommand: sets StoryScene.directionalLight.localEulerAngles)
        if cmd == "ライト回転":
            rot = parse_vec(args[0], [0.0, 0.0, 0.0]) if args else [0.0, 0.0, 0.0]
            state["lighting"]["rotation"] = rot
            attach_event({"type": "light_rotate", "rotation": rot})
            continue

        # [ライト光源色変更 r,g,b] (LightColorCommand + StoryDefine.ConvertColor: sets directionalLight.color)
        if cmd == "ライト光源色変更":
            raw_col = parse_vec(args[0], [1.0, 1.0, 1.0]) if args else [1.0, 1.0, 1.0]
            col = [round(c / 255.0, 4) for c in raw_col] if any(c > 1.0 for c in raw_col) else raw_col
            state["lighting"]["color"] = col
            attach_event({"type": "light_color", "color": col})
            continue

        if cmd == "被写界深度開始" and len(args) >= 3:
            state["lighting"]["dof"] = {
                "enabled": True,
                "focalLength": float(args[0]),
                "focusDistance": float(args[1]),
                "aperture": float(args[2]),
            }
            continue

        if cmd == "被写界深度終了":
            state["lighting"]["dof"]["enabled"] = False
            continue

        if cmd == "プリセットポストエフェクト開始" and args:
            state["lighting"]["postEffect"] = args[0]
            attach_event({"type": "post_effect", "preset": args[0]})
            continue

        if cmd == "プリセットポストエフェクト終了":
            state["lighting"]["postEffect"] = None
            continue

        if cmd in ("セピア開始", "セピア終了"):
            state["lighting"]["sepia"] = cmd == "セピア開始"
            continue

        if cmd in ("モノクロ開始", "モノクロ終了"):
            state["lighting"]["monochrome"] = cmd == "モノクロ開始"
            continue

        # 6. Screen Fades
        if cmd in ("暗転_イン", "暗転_アウト", "ブラックアウト_イン", "ブラックアウト_アウト", "円_イン", "円_アウト"):
            is_in = cmd.endswith("_イン")
            dur = float(args[1]) if len(args) > 1 and re.match(r"^[\d.]+$", args[1]) else 0.0
            rgb = (
                [int(args[2]), int(args[3]), int(args[4])]
                if len(args) >= 5 and all(re.match(r"^\d+$", p) for p in args[2:5])
                else [0, 0, 0]
            )
            hex_color = "#ffffff" if rgb == [255, 255, 255] else "#000000"
            state["fade"] = {"active": is_in, "color": hex_color, "duration": dur}
            attach_event({"type": "fade", "command": cmd, "active": is_in, "color": hex_color, "duration": dur})
            # `完了待ち`: the timeline waits for the fade (TransitionCommand.IsWaitPlayEnd)
            if "完了待ち" in arg_str and dur > 0:
                advance_time(dur)
            continue

        # 7. Audio (BGM & SE)
        if cmd in ("BGM再生", "BGMクロスフェード再生") and args:
            # The game loads the BGM by its cue (BgmPlayCommand.CueName -> SoundPlayCommand.GetAssetName
            # -> CriAcbName.GetAcbNameDefault, 5.1.0 RVAs 0x412F05C / 0x4140BB4); the sheet argument
            # only keys the title lookup. They normally agree, but 10300103 has
            # `[BGM再生 bgm_adv_evening_0001_0001 bgm_adv_evening_0001 …]`, so use a full cue id when given.
            cue = args[1] if len(args) > 1 else ""
            bgm_id = normalize_bgm_id(cue if cue.startswith("bgm_") else args[0])
            vol = float(args[2]) if len(args) > 2 and re.match(r"^[\d.]+$", args[2]) else 1.0
            fade_sec = float(args[3]) if len(args) > 3 and re.match(r"^[\d.]+$", args[3]) else 0.0
            bgm_url, bgm_loop, bgm_fallback = bgm_source(bgm_id, script_id)
            state["audio"]["bgmId"] = bgm_id
            state["audio"]["bgmUrl"] = bgm_url
            state["audio"]["bgmLoop"] = bgm_loop
            state["audio"]["bgmFallbackUrl"] = bgm_fallback
            state["audio"]["bgmTitle"] = bgm_titles.get(bgm_id) or bgm_id
            state["audio"]["bgmVolume"] = vol
            attach_event({"type": "bgm_play", "bgmId": bgm_id, "bgmUrl": bgm_url, "volume": vol, "fadeSec": fade_sec})
            continue

        if cmd == "BGM停止":
            fade_sec = float(args[2]) if len(args) > 2 and re.match(r"^[\d.]+$", args[2]) else 0.0
            state["audio"]["bgmId"] = None
            state["audio"]["bgmUrl"] = None
            state["audio"]["bgmLoop"] = None
            state["audio"]["bgmFallbackUrl"] = None
            state["audio"]["bgmTitle"] = None
            attach_event({"type": "bgm_stop", "fadeSec": fade_sec})
            continue

        # [SE再生 <id> <volume> <fadeInSec>] / [SE停止 <id> <fadeOutSec>]
        if cmd == "SE再生" and args:
            se_id = args[0]
            vol = float(args[1]) if len(args) > 1 and re.match(r"^[\d.]+$", args[1]) else 1.0
            fade_sec = float(args[2]) if len(args) > 2 and re.match(r"^[\d.]+$", args[2]) else 0.0
            se_url = asset_url(f"sound/effects/{se_id}.webm", script_id)
            is_loop = is_looping_se(se_id)
            if is_loop:
                state["audio"]["ambience"] = [a for a in state["audio"]["ambience"] if a["id"] != se_id]
                state["audio"]["ambience"].append({"id": se_id, "url": se_url, "volume": vol})
            attach_event({"type": "se_play", "seId": se_id, "seUrl": se_url, "volume": vol, "fadeSec": fade_sec, "loop": is_loop})
            continue

        if cmd == "SE停止" and args:
            se_id = args[0]
            fade_sec = float(args[1]) if len(args) > 1 and re.match(r"^[\d.]+$", args[1]) else 0.0
            state["audio"]["ambience"] = [a for a in state["audio"]["ambience"] if a["id"] != se_id]
            attach_event({"type": "se_stop", "seId": se_id, "fadeSec": fade_sec})
            continue

        # 8. Wait
        if cmd == "待機" and len(args) >= 2 and args[0] == "秒数指定":
            advance_time(float(args[1]))
            continue

        # 9. Dialogue / Narration Turns
        if cmd in ("メッセージ表示", "ボイス無しメッセージ表示", "ノベルテキスト追加"):
            turn_elapsed_sec = 0.0
            if cmd == "メッセージ表示" and len(args) >= 3:
                speaker_jp = args[0]
                voice_ref = args[1]
                # Preserve internal spaces inside dialogue text
                m_dlg = re.match(r"^(\S+)\s+(\S+)\s+(.+)$", arg_str)
                raw_text = m_dlg.group(3) if m_dlg else " ".join(args[2:])
                turn_type = "dialogue"
            elif cmd == "ボイス無しメッセージ表示" and len(args) >= 2:
                speaker_jp = args[0]
                voice_ref = "なし"
                m_dlg = re.match(r"^(\S+)\s+(.+)$", arg_str)
                raw_text = m_dlg.group(2) if m_dlg else " ".join(args[1:])
                turn_type = "unvoiced_dialogue"
            else:
                speaker_jp = "NARRATION"
                raw_text = args[0] if args else ""
                voice_ref = args[1] if len(args) >= 2 else "なし"
                turn_type = "novel"

            text_jp = clean_text(raw_text)
            idx = len(turns)
            cmeta = CHAR_META.get(speaker_jp)
            speaker_en = SPEAKER_EN_MAP.get(speaker_jp, speaker_jp)
            char_id = cmeta["id"] if cmeta else None
            icon_rel = f"assets/charaicon/charamini_icon_face_sd_{char_id}_01.webp"
            if char_id and asset_in_store(icon_rel):
                icon_url = asset_url(icon_rel, script_id)
            else:
                if char_id:
                    MISSING_ASSETS.setdefault(icon_rel, script_id)
                icon_url = None
            voice_url = None
            if voice_ref and voice_ref != "なし":
                voice_rel = f"story/voice/{voice_ref}.webm"
                if asset_in_store(voice_rel):
                    voice_url = asset_url(voice_rel, script_id)
                else:
                    # Clip not in our store: play the line unvoiced (reading-time pacing)
                    MISSING_ASSETS.setdefault(voice_rel, script_id)

            translations: dict[str, dict[str, str]] = {}
            if idx < len(en_dub):
                translations["en_curated"] = {
                    "speaker": en_dub[idx]["speaker"],
                    "text": en_dub[idx]["text"],
                }
            # Hasu-KO's rows are attached after every turn exists (align_rows, below)

            turn_obj = {
                "index": idx,
                "lineNumber": idx + 1,
                "scriptLineNum": line_num,
                "timestampSec": round(clock_sec, 3),
                "durationSec": 0.0,
                "type": turn_type,
                "speakerJp": "" if speaker_jp == "NARRATION" else speaker_jp,
                "speakerEn": "" if speaker_jp == "NARRATION" else speaker_en,
                "characterId": char_id,
                "characterColor": cmeta["color"] if cmeta else "#94a3b8",
                "characterLightColor": cmeta["lightColor"] if cmeta else "#e2e8f0",
                "iconUrl": icon_url,
                "voiceId": None if voice_ref == "なし" else voice_ref,
                "voiceUrl": voice_url,
                "voiceStartSec": 0.0,
                "voiceEndSec": None,
                "voicePart": 1,
                "voiceTotalParts": 1,
                "textJp": text_jp,
                "tokensJp": lexer.parse(text_jp) if lexer else [{"t": text_jp}],
                "translations": translations,
                "preEvents": pending_events,
                "intraEvents": [],
                "stateBefore": copy.deepcopy(state),
                "stateAfter": copy.deepcopy(state),
            }
            pending_events = []
            turns.append(turn_obj)
            # The commands since the previous line's last wait run as this message appears: they
            # open this line (a motion among them starts on this line, not the one before).
            line_start_overrides.clear()
            opening_timed.clear()
            opening = list(tail)
            tail.clear()
            moved_cmds = {ev["motionCmd"] for ev in opening if ev.get("motionCmd")}
            for c in [*state["characters"].values(), *(ev["characterState"] for ev in opening if "characterState" in ev)]:
                if c.get("motionCmd") in moved_cmds:
                    c["motionStartTurn"] = idx
            for ev in opening:
                add_line_start_event(turn_obj, ev)
            refresh_opening(turn_obj)
            continue

    flush_tail()  # commands after the last line's final wait
    for t in turns:
        for ev in t["preEvents"] + t["intraEvents"]:
            ev.pop("_animFrom", None)

    # Compute sub-clip start/end offsets for consecutive turns sharing the same voiceId
    i = 0
    while i < len(turns):
        vid = turns[i]["voiceId"]
        if not vid:
            i += 1
            continue
        j = i + 1
        while j < len(turns) and turns[j]["voiceId"] == vid:
            j += 1
        total_parts = j - i
        if total_parts > 1:
            offset_sec = 0.0
            for part_idx, k in enumerate(range(i, j), start=1):
                t_k = turns[k]
                t_k["voiceStartSec"] = round(offset_sec, 3)
                t_k["voicePart"] = part_idx
                t_k["voiceTotalParts"] = total_parts
                if part_idx < total_parts and t_k["durationSec"] > 0:
                    t_k["voiceEndSec"] = round(offset_sec + t_k["durationSec"], 3)
                else:
                    t_k["voiceEndSec"] = None
                offset_sec += t_k["durationSec"]
        i = j

    # Most translations come from the fan project "Hasunosora Activity Record Translation"
    # (hasu-ko.vercel.app). The site does not name individual translators, so the project
    # itself is credited. The hasu-dub script is that same English translation (132/138 lines
    # identical in 10300101) with line breaks merged and light edits for dubbing. The 103rd
    # term also has Idol Story's English translation (idol.st), credited per contributor.
    hasuko_id, en_hasuko = pick_hasuko_page([t["speakerEn"] for t in turns], hasuko_candidates)
    ko_hasuko = fetch_or_load_hasuko(hasuko_id, "ko")
    en_map = align_rows([t["speakerEn"] for t in turns], [r["speaker"] for r in en_hasuko])
    # the Korean page has Korean speaker names: reuse the English pairing when its rows match
    if len(ko_hasuko) == len(en_hasuko):
        ko_map = en_map
    else:
        ko_map = {i: i for i in range(len(turns))} if len(ko_hasuko) == len(turns) else {}
    for i, t in enumerate(turns):
        if (j := en_map.get(i)) is not None:
            t["translations"]["en_hasuko"] = {"speaker": en_hasuko[j]["speaker"] or t["speakerEn"], "text": en_hasuko[j]["text"]}
        if (j := ko_map.get(i)) is not None:
            t["translations"]["ko_hasuko"] = {"speaker": ko_hasuko[j]["speaker"], "text": ko_hasuko[j]["text"]}
    if en_hasuko and len(en_map) < len(turns):
        print(f"  [WARN] {script_id}: Hasu-KO {hasuko_id} has {len(en_hasuko)} rows for {len(turns)} lines; "
              f"{len(turns) - len(en_map)} line(s) left without its translation")
    # aligned after Hasu-KO: its English text guides how Idol Story's merged/split lines are cut
    idolst = idolst_en.fetch_or_load_idolst(script_id, DATA_CACHE_DIR, STORY_INDEX_PATH)
    if idolst:
        idolst_map = idolst_en.align_idolst_turns(turns, idolst["rows"])
        for i, row in idolst_map.items():
            turns[i]["translations"]["en_idolst"] = row
        if len(idolst_map) < len(turns):
            print(f"  [WARN] {script_id}: Idol Story has {len(idolst['rows'])} rows for {len(turns)} lines; "
                  f"{len(turns) - len(idolst_map)} line(s) left without its translation")
    # Riimuda's transcripts (103 Ep9 to the end of the 105th term), cut into parts by
    # scripts/riimuda_en.py and aligned the same way
    riimuda = riimuda_en.load_riimuda(script_id)
    if riimuda:
        riimuda_map = idolst_en.align_idolst_turns(turns, riimuda["rows"])
        for i, row in riimuda_map.items():
            turns[i]["translations"]["en_riimuda"] = row
        if len(riimuda_map) < len(turns):
            print(f"  [WARN] {script_id}: Riimuda has {len(riimuda['rows'])} rows for {len(turns)} lines; "
                  f"{len(turns) - len(riimuda_map)} line(s) left without its translation")

    hasuko_en_url = f"https://hasu-ko.vercel.app/en/story/{hasuko_id}"
    hasuko_ko_url = f"https://hasu-ko.vercel.app/story/{hasuko_id}"
    translation_sources = []
    if en_dub:
        translation_sources.append({
            "id": "en_curated",
            "lang": "en",
            "label": "English (Hasu-KO, edited for dub)",
            "attribution": "Hasunosora Activity Record Translation (Hasu-KO)",
            "url": hasuko_en_url,
            "homepage": "https://hasu-ko.vercel.app/en/",
            "note": "Hasu-KO's unofficial English translation with line breaks merged and minor edits for the hasu-dub voice dub.",
        })
    if en_hasuko:
        translation_sources.append({
            "id": "en_hasuko",
            "lang": "en",
            "label": "English (Hasu-KO)",
            "attribution": "Hasunosora Activity Record Translation (Hasu-KO)",
            "url": hasuko_en_url,
            "homepage": "https://hasu-ko.vercel.app/en/",
            "note": "Unofficial English fan translation of the Link! Like! Love Live! activity records.",
        })
    if idolst:
        translation_sources.append({
            "id": "en_idolst",
            "lang": "en",
            "label": "English (Idol Story)",
            "attribution": idolst["attribution"],
            "url": idolst["url"],
            "homepage": idolst["homepage"],
            "note": idolst["note"],
            "credits": idolst["credits"],
        })
    if riimuda:
        translation_sources.append({
            "id": "en_riimuda",
            "lang": "en",
            "label": "English (Riimuda)",
            "attribution": riimuda["attribution"],
            "url": riimuda["url"],
            "homepage": riimuda["homepage"],
            "note": riimuda["note"],
            "credits": riimuda["credits"],
        })
    if ko_hasuko:
        translation_sources.append({
            "id": "ko_hasuko",
            "lang": "ko",
            "label": "한국어 (Hasu-KO)",
            "attribution": "하스노소라 활동기록 번역 (Hasu-KO)",
            "url": hasuko_ko_url,
            "homepage": "https://hasu-ko.vercel.app/",
            "note": "Link! Like! 러브라이브! 활동기록 비공식 한국어 번역 (unofficial Korean fan translation).",
        })

    lexicon: dict[str, Any] = {}
    lex_tags: dict[str, str] = {}
    if lexer:
        lexicon, lex_tags = jp_lexer.collect_lexicon(lexer.d, (t["tokensJp"] for t in turns))

    asset_manifest = build_asset_manifest(turns)

    return {
        "scriptId": script_id,
        "episode": episode_meta,
        "totalTurns": len(turns),
        "totalDurationSec": round(clock_sec, 3),
        "translationSources": translation_sources,
        "assetManifest": asset_manifest,
        "turns": turns,
        # Dictionary entries referenced by turns[].tokensJp (JMdict, EDRDG, CC BY-SA 4.0)
        "lexicon": lexicon,
        "lexTags": lex_tags,
    }


def build_asset_manifest(turns: list[dict[str, Any]]) -> dict[str, Any]:
    """Build a deduplicated, firstTurnIndex-ordered manifest of every 3D, 2D, and audio asset in the episode."""
    characters: dict[str, dict[str, Any]] = {}
    backgrounds: dict[str, dict[str, Any]] = {}
    props: dict[str, dict[str, Any]] = {}
    motions: dict[str, dict[str, Any]] = {}
    bgm: dict[str, dict[str, Any]] = {}
    se: dict[str, dict[str, Any]] = {}
    voices: dict[str, dict[str, Any]] = {}

    for turn in turns:
        idx = turn["index"]
        for snap in (turn["stateBefore"], turn["stateAfter"]):
            bg = snap.get("background") or {}
            bg_url = bg.get("url")
            if bg_url and bg_url not in backgrounds:
                backgrounds[bg_url] = {
                    "bgId": bg.get("bgId"),
                    "url": bg_url,
                    "firstTurnIndex": idx,
                }

            aud = snap.get("audio") or {}
            bgm_url = aud.get("bgmUrl")
            if bgm_url and bgm_url not in bgm:
                bgm[bgm_url] = {
                    "id": aud.get("bgmId"),
                    "url": bgm_url,
                    "firstTurnIndex": idx,
                }
            for amb in aud.get("ambience") or []:
                amb_url = amb.get("url")
                if amb_url and amb_url not in se:
                    se[amb_url] = {
                        "id": amb.get("id"),
                        "url": amb_url,
                        "firstTurnIndex": idx,
                    }

            for c in (snap.get("characters") or {}).values():
                cid = c.get("costumeId")
                glb_url = c.get("glbUrl")
                if cid and glb_url and cid not in characters:
                    characters[cid] = {
                        "name": c.get("name"),
                        "nameEn": c.get("nameEn"),
                        "costumeId": cid,
                        "glbUrl": glb_url,
                        "materialsUrl": re.sub(r"\.glb$", "_materials.json", glb_url),
                        "emotionDataUrl": c.get("emotionDataUrl"),
                        "eyeHighlightUrl": c.get("eyeHighlightUrl"),
                        "firstTurnIndex": idx,
                    }
                m_url = c.get("motionUrl")
                if m_url and m_url not in motions:
                    motions[m_url] = {
                        "id": c.get("motionId"),
                        "url": m_url,
                        "firstTurnIndex": idx,
                    }

            hand_props = [i for c in (snap.get("characters") or {}).values() for i in (c.get("items") or {}).values()]
            for p in [*(snap.get("props") or {}).values(), *hand_props]:
                pid = p.get("id")
                p_glb = p.get("glbUrl")
                if pid and p_glb and pid not in props:
                    glb_urls = [p_glb, *(p.get("extraGlbUrls") or [])]
                    tex_dir = p.get("textureDir") or ""
                    tex_urls = sorted({
                        f"{tex_dir}{tex_file}"
                        for entry in (p.get("textureMap") or {}).values()
                        for tex_file in (entry or {}).values()
                        if tex_file
                    })
                    props[pid] = {
                        "id": pid,
                        "glbUrls": glb_urls,
                        "textureUrls": tex_urls,
                        "firstTurnIndex": idx,
                    }

        for ev in (turn.get("preEvents") or []) + (turn.get("intraEvents") or []):
            m_url = ev.get("motionUrl")
            if m_url and m_url not in motions:
                motions[m_url] = {
                    "id": ev.get("motionId"),
                    "url": m_url,
                    "firstTurnIndex": idx,
                }
            se_url = ev.get("seUrl")
            if se_url and se_url not in se:
                se[se_url] = {
                    "id": ev.get("seId"),
                    "url": se_url,
                    "firstTurnIndex": idx,
                }

        v_url = turn.get("voiceUrl")
        if v_url and v_url not in voices:
            voices[v_url] = {
                "id": turn.get("voiceId"),
                "url": v_url,
                "firstTurnIndex": idx,
            }

    char_list = list(characters.values())
    bg_list = list(backgrounds.values())
    prop_list = list(props.values())
    motion_list = list(motions.values())
    bgm_list = list(bgm.values())
    se_list = list(se.values())
    voice_list = list(voices.values())

    return {
        "characters": char_list,
        "backgrounds": bg_list,
        "props": prop_list,
        "motions": motion_list,
        "audio": {
            "bgm": bgm_list,
            "se": se_list,
            "voices": voice_list,
        },
        "counts": {
            "characters": len(char_list),
            "backgrounds": len(bg_list),
            "props": len(prop_list),
            "motions": len(motion_list),
            "bgm": len(bgm_list),
            "se": len(se_list),
            "voices": len(voice_list),
            "total": (
                len(char_list)
                + len(bg_list)
                + len(prop_list)
                + len(motion_list)
                + len(bgm_list)
                + len(se_list)
                + len(voice_list)
            ),
        },
    }


# Hand-written catalog text for the first parts (kept over the story index's wording).
EPISODE_OVERRIDES: dict[str, dict[str, str]] = {
    e["scriptId"]: e
    for e in [
        {
            "scriptId": "10300101",
            "seriesId": "103001",
            "term": "103rd Term (2023)",
            "month": "April",
            "seriesTitleJp": "第1話『花咲きたい！』",
            "seriesTitleEn": "Episode 1: \"I Want to Bloom!\"",
            "partTitleJp": "PART 1",
            "partTitleEn": "PART 1 — Arrival in Kanazawa & Bus Ride",
            "descriptionJp": "花咲く高校生活を夢見る花帆。入学した蓮ノ空女学院は思い描いていた環境とはほど遠かったが、スクールアイドルクラブの梢と出会い……。",
            "descriptionEn": "Dreaming of a blooming high school life, Kaho boards the bus from Kanazawa Station alongside fellow first-year Sayaka Murano—only to discover Hasunosora is deep in the mountains.",
        },
        {
            "scriptId": "10300102",
            "seriesId": "103001",
            "term": "103rd Term (2023)",
            "month": "April",
            "seriesTitleJp": "第1話『花咲きたい！』",
            "seriesTitleEn": "Episode 1: \"I Want to Bloom!\"",
            "partTitleJp": "PART 2",
            "partTitleEn": "PART 2 — Fateful Encounter with Kozue",
            "descriptionJp": "厳格な寮の規則に絶望し脱獄を企てる花帆は、夜の学院で舞い踊る乙宗梢と出会う。",
            "descriptionEn": "Despairing over the strict dorm rules, Kaho attempts a 'jailbreak' and encounters Kozue Otomune practicing as a school idol.",
        },
    ]
}
STORY_INDEX_PATH = PUBLIC_DATA_DIR / "story_index.json"


def ordinal(n: int) -> str:
    return f"{n}{'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def episode_metadata(script_ids: list[str]) -> dict[str, dict[str, str]]:
    """Catalog metadata per script from the story index (the game's AdvSeries / AdvDatas tables,
    scripts/build_story_index.py), with EPISODE_OVERRIDES on top."""
    index = json.loads(STORY_INDEX_PATH.read_text(encoding="utf-8")) if STORY_INDEX_PATH.exists() else {"series": []}
    parts = {p["scriptId"]: (s, p) for s in index["series"] for p in s["parts"]}
    out = {}
    for sid in script_ids:
        meta = {"scriptId": sid, "seriesId": sid[:6], "term": "", "month": "", "seriesTitleJp": "",
                "seriesTitleEn": sid, "partTitleJp": "", "partTitleEn": "", "descriptionJp": "", "descriptionEn": ""}
        if sid in parts:
            s, p = parts[sid]
            term = re.match(r"(\d+)", s.get("yearText") or "")
            meta.update({
                "seriesId": str(s["id"]),
                "term": f"{ordinal(int(term.group(1)))} Term ({s['fiscalYear']})" if term else (s.get("yearText") or ""),
                "month": s.get("monthText") or "",
                "seriesTitleJp": s.get("title") or "",
                "seriesTitleEn": s.get("titleEn") or s.get("title") or "",
                "partTitleJp": p.get("label") or "",
                "partTitleEn": p.get("titleEn") or p.get("label") or "",
                "descriptionJp": s.get("description") or "",
                "descriptionEn": s.get("descriptionEn") or "",
            })
        else:
            print(f"[WARN] {sid} isn't in {STORY_INDEX_PATH.name}: catalog text left empty")
        meta.update(EPISODE_OVERRIDES.get(sid, {}))
        out[sid] = meta
    return out


def resolve_script_ids(ids: list[str], catalog_path: Path) -> list[str]:
    """8-digit script ids as given, 6-digit series ids expanded to the series' parts in the story
    index (script ids don't always start with their series id: 102001's parts are 10250101-08,
    and 103012 opens with 10301191); none = every part the catalog already has (rebuild what's
    compiled)."""
    if not ids:
        if catalog_path.exists():
            return [e["scriptId"] for e in json.loads(catalog_path.read_text(encoding="utf-8"))["episodes"]]
        return list(EPISODE_OVERRIDES)
    out: list[str] = []
    series: dict[str, list[str]] | None = None
    for i in ids:
        if re.fullmatch(r"\d{6}", i):
            if series is None:
                index = json.loads(STORY_INDEX_PATH.read_text(encoding="utf-8")) if STORY_INDEX_PATH.exists() else {"series": []}
                series = {str(s["id"]): [p["scriptId"] for p in s["parts"]] for s in index["series"]}
            if i not in series:
                raise SystemExit(f"series {i} isn't in {STORY_INDEX_PATH.name}")
            out += series[i]
        elif re.fullmatch(r"\d{8}", i):
            out.append(i)
        else:
            raise SystemExit(f"not a script id (8 digits) or series id (6 digits): {i}")
    return list(dict.fromkeys(out))


def main() -> None:
    import argparse

    ap = argparse.ArgumentParser(description="Compile story scripts into the reader's scenario JSON.")
    ap.add_argument("ids", nargs="*", help="script ids (10300101) or series ids (103001); "
                    "none = rebuild every part already in the catalog")
    args = ap.parse_args()
    PUBLIC_DATA_DIR.mkdir(parents=True, exist_ok=True)
    scenarios_dir = PUBLIC_DATA_DIR / "scenarios"
    scenarios_dir.mkdir(parents=True, exist_ok=True)

    model_ctx = json.loads((DATA_CACHE_DIR / "model_viewer_context.json").read_text(encoding="utf-8"))
    assets_by_id = {a["id"]: a for a in model_ctx["data"]["assets"]}

    motions_meta_path = PUBLIC_ASSETS_DIR / "3d/metadata/motions.json"
    if not motions_meta_path.exists():
        motions_meta_path = DATA_CACHE_DIR / "motions_meta.json"
    motions_list = json.loads(motions_meta_path.read_text(encoding="utf-8")) if motions_meta_path.exists() else []
    if isinstance(motions_list, dict):
        motions_list = (motions_list.get("data") or {}).get("motions") or motions_list.get("motions") or []
    motions_meta_by_id = {m["id"]: m for m in motions_list if isinstance(m, dict) and "id" in m}

    # official Japanese titles of the few tracks that have one on record (from hasu-dub's bgm_map.json)
    bgm_titles_path = DATA_CACHE_DIR / "bgm_titles.json"
    bgm_titles = json.loads(bgm_titles_path.read_text(encoding="utf-8")) if bgm_titles_path.exists() else {}

    lexer = load_lexer()

    catalog_path = PUBLIC_DATA_DIR / "catalog.json"
    script_ids = resolve_script_ids(args.ids, catalog_path)
    metadata = episode_metadata(script_ids)
    catalog_entries = []
    failed: list[str] = []
    for sid in script_ids:
        ep = metadata[sid]
        slug = slug_for_script_id(sid)
        ep = {"slug": slug, **ep}
        print(f"Compiling scenario {slug} ({sid}: {ep['seriesTitleEn']} - {ep['partTitleEn']})...")
        try:
            compiled = compile_script(sid, ep, assets_by_id, motions_meta_by_id, bgm_titles, lexer)
        except Exception as e:  # noqa: BLE001 - report it and build the other parts
            print(f"  [FAIL] {slug}: {e!r}")
            failed.append(sid)
            continue
        compiled = {"slug": slug, **compiled}
        out_path = scenarios_dir / f"{slug}.json"
        out_path.write_text(json.dumps(compiled, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        legacy_path = scenarios_dir / f"{sid}.json"  # files used to be named by script id
        if legacy_path != out_path and legacy_path.exists():
            legacy_path.unlink()
        print(
            f"  -> Wrote {out_path.relative_to(ROOT_DIR)} "
            f"({compiled['totalTurns']} turns, {len(compiled['translationSources'])} translation sources, "
            f"{compiled['assetManifest']['counts']['total']} unique assets, "
            f"{len(compiled['lexicon'])} dictionary entries)"
        )
        catalog_entries.append({
            **ep,
            "totalTurns": compiled["totalTurns"],
            "totalDurationSec": compiled["totalDurationSec"],
            "translationSources": compiled["translationSources"],
            "assetCounts": compiled["assetManifest"]["counts"],
            "castCharacters": compiled["assetManifest"]["characters"],
            "initialBackgroundUrl": (
                compiled["assetManifest"]["backgrounds"][0]["url"]
                if compiled["assetManifest"]["backgrounds"]
                else None
            ),
        })

    # merge with the parts compiled earlier, in story order (the index's series and part order)
    previous = json.loads(catalog_path.read_text(encoding="utf-8"))["episodes"] if catalog_path.exists() else []
    merged = {e["scriptId"]: e for e in previous}
    merged.update({e["scriptId"]: e for e in catalog_entries})
    index = json.loads(STORY_INDEX_PATH.read_text(encoding="utf-8")) if STORY_INDEX_PATH.exists() else {"series": []}
    order = {p["scriptId"]: i for i, p in enumerate(p for se in index["series"] for p in se["parts"])}
    episodes = sorted(merged.values(), key=lambda e: (order.get(e["scriptId"], len(order)), e["scriptId"]))
    catalog_path.write_text(json.dumps({"episodes": episodes}, ensure_ascii=False, indent=2), encoding="utf-8")
    if failed:
        print(f"[WARN] {len(failed)} part(s) failed to compile: {' '.join(failed)}")
    print(f"Wrote catalog to {catalog_path.relative_to(ROOT_DIR)}")

    if MISSING_ASSETS:
        print(
            f"\n[WARN] {len(MISSING_ASSETS)} referenced asset(s) are not in public/assets "
            "(missing voice clips play unvoiced, missing props are left off the stage):"
        )
        for rel, sid in sorted(MISSING_ASSETS.items()):
            print(f"  {sid}  {rel}")
    if failed:
        sys.exit(1)  # the catalog is written, but a part didn't compile


if __name__ == "__main__":
    main()
