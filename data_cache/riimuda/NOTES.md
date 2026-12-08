# Riimuda transcripts — fetch notes (Phase A)

Fetched 2026-12-07 (ET) from https://pastebin.com/u/kahokozusaikou by the Muse VM agent
(Pastebin is blocked on the Meta-managed Mac; it is not blocked in the VM).
The profile lists **40 pastes, all on one page** — the pagination block is empty and
`?page=2` returns the same 40, so there is no page 2. Every paste's raw text was saved
unchanged as `<pasteKey>.txt` next to this file; `index.tsv` is the verbatim
key / title / date / URL list.

## Format — good news: NOT subtitles

- Every paste is a **speaker-named transcript**, not `.srt`/`.ass`: `Kaho: …` lines with
  continuation lines indented by tabs. No timestamps. So Phase B uses the
  speaker-sequence alignment path (like Idol Story), not text-similarity alignment.
- Most main-story pastes contain **`PART n` markers** (counts in
  `riimuda_index.provisional.json`). Caution: counts don't always equal the reader's
  part count — e.g. 104 Ep1 has 18 `PART ` lines, 103 Ep9 and Ep16 only 3 — so verify
  each marker against the index part list before cutting on them; fall back to
  concatenated alignment where they don't line up.
- Each paste starts with a 1–3 line preamble ("Copy-paste of our translation document
  for …") before a `====…` rule. Strip the preamble before parsing. Two pastes note
  deviations worth knowing:
  - 103 Ep18 (`4ia3RzGN`): the in-game "Dakishimeru Hanabira" section is not
    transcribed/subtitled in game; Riimuda translated it anyway — expect extra rows
    with no matching game line there.
  - 105 Ep5 (`fgixQ8e0`): the ABYSS section was a VN-style voice-over narrated by
    Izumi, so its format differs.
- 104 Ep10 (`qTG4LAay`) preamble: "Somehow this disappeared from my pastebin? I'm
  reposting it now." — explains any date oddity; content is Ep10 as titled.

## Mapping (see riimuda_index.provisional.json)

- **Main story, 35 pastes, no gaps:** unlabelled "Episode 9–18" = **103009–103018**,
  "104th Episode 1–13" = **104001–104013**, "105th Episode 1–12" = **105001–105012**.
  This covers exactly the promised range (103 Ep9 → end of 105th term).
- **Out of main-story scope (saved anyway, Phase B decides):**
  - 4 **Dream Interlude** chapters: `DwSsW3pS` "Lotus blooming beneath the sunlight"
    (105th-term March), `p2X4aWdZ` "Noto is kind, right down to its soil" (105th-term
    summer), `qMKMaZWt` "Be Cera-fish", `PCd2MvxA` "Water the flowers". These are the
    Dream Interlude side stories Tybantarnusa's site also hosts — if the reader's
    story_index has series for them, they may be mappable after all; they are not
    main-story AdvSeries episodes.
  - 1 side story: `wzQWRTF2` "Haji wa Jinsei no Kakisute" — played at the Bloom
    Garden Party Party Stage (Days 1–2), later posted officially at
    https://www.youtube.com/watch?v=byq4j290Aw4 . Not a main-story episode.
- **Nothing was skipped at fetch time** — no song-lyric, With×MEETS or Fes×LIVE
  pastes exist on the profile; all 40 pastes are story transcripts of some kind.
  The 5 out-of-scope pastes above are the ones Phase B should skip for the
  main-story source (or map separately if the index supports them).
- No pastes exist for the known English gaps (8 Shades of Stars / 102001,
  105-ep5-part7 as a standalone) — as expected, Riimuda does not fill 102001.
  105 Ep5 is covered as a whole episode, so whether it fills the part-7 gap depends
  on the alignment in Phase B.

## Credits / usage terms

- Translator: **Riimuda** — Pastebin account `kahokozusaikou`, YouTube `@Riimuda`.
  Pastes consistently say "**our** translation document / subbing docs **we** used",
  i.e. a small team effort, but **no other person is named anywhere** — no editors,
  timers or proofreaders are credited in any paste preamble, and a grep for
  credit/repost/permission wording across all 40 pastes found no credit request and
  no "don't repost" notice.
- The only usage wording found: 103 Ep11 (`14BYn8ez`) opens "Once again, a direct
  copy-paste from our translation document. **Use as you will**" — permissive.
- Suggested attribution for the source entry: "English (Riimuda)", credit Riimuda
  with homepage https://pastebin.com/u/kahokozusaikou and the per-episode paste URL;
  there is no specific credit line the translator asks for.
- Tybantarnusa's site (https://tybantarnusa.github.io/linklike-story/) links
  Riimuda's YouTube as its source and, per the handoff, uses Riimuda's subs from
  103 Ep10 — a possible non-Pastebin cross-check for Phase B, and the only lead
  for the Dream Interlude / 102nd-term novel material.
