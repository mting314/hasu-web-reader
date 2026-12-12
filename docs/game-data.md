# The game's data and code

Where the raw game data comes from, how to open it, the ids it uses, and how to read the game's
own code. Everything here is git-ignored game data under `data-inspect/` and `.inspect-tmp/`;
never commit it. The bucket that stores and serves our exports is in `docs/asset-server.md`.

## Where assets come from

| Layer | What it is |
| --- | --- |
| Raw game data (`data-inspect/`) | Dumps of the game's asset server `assets.link-like-lovelive.app`: `llll-assets-ios.7z` (Unity asset bundles) and `llll-assets-raw.7z` (audio/text/video); the other dumps (`android`, `feslive`, `with_meets`, …) are in the bucket's `dump/`. `ios-full/ios/` is fully extracted (49,007 bundles, hashed names like `ios/tq/tq374hp…`). |
| Bundle index (`.inspect-tmp/ios_index.jsonl`) | One JSON line per bundle: `file`, `cabs`, `deps`, `containers` (asset ids such as `mot_00_01060`), `types` (Unity object counts). Grep it to find which bundle holds an asset. |
| hamproductions' asset index | `data_cache/model_viewer_context.json` (asset id → `glbPath`, `textureDir`, `textures`, `textureMap`, `extraGlbs`, `metadata.characterName`). Only the 10 early props still in their files use it now (see `docs/story-reader.md`, "Known gaps"); every costume and motion is our own export. Never fetch from their `llll-card` bucket. |
| Our store | `public/assets/` ⇄ `gs://hasu-web-reader-assets` (same layout; `docs/asset-server.md`). `scripts/update_store_manifest.sh` lists the bucket's voice clips, icons, motions and props into `data_cache/asset_store_manifest.txt` (committed), which the scenario build checks instead of the local cache; re-run it after uploading. |

**Where the dumps come from.** The community MEGA folder
`https://mega.nz/folder/ODpmFLjC#y0cayHNmpPBiUImPhQVR4w` has `Assets/` (the 7z dumps and
`archive/`; our older link `KSQ2GAjA` is this subfolder), `Metadata/` (resource catalogs, the API's
archive / gacha details, the 5.1.0 masterdata schema), `Captures/` (HAR files), `Apps/` (decrypted
IPAs/APKs for 4.12.0, 5.0.1 and 5.1.0) and `Patches/`. `.inspect-tmp/tools/mega/mega_folder.py
list|get` downloads single files. The metadata we use is in `data-inspect/mega-metadata/`.

## Ids

- **Script ids** `TTTEEEPP`: `10300101` = 103rd term, episode 001, part 01. URL/data-file slug
  `103-ep1-part1` (`src/storySlug.ts`, `slug_for_script_id` in `scripts/build_scenarios.py`).
- **Character ids**: 1031 Kaho, 1032 Sayaka, 1033 Rurino, 1021 Kozue, 1022 Tsuzuri, 1023 Megumi,
  1041 Ginko, 1042 Kosuzu, 1043 Hime, 1051 Izumi, 1052 Ceras, 1011 Sachi; NPCs use 9xxx
  (9009 = the dorm mother, 寮母).
- **Costume ids** `3d_costume_1001<charId><variant>`: `3d_costume_1001103101` = Kaho in the
  school uniform used in episode 1. Unity names: `SCSch011Kah` (body), `SCSch011Kah_Face_normal`.

## Working with the raw data

**Python tooling is uv.** `pyproject.toml` pins `UnityPy==1.25.4` and numpy (the `data`
group adds `wordfreq` for rebuilding `data_cache/wordfreq_ja.json`). Run scripts with
`uv run scripts/<name>.py …`, and use `uv run python -I` for ad-hoc code that reads the dump
(it's untrusted data). `npm run build-scenarios` / `cache-assets` already go through uv.

**Opening bundles.** The iOS bundles start with a 2-byte prefix (`AB 00`) before the
`UnityFS` signature, so UnityPy can't open the files as they are: strip the prefix and load the bytes
(`BundleIndex.load_env` in `scripts/unity_assets.py`). Find the bundle for an asset id with the
index (`containers`); rebuild the index with
`uv run scripts/build_bundle_index.py .inspect-tmp/ios_index.jsonl data-inspect/ios-full/ios`.
Clips and Avatars are self-contained; meshes and materials reference other bundles through
`deps` (CAB names, `BundleIndex.by_cab`). `read_typetree()` gives plain dicts.

**Story scripts.** The game loads a part as the raw file `story_main_{0:D8}.txt`. The full scripts
(all 398 parts, every stage command) come from `story_main_txt.zip`, sent to the user directly;
unzip it to `data-inspect/story_main_txt/`. A copy is in the bucket (`dump/story_main_txt.zip`).
`scripts/build_scenarios.py`, `export_motions.py`, `export_voices.py`, `export_item_sockets.py` and
`cache_episode_assets.py` read them from `data-inspect/story_main_txt/`. In `llll-assets-raw.7z`
they are among the encrypted raw files (below).

**Decoding raw assets (Hailstorm).** `llll-assets-raw.7z` (`raw/xx/<26 base32 chars>`) is named
and keyed by the resource catalog, which the 7z dumps don't include. The decrypted R2606002 catalog
(client 5.1.0) is in the MEGA folder's `Metadata/Versions/{iOS,Android}/` as `manifest.sqlite`;
we use `data-inspect/mega-metadata/ios/R2606002/manifest.sqlite`. Its
`record(label, type, resource_type, priority, size, checksum, seed)` table covers every raw file.
Verified on 2026-12-07 against the 5.1.0 code: all 5,603 raw records match a dump file of the same
size, and `story_main_10400703.txt` decodes byte-identical to `story_main_txt.zip`. The decoder
(`uv run --group data --with lz4 python -I .inspect-tmp/tools/hailstorm/hailstorm.py <manifest.sqlite> <label> <in> <out>`)
and its notes are in `.inspect-tmp/tools/hailstorm/`.
- File name (`Catalog.Entry.GetRealName`, 5.1.0 RVA 0x4E4AF1C) = lowercase unpadded base32 of
  `MD5(BE64 checksum ‖ BE64 crc64(label) ‖ LEB128 size)`. `HashLib.Crc64` is CRC-64/ECMA
  (poly `0x42F0E1EBA9EA3693`, MSB-first, init 0, no xorout) over the low byte of each UTF-16 char.
  The SQLite stores `checksum`/`seed` as signed int64.
- `resource_type` 128 (CRI `.acb/.awb/.usm`, `.mp4`) is stored plain, which is why
  `extract_cri_banks.py` works without the catalog.
- `resource_type` 192 (`EncodedBin0File`: `.txt/.tsv/.csv/.bytes`; `AssetDecoder.DecodeRaw`):
  `SHA-256(blob64 ‖ BE64 (seed & 0x7fff…) ‖ BE64 crc64(label) ‖ BE32 crc32("raw") ‖ LEB128 size)`.
  Bytes 0–15 are the AES-128 key and 16–31 the IV; decrypt with AES-CBC/PKCS7, then decompress an
  LZ4 frame. `blob64` is a `<PrivateImplementationDetails>` `FieldRVA` array: 5.1.0
  `global-metadata.dat` field-default entry 5121 (it's in `hailstorm.py`). Masterdata `.tsv`
  decode to a binary table format, and rhythm-game `.bytes` charts still look scrambled after this
  step (another layer, not looked at yet).

## The game's code (`data-inspect/client-dump-5.1.0/`)

**`dump.cs` and `libil2cpp.so` must come from the same build**; RVAs differ between versions.

| Path | What it is |
| --- | --- |
| `client-dump-5.1.0/dump.cs` (66 MB) | Il2CppDumper output for client 5.1.0 (the last version): every C# class, field (with offsets), enum, constant and method signature, with each method's `RVA`. No method bodies. |
| `client-dump-5.1.0/libil2cpp.so` (161 MB) | The matching compiled ARM64 game code. Method bodies live here at the RVA from `dump.cs`. |
| `client-dump/dump.cs`, `stringliteral.json` | The older Android **5.0.1** dump, with no matching `.so` (the `hasu-archive-mover` VM it came from is gone). **RVAs in the story sections of `docs/story-reader.md` are 5.0.1's** unless marked 5.1.0: find the method by name in the 5.1.0 `dump.cs` before disassembling. |

The 5.1.0 `global-metadata.dat` (string literals, field default / `FieldRVA` data) is in
`.inspect-tmp/llll-alfa/re/assets/bin/Data/Managed/Metadata/`. The 5.1.0 APK itself (its
`assets/bin/Data/data.unity3d` holds the built-in Unity data: story scene, URP assets,
PlayerSettings, `resources.assets`) is `.inspect-tmp/llll-alfa/dl/L4-5.1.0-localify-patched.apk`.
Script MonoBehaviours there have no type trees: find them by the raw header (GameObject, enabled,
Script PPtr, name) and decode fields in `dump.cs` order.

How to read a method: find it in `dump.cs` (`grep -n "class CharaMotionCommand" …`), take its
RVA, and disassemble that range with
`/usr/bin/objdump -d --start-address=0x… --stop-address=0x… data-inspect/client-dump-5.1.0/libil2cpp.so`.
`.inspect-tmp/tools/hailstorm/dis.py <dump.cs> <libil2cpp.so> <rva>` does the same and names the
`bl` targets. Float literals are `mov w8, #0x…` / `fmov` immediates or loads from `.rodata` (read
them with `struct.unpack('<f')`; the first PT_LOAD, read-only data, maps file offset = VA; the code
segment's file offset is VA − 0x4000). Static fields are reached through `[class + 0xb8]` + the field
offset from `dump.cs`. A global the code loads through `adrp`/`ldr` and passes to
`il2cpp_codegen_initialize_runtime_metadata` is a metadata slot: `slots.py` follows its relocation to
an encoded token (type 5 = string literal, 7 = `FieldRVA`) and `meta.py` reads the literal from
`global-metadata.dat`. Namespaces: `Tecotec.*` = story (ADV) engine, `Inspix.*` = live/3D
characters, `Alst.Protocol` = live-stream protobuf schema, `School.*` = another set of story
commands.

For engine behaviour that isn't in the game's code (what Unity does by default), Unity 2022.3.62f2
(the bundles' version) loads the game's bundles directly; probes live in `.inspect-tmp/unity-bundles/`.
