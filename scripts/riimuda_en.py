#!/usr/bin/env python3
"""Riimuda's English transcripts: loader, episode-to-part segmentation and credits.

Riimuda translated the story from 103 Episode 9 to the end of the 105th term, plus the bonus
chapters "Be Cera-fish" and "Water the flowers", one Pastebin paste per episode
(https://pastebin.com/u/kahokozusaikou). Pastebin is blocked on this Mac, so the pastes are cached
verbatim in `data_cache/riimuda/<pasteKey>.txt` (fetched elsewhere; see NOTES.md there) and that
cache is the source of truth.

A paste is a speaker-named transcript: a short preamble, a `====` rule, then `Speaker: text`
lines whose tab-indented continuations are further lines by the same speaker (each is about one
game line), with `PART n` markers that don't always match the game's parts (interludes and EDs
often have none). `index` segments every episode into our parts once, against the compiled
scenarios, and writes the row ranges to `data_cache/riimuda_index.json`; the build then aligns a
part's rows to its lines like Idol Story's (`idolst_en.align_idolst_turns`).

Usage: uv run scripts/riimuda_en.py index     (after the episode's parts are compiled)
"""

from __future__ import annotations

import csv
import difflib
import json
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from idolst_en import _norm_speaker  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / "data_cache" / "riimuda"
INDEX_PATH = ROOT / "data_cache" / "riimuda_index.json"
STORY_INDEX_PATH = ROOT / "public" / "data" / "story_index.json"
SCENARIO_DIR = ROOT / "public" / "data" / "scenarios"
HOMEPAGE = "https://pastebin.com/u/kahokozusaikou"

# paste -> AdvSeries, from the paste titles in data_cache/riimuda/index.tsv: the unlabelled
# "Episode 9..18" are the 103rd term; the bonus chapters are the story index's 200001/200002.
TITLE_SERIES = [
    (re.compile(r"104th Episode (\d+)\b"), lambda m: f"104{int(m.group(1)):03d}"),
    (re.compile(r"105th Episode (\d+)\b"), lambda m: f"105{int(m.group(1)):03d}"),
    (re.compile(r"(?<!th )Episode (\d+)\b"), lambda m: f"103{int(m.group(1)):03d}"),
    (re.compile(r"Be Cera-fish"), lambda m: "200002"),
    (re.compile(r"Water the flowers"), lambda m: "200001"),
]
PART_MARKER = re.compile(r"^PART\s*[\w.]+:?\s*$", re.I)
SPEAKER_LINE = re.compile(r"^([^\t:][^:]{0,40}):\s?(.*)$")


def paste_index() -> list[dict[str, str]]:
    with open(CACHE_DIR / "index.tsv", encoding="utf-8", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def series_for_title(title: str) -> str | None:
    for pattern, to_id in TITLE_SERIES:
        if m := pattern.search(title):
            return to_id(m)
    return None


def parse_paste(text: str) -> tuple[list[dict[str, str]], list[int]]:
    """Rows `{speaker, text}` (one per transcript line) and the row index of each PART marker."""
    lines = text.splitlines()
    start = next((i + 1 for i, line in enumerate(lines) if re.fullmatch(r"=+", line.strip())), 0)
    rows: list[dict[str, str]] = []
    markers: list[int] = []
    speaker = ""
    for line in lines[start:]:
        s = line.strip()
        if not s:
            continue
        if PART_MARKER.match(s):
            markers.append(len(rows))
            continue
        m = SPEAKER_LINE.match(line)
        if m and not line.startswith(("\t", " ")):
            speaker = m.group(1).strip()
            s = m.group(2).strip()
        rows.append({"speaker": speaker, "text": s})
    return rows, markers


def segment_episode(part_turns: list[list[dict[str, Any]]], rows: list[dict[str, str]],
                    markers: list[int]) -> list[tuple[int, int]]:
    """Row range [start, end) of each part: align the episode's rows to all its parts' lines by
    speaker, cut where a part's first line lands, and move a cut onto a PART marker within 3 rows."""
    ours = [_norm_speaker(t.get("speakerEn") or t.get("speakerJp") or "") for p in part_turns for t in p]
    theirs = [_norm_speaker(r["speaker"]) for r in rows]
    turn_to_row: dict[int, int] = {}
    for a, b, n in difflib.SequenceMatcher(None, ours, theirs, autojunk=False).get_matching_blocks():
        for k in range(n):
            turn_to_row[a + k] = b + k
    cuts = [0]
    first = 0
    for p in part_turns[:-1]:
        first += len(p)
        # the row of the part's first matched line, minus the unmatched lines before it
        after = next((t for t in range(first, len(ours)) if t in turn_to_row), None)
        row = turn_to_row[after] - (after - first) if after is not None else len(rows)
        row = min(max(row, cuts[-1]), len(rows))
        near = [m for m in markers if abs(m - row) <= 3 and m >= cuts[-1]]
        cuts.append(min(near, key=lambda m: abs(m - row)) if near else row)
    cuts.append(len(rows))
    return list(zip(cuts, cuts[1:]))


def build_index() -> dict[str, Any]:
    story = json.loads(STORY_INDEX_PATH.read_text(encoding="utf-8"))
    series = {str(s["id"]): s for s in story["series"]}
    out: dict[str, Any] = {}
    for p in paste_index():
        sid = series_for_title(p["paste_title"])
        if sid not in series:
            print(f"  [skip] {p['paste_key']} {p['paste_title']!r}: not a story-index series")
            continue
        rows, markers = parse_paste((CACHE_DIR / f"{p['paste_key']}.txt").read_text(encoding="utf-8"))
        parts = series[sid]["parts"]
        part_turns = [json.loads((SCENARIO_DIR / f"{q['slug']}.json").read_text(encoding="utf-8"))["turns"]
                      for q in parts]
        for q, turns, (a, b) in zip(parts, part_turns, segment_episode(part_turns, rows, markers)):
            out[q["scriptId"]] = {"paste": p["paste_key"], "url": p["url"], "rows": [a, b]}
        print(f"  {sid} <- {p['paste_key']}: {len(rows)} rows into {len(parts)} parts")
    return out


def load_riimuda(script_id: str) -> dict[str, Any] | None:
    """Riimuda's rows for one part (per data_cache/riimuda_index.json), with source metadata."""
    if not INDEX_PATH.exists():
        return None
    entry = json.loads(INDEX_PATH.read_text(encoding="utf-8")).get(script_id)
    if not entry:
        return None
    rows, _ = parse_paste((CACHE_DIR / f"{entry['paste']}.txt").read_text(encoding="utf-8"))
    a, b = entry["rows"]
    return {
        "url": entry["url"],
        "homepage": HOMEPAGE,
        "credits": [{"role": "Translation", "people": [{"name": "Riimuda", "url": HOMEPAGE}]}],
        "attribution": "Riimuda",
        "note": "Unofficial English fan translation (Riimuda's subbing documents; \"use as you will\").",
        "rows": rows[a:b],
    }


def main() -> None:
    if sys.argv[1:] != ["index"]:
        sys.exit(__doc__)
    index = build_index()
    INDEX_PATH.write_text(json.dumps(index, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{len(index)} parts -> {INDEX_PATH.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
