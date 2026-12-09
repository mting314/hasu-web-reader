#!/usr/bin/env python3
"""Give the song timelines of live index.json files their official Japanese and English titles.

The titles come from llernote's song database (mting314/llernote, data/song-info.json: `name`,
`englishName`), so the choreo viewer's setlist and chapter markers show the same English titles as
llernote (titleEn, with titleJa underneath when it differs):

  gh api -H "Accept: application/vnd.github.raw" repos/mting314/llernote/contents/data/song-info.json > song-info.json

A song timeline's label is either the archive's chapter title (`Dream Believers（104期Ver.）`,
`みらくらぱーく！ / ノンフィクションヒーローショー`, `AURORA FLOWER / 蓮ノ空女学院スクールアイドルクラブ`) or, for
lives labelled from their timeline bundles (live_setlist.py), the romanized timeline stem
(`hajimarinohaneoto_2510`). A chapter title is split on " / " (artist and song, either order) and
each part matched on the Japanese name; a version suffix (`（104期NEW Ver.）`) is kept, in English
(`(104th NEW Ver.)`). A stem is matched on the romanized English title. Only Hasunosora songs
(series 6) are considered. Timelines that match nothing (Overture, unknown songs) keep their label;
the script lists them.

Usage: live_song_titles.py song-info.json <index.json> [...]   (rewrites each index.json in place)
"""
from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path

HASUNOSORA = 6
VERSION = re.compile(r"\s*[（(]\s*(.*?)\s*Ver\.?\s*[)）]\s*$", re.I)


def norm_ja(s: str) -> str:
    """Japanese title key: NFKC (full-width ＆！ → &!), no spaces, case-folded."""
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", s)).casefold()


def norm_romaji(s: str) -> str:
    """Romanized key, as the timeline stems spell titles: ℃ → c, letters and digits only."""
    return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKC", s).replace("°C", "c").lower())  # NFKC: ℃ → °C


def ordinal(n: int) -> str:
    return f"{n}{'th' if 10 <= n % 100 <= 20 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def english_version(v: str) -> str:
    """`104期NEW` → `104th NEW Ver.`, `105期` → `105th Ver.`, `SAKURA` → `SAKURA Ver.`."""
    v = re.sub(r"(\d+)期", lambda m: f"{ordinal(int(m.group(1)))} ", v)
    v = re.sub(r"\s+", " ", v).strip()
    return f"{v} Ver."


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    songs = [s for s in json.loads(Path(sys.argv[1]).read_text()) if HASUNOSORA in (s.get("seriesIds") or [])]
    songs.sort(key=lambda s: s.get("releasedOn") or "")  # two songs with the same key: the latest wins
    by_ja = {norm_ja(s["name"]): s for s in songs}
    by_romaji = {norm_romaji(s.get("englishName") or ""): s for s in songs if s.get("englishName")}

    def match(label: str) -> dict | None:
        if re.fullmatch(r"[a-z0-9_]+_\d{4}", label):  # a timeline stem
            key = norm_romaji(re.sub(r"_\d{4}$", "", label))
            s = by_romaji.get(key)
            if s is None and key:
                # a stem that shortens the title (`blast` for BLAST!!, `sangenshoku` for Ima, Kako, Mirai no
                # Sangenshoku), if only one song fits
                for fits in (str.startswith, str.endswith):
                    hits = [v for k, v in by_romaji.items() if fits(k, key)]
                    if len(hits) == 1:
                        s = hits[0]
                        break
            return {"songId": s["id"], "titleJa": s["name"], "titleEn": s.get("englishName") or s["name"]} if s else None
        for part in re.split(r"\s*[/／]\s*", label):
            m = VERSION.search(part)
            base, version = (part[: m.start()], m.group(1)) if m else (part, "")
            s = by_ja.get(norm_ja(base))
            if s:
                en = s.get("englishName") or s["name"]
                # the database's own spelling (half/full-width as llernote has it), plus the version
                ja = f"{s['name']}{m.group(0).strip()}" if m else s["name"]
                en = f"{en} ({english_version(version)})" if version else en
                # `Trick ＆ Cute` / `Trick & Cute` is the same title: no second line for it in the viewer
                return {"songId": s["id"], "titleJa": en if norm_ja(ja) == norm_ja(en) else ja, "titleEn": en}
        return None

    for path in map(Path, sys.argv[2:]):
        live = json.loads(path.read_text())
        unmatched = []
        for tl in live["timelines"]:
            if tl.get("kind") != "song":
                continue
            for k in ("songId", "titleJa", "titleEn"):
                tl.pop(k, None)
            hit = match(tl.get("label") or "")
            if hit:
                tl.update(hit)
            else:
                unmatched.append(tl.get("label"))
        path.write_text(json.dumps(live, indent=1, ensure_ascii=False))
        named = [tl["titleEn"] for tl in live["timelines"] if tl.get("titleEn")]
        print(f"{path.parent.name if path.name == 'index.json' else path.stem}: {len(named)} titled"
              + (f", unmatched: {unmatched}" if unmatched else ""))


if __name__ == "__main__":
    main()
