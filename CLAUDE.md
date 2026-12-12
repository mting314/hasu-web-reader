# hasu-web-reader — notes for agents

## What this is for

*Link! Like! Love Live!* (Hasunosora) is over. This site lets people re-watch the game's story
(a bilingual 3D story reader, `index.html`) and its streamed lives, Fes×LIVE and With×MEETS (a 3D
choreo viewer, `live.html`), the way the game showed them.

- **Faithful to the game, built only from the game's own data.** Assets, behaviour and numbers come
  from the dump and the game's code, not from eyeballing archive videos. If the data for something
  isn't in the dump, leave it out and say so (a badge, a note); don't invent it.
- **Shared links opened on phones come first.** Someone taps a link on their phone and it just
  works: loads fast, fits the screen, nothing off the edge.
- **YouTube is the reference for the player** (controls over the picture, tap to show/hide, double
  tap to skip, the play bar in one row). Cleista (`pjsk.cleista.cc`) is the reference for the
  story reader.
- **UI copy reads like a person wrote it.** Short labels and icons; no long tooltips explaining
  internals.

## Ground rules

- **Never pull from or reference hamproductions' `llll-card` GCS bucket.** Missing assets are
  exported from the raw game data and uploaded to `gs://hasu-web-reader-assets`.
- **Never commit game data**: `public/assets/`, `data-inspect/`, `.inspect-tmp/`,
  `data_cache/jmdict/`, `docs/media/` are git-ignored. Images and videos for docs go to the public
  docs bucket (`scripts/upload_docs_media.sh`; link
  `https://storage.googleapis.com/hasu-web-reader-docs/docs/media/<file>`).
- **Read the game's code before guessing a behaviour** (blend times, what a command argument means,
  packet layouts): grep `dump.cs` for the class and disassemble the method (`docs/game-data.md`).
  Don't brute-force it from data or tune it by eye. For what Unity itself does, Unity 2022.3.62f2
  loads the game's bundles.
- **Don't reinvent Unity, glTF or three.js.** Read the costume prefab's `MonoBehaviour`s
  (`3d_costume_<id>`, not just the `__*.fbx` bundles). Write glTF with `pygltflib` / `trimesh` (or AssetRipper,
  AssetStudioMod, headless Unity with glTFast / UniGLTF), not by extending `GlbBuilder`'s
  `struct.pack` writer. Keep bone animation inside `THREE.AnimationMixer`
  (`THREE.AnimationUtils.makeClipAdditive` for additive layers). Use `@pixiv/three-vrm-springbone`
  for spring bones and colliders and `@pixiv/three-vrm-animation` for full humanoid retargeting,
  not custom solvers. Get C# and protobuf schemas from `dump.cs` (Il2CppDumper / AssetRipper) and
  decode with `protobuf` / `protoc --decode_raw`; don't guess schemas from hex dumps.
- **Check rendering in the real viewers** (VS Code browser, Chrome over CDP, phone emulators;
  `docs/dev-environment.md`), never with CPU renderers like `scripts/render_motion_preview.py`.
- **Validate against the raw data itself**, never against third-party exports.
- Python is uv: `uv run scripts/<name>.py`; `uv run python -I` for ad-hoc code that reads the dump
  (untrusted data).

## Workflow

- **Other agents run in this repo at the same time.** Work in your own worktree off an up-to-date
  `origin/main` (`git fetch` first); don't edit the main checkout. Run exporters from up-to-date
  code too: stale checkouts have overwritten good exports in the bucket before.
- **When a change is done:** open a PR, run `/code-review` on it and fix what it finds, wait for CI
  to pass, then merge it yourself (squash), delete the branch and remove your worktree. Docs-only
  changes may go straight to `main`.
- **Side quests stay off `main`**, on their own branches: VR/Quest, SIFAS motion, the otaku-mode
  live player, Project Sekai cast swaps and videos.
- **After writing to the bucket**, regenerate and commit `src/assetVersions.ts`
  (`upload_assets_gcs.sh` / `update_store_manifest.sh` do it; a direct `gcloud storage cp` doesn't:
  run `uv run scripts/update_asset_versions.py`) and deploy, or browsers keep the old files for up
  to 6 days. Upload only what changed.
- **Keep the docs current in the same change**: `docs/asset-server.md` when bucket folders, the
  signer's config/IAM, the upload scripts or `src/remoteAssets.ts` change (a hook reminds you);
  `docs/monitoring.md` when the signer's log events or the admin site change; the topic doc below
  for what you learned about the game. Record facts with numbers and dates, not "always"/"never".

## Where to read more

- `docs/game-data.md`: the raw dumps, opening bundles, ids, decoding raw assets, the game's code
  (5.1.0 Il2Cpp dump) and how to disassemble a method.
- `docs/story-reader.md`: costumes, motions, expressions, materials and shaders, audio, story
  script commands, the scenario build, translations, bookmarks, Cleista, known gaps.
- `docs/live-viewer.md`: which lives exist, ALST and MRS recordings, With×MEETS and subtitles,
  cameras, venues, lighting and moving lights, the archive list, the cast editor.
- `docs/asset-server.md`: the bucket, the `hasu-asset-signer` service, uploading, asset versions
  and caching, shared clips.
- `docs/monitoring.md`: the private `hasu-admin` site and Cloud Monitoring alerts.
- `docs/dev-environment.md`: running the app, browser and phone checks on this Mac.
- `docs/choreo-viewer-performance.md` and `docs/choreo-viewer-followups.md` (measured optimizations,
  open follow-ups), `docs/missing-archive-data.md` (what no dump has), `docs/unity-crash-course.md`
  (Unity concepts for newcomers).

Code comments that cite "CLAUDE.md, <section>" mean the section of that name in these docs.
