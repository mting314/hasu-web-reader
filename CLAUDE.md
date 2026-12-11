# hasu-web-reader — notes for agents

Bilingual 3D story player for the *Link! Like! Love Live!* activity records (see README for
setup). This file records what we've learned about how the game's assets work.

## Ground rules

- **Never pull from or reference hamproductions' `llll-card` GCS bucket.** Our assets live in
  `public/assets/` locally and in `gs://hasu-web-reader-assets`. Missing assets get exported
  from the raw game data (below) and uploaded, not fetched from third parties.
- **The asset server is documented in `docs/asset-server.md`:** the `gs://hasu-web-reader-assets`
  bucket and how it's organized, access, downloading and uploading, the `hasu-asset-signer` Cloud
  Run service, and how the app loads `/assets/` URLs. Keep it current: when you add or reorganize
  bucket folders, change the signer's config or IAM, or change the upload scripts or
  `src/remoteAssets.ts`, update the doc in the same change.
- **Monitoring is documented in `docs/monitoring.md`:** the private `hasu-admin` site
  (`services/admin/`, Google sign-in + email allowlist) and the Cloud Monitoring metrics, dashboard
  and alerts (`services/monitoring/setup.sh`). When you add log events the signer emits, or change
  what the site reads, update both.
- `public/assets/`, `data-inspect/`, `.inspect-tmp/`, `data_cache/jmdict/` and `docs/media/` are
  git-ignored (game data / tens of GB, renders of game models). Never commit them. Images and
  videos for the docs go to the public docs bucket: `scripts/upload_docs_media.sh` uploads
  `docs/media/` to `gs://hasu-web-reader-docs/docs/media/`, and docs link
  `https://storage.googleapis.com/hasu-web-reader-docs/docs/media/<file>`.
- The user sometimes runs another agent in this repo at the same time. Check `git status`
  before editing shared files; put separate work in a git worktree.
- **Read the game's code before guessing a behavior.** The client's Il2Cpp dump is in
  `data-inspect/client-dump/` (see "The game's code" below). If a question is "how does the game
  do X" (blend times, what a command argument means, packet layouts), grep `dump.cs` for the class
  and disassemble the method. Don't brute-force it from data or tune it by eye.
- **Do not reinvent Unity, glTF, or Three.js from scratch.** Before writing custom solvers,
  binary packers, or renderers, check the game's prefab `MonoBehaviour` data and use canonical
  libraries:
  - **Inspect prefab bundles (`3d_costume_<id>`), not just raw `__*.fbx` bundles.** The `.fbx`
    containers only hold bare imported meshes/transforms/Avatars. The assembled character behavior
    (secondary physics, colliders, twist/helper bone constraints, expression/blink controllers) is
    serialized as `MonoBehaviour` components on the `3d_costume_<id>` prefab bundle and its `.asset`
    / `.controller` dependencies (see "Costume prefabs and MonoBehaviours" below).
  - **glTF / GLB export:** Do not extend `GlbBuilder`'s raw `struct.pack` writer in
    `scripts/unity_assets.py` to hand-pack meshes, skin weights, materials, or morph targets. Use
    `pygltflib` / `trimesh` in Python, or `AssetRipper` / `AssetStudioMod` CLI / headless Unity
    (`2022.3.62f2`, matching the bundle headers) with `glTFast` / `UniGLTF`.
  - **Three.js animation & additive layers:** Use `THREE.AnimationUtils.makeClipAdditive` for
    additive AnimatorController layers (such as Layer 2 `m_breathing@l` at weight 0.5) rather than
    writing custom bone math outside `THREE.AnimationMixer`.
  - **Spring bones, colliders & humanoid retargeting:** Use `@pixiv/three-vrm`
    (`@pixiv/three-vrm-springbone` for `SP_*` bone chains and capsule/sphere colliders driven by
    the exported `MagicaCloth2` parameters; `@pixiv/three-vrm-animation` if moving to full
    normalized humanoid retargeting) instead of writing custom physics or ad-hoc bone solvers.
  - **Visual verification:** Do not build or expand CPU software rasterizers in Python/NumPy
    (like `scripts/render_motion_preview.py`, which does not test the real Three.js shaders,
    mixer, or retargeting). Verify rendering against the real `<StageCanvas />` via headless
    Chromium / Playwright or the user's `--remote-debugging-port` Chrome session.
  - **Binary / protocol inspection (`alst` streams, MonoBehaviours):** Do not hand-roll wire-format
    protobuf parsers or guess schemas from hex dumps. Use `Il2CppDumper` / `AssetRipper` on the
    game binaries/bundles to get exact C# class and protobuf schemas, and use standard `protobuf` /
    `protoc --decode_raw`.

## Where assets come from

| Layer | What it is |
| --- | --- |
| Raw game data (`data-inspect/`) | Dumps of the game's asset server `assets.link-like-lovelive.app`: `llll-assets-ios.7z` (Unity asset bundles), `llll-assets-raw.7z` (audio/text/video), `llll-assets-with_meets.7z`. `data-inspect/README.md` describes the layout. `ios-full/ios/` is fully extracted (49,007 bundles, hashed names like `ios/tq/tq374hp…`). |
| Bundle index (`.inspect-tmp/ios_index.jsonl`) | One JSON line per bundle: `file`, `cabs`, `deps`, `containers` (asset ids such as `mot_00_01060`), `types` (Unity object counts). Grep it to find which bundle holds an asset. |
| Model exports (`data-inspect/model-export/`) | UnityPy exports of costume/face models (`report.json` per model), produced by the scripts in `.inspect-tmp/scripts/`. |
| hamproductions' explorer data | Where the current GLB/audio files originally came from. We only keep their asset **index**, `data_cache/model_viewer_context.json` (asset id → `glbPath`, `textureDir`, `textures`, `textureMap`, `extraGlbs`, `metadata.characterName`), which the build and cache scripts use to map ids to files. |
| Our store | `public/assets/` ⇄ `gs://hasu-web-reader-assets` (same layout). `npm run cache-assets -- <scriptId>` downloads from the bucket; `scripts/upload_assets_gcs.sh <dir>` uploads. `scripts/update_store_manifest.sh` lists the bucket's voice clips, icons, motions and props into `data_cache/asset_store_manifest.txt` (committed), which the build checks instead of the local cache; re-run it after uploading. |

### Bucket

`gs://hasu-web-reader-assets`, project `future-name-201021` (the user's Love Live project,
which also runs ll-bot/ll-predictions; a dedicated project couldn't be created because the
account hit Google's project quota). **Private since 2026-11-25**: no public reads (the
`allUsers` binding was removed), so plain `storage.googleapis.com` URLs return 403 and
`npm run cache-assets` (`scripts/cache_episode_assets.py`) uses authenticated
`gcloud storage cp`. The deployed site (GitHub Pages, `mting314.github.io/hasu-web-reader`, built by
`.github/workflows/deploy-pages.yml`) gets short-lived V4 signed URLs via 302 redirects from
the Cloud Run service `hasu-asset-signer` (`services/asset-signer/`,
`https://hasu-asset-signer-278890546984.us-central1.run.app`), while local dev reads
`public/assets/`. CORS GET/HEAD from `*` is still set, and the signer's redirect sends it too: the live
viewer loads its audio with `crossOrigin="anonymous"` so practice-clip recording (`src/live/recorder.ts`) can
capture it, and without CORS that audio wouldn't load at all.
GLB/JSON are stored gzip-encoded; `.webm` is labelled `audio/webm`.
Objects under the public prefixes have `Cache-Control: public, max-age=604800` (7 days; the upload
script's default since 2026-12-09).
**Asset URLs are versioned per directory**: `remoteAssets.assetUrl` appends `?v=<hash>` from
`src/assetVersions.ts` (generated by `scripts/update_asset_versions.py` from the bucket's MD5s, one entry
per directory, only the signer's public prefixes, so `pjsk/` stays unversioned and unnamed;
`upload_assets_gcs.sh` and `update_store_manifest.sh` run it, a direct `gcloud storage cp` or
`fetch_alst.py` doesn't), and the signer keys its signed URLs on `v` (one cache entry per object). So after
any write to the bucket, **regenerate, commit `src/assetVersions.ts` and deploy**: browsers then request URLs they have never cached.
**Versioned links are stable for 6 days**: the signer signs `v` into the GCS URL and dates it at the start
of the current epoch-aligned 6-day window (7-day expiry), so every instance hands out the same link and
browsers keep files up to 6 days; the 302 is cached for a day (never past the link's expiry). A file
overwritten without regenerating the versions can therefore stay stale for up to 6 days (until the
window rolls over; "Reload latest files" only refreshes what loads through `fetch`, not `<audio>`/`<img>`
textures). Google rotating the signBlob key occasionally changes a link mid-window (one extra download).
Upload only what changed: re-uploading unchanged GLB/JSON bumps their directory's version (gzip
timestamps). Unversioned requests (`pjsk/`, pages older than #51) keep
1-hour links re-signed every 45 min with a 15-min 302. Only file paths (last segment has an extension) are versioned; URLs built by joining a bucket base and
a file name get their version when they pass through `assetUrl` (three's URL modifier, the fetch
wrapper); `<img>`/`<audio>` `src`s built that way must call `assetUrl` themselves. Code that derives a
sibling URL from an asset URL must keep the query (`x.glb?v=…` → `x_materials.json?v=…`). `public/data`
URLs carry the build id (`dataUrl`, `?b=`).

`archive/` in the bucket holds the Fes×LIVE / With×MEETS stream archive, copied from the
community dump on MEGA with the game server's layout kept (`archive/hls/<stream>/` byte-range
fMP4 HLS, `archive/alst/<live>/` the live-motion recording). Only the best video and audio
rendition per stream is kept. Docs media lives in the separate public bucket
`gs://hasu-web-reader-docs`. The choreo viewer's shared clips ("Link with a video preview", for
Discord embeds) live in a third, public bucket `gs://hasu-web-reader-share` (uploaded first to the
private `gs://hasu-web-reader-share-staging` and copied over once checked; daily cap), written through the
signer's `/api/share` and served as `<signer>/live.html?live=…&t=…&clip=<id>` (`services/asset-signer/share.mjs`; see
`docs/asset-server.md`, "Shared clips").

**Fes×LIVE coverage (2026-12-08).** The archive list (`get_archive_list`, live_type 1; gam0454's
`serverdata.db`, chocoie's `archive.json`) has 29 Fes×LIVEs, 26 of them concerts (the 3 Fes×ReC
screenings aren't). Members' motion was live mocap, so choreography exists only in the stream
recordings: the show timelines (`3d_timeline_*`) hold stage and camera clips, no humanoid clips.
- **Motion.** ALST (2025-05-29 on) and the older Monobit MRS (`.iarc` index + `.ias` segments, 2023-10
  to 2025-05, mostly community captures credited to `yyflll` / `case`); `assets.chocoie.com/archive`
  (Localify's replay source) serves 89 ALST and 76 MRS recordings. `archive/alst/` in the bucket has
  the five ALST concerts: Bloom Garden Party (from the MEGA copy) and 撫子祭, A Day in Summer Light,
  竜胆祭 and The Buds after Snowmelt (mirrored from chocoie with `.inspect-tmp/tools/fetch_alst.py`,
  every playlist segment checked). 20 concerts are in the viewer (`live/fes-<yyyymmdd>[-2]/`,
  `public/data/live_index.json`): those 5 with `alst_export.py` (motion, `--faces`, `--subbones`,
  `--items`) and all 15 MRS-era ones with `mrs_export.py` (see "MRS recordings" below; the 2023 ones
  use another motion packet). chocoie's copies of 2023-10-30 第1部 and 第2部 miss segments, shown as red
  gaps on the timeline. The six 2023-05 to 09 concerts have no recording anywhere we know of.
- **Run the live exporters from an up-to-date `origin/main`** (a worktree if the main checkout has
  others' uncommitted work): a pass from a stale checkout wrote costumes without `extras.unity` /
  `meshCategory` / tangents (flat shading, no member lighting; #26) and motion in world metres instead
  of avatar-root-relative / humanScale (#23), and had to be redone. `live_moves.py` reads each
  costume's `<id>_avatar.json` from `costume/` beside the live folder.
- **ASTC costumes.** The game's costume textures are ASTC 6×6 (Unity format 50, full mips, no
  streaming): ~22 MB of GPU memory per costume, against 100–200 MB for our PNG/WebP decoded to RGBA.
  `export_astc.py` writes `<id>_astc.glb` beside each `<id>.glb` with that data passed through as
  KTX2 (rows bottom-up as Unity stores them; the shaders compile with `UNITY_TEXTURE_ROWS` and fetch
  at the Unity UV), and the choreo viewer and the story reader load it where WebGL has ASTC.
  `export_live_costume.py` and `export_costume.py` write it after each costume (`--no-astc` skips);
  upload it with the `.glb` (docs/asset-server.md).
- **Venue.** The archive details' `live_location_id` is the stage number (`3d_stage_<n>`, names in
  masterdata `livelocations`), exported with `export_live_stage.py` and set as `index.json` `stage`:
  BGP 39, The Buds 38, 竜胆祭 37, A Day in Summer Light 36, 撫子祭 35, 105期OPENING 33, the 2025-01
  play-offs 30, AUTUMN LINKED CARNIVAL and 蓮華祭 26, TWINKLE STAR 2. Scene names are zero-padded
  (`3d_stage_02`). The 2023 to 2024-04 concerts have location id 0; their venues were matched by eye
  (archive video frames against the exported scenes; names from masterdata `livelocations`) and set
  with `mrs_export.py --stage`: 10月度 第1部 19 (Halloween), 第2部 18 (autumn decoration), 11月度 21
  (金沢城公園), 12月度 01, 1月度 23 (石川県立図書館, the "Special Thanks LIVE!" banner), 2月度 25
  (winter decoration), 3月度 22 (projection mapping), 104期OPENING 04 (卯辰山公園). 第2部 and 12月度
  are the least certain (dark frames). Stages
  35, 37, 38 and 39 have identical character lighting and bloom (ChLight white ×1 at euler
  (45, 180, 0), the same `m_AmbientProbe`, InspixBloomVolume 4 / 1 / 1.5 / 0.75, the values
  `memberToon.ts` `LIVE_LIGHTING` and `bloom.ts` `VENUE_BLOOM` use; `.inspect-tmp/tools/venue_lighting.py`
  reads them); only 36 (beach) differs, ChLight at 42.3° and an ambient about 1% brighter.
- **Show lighting.** Each concert's record lists its timelines (`timeline_ids` / gam0454's
  `archive_fes_live_timelines`: one per song, MC and other segment, e.g. BGP 21 for 7 songs). The
  final catalog kept them only for the last three concerts, so only 竜胆祭 (14/14), The Buds (13/13)
  and BGP (21/21) have `renderers.json` / `dmx.json` (`export_live_lighting.py` / `export_live_dmx.py`);
  every earlier 3D concert has 0 of its timelines and plays with the venue unlit per song. Unlit, the
  hall's stage floor (`RS_LightBake_Ref`, lit only by the `_BaseColor` its timelines set) draws black.
  Timeline ids are `<7-digit program><2-digit stage><variant>` (`0031036 35 1` = talk program 31036 on
  stage 35) and stages 26/35/37/38/39 are one hall (same scene paths and fixture ids, bar a few props), so
  both exporters take `--stand-in-stages 37,39,38`: a missing timeline is read from the same program and
  variant made for another hall stage (`standIn` in renderers.json, `standIns` in dmx.json). 撫子祭 gets
  10 of its 17 that way (the talk/transition ones, the Overture from BGP, 37.5℃のファンタジー and BLAST!!
  from 竜胆祭); 十六夜セレーネ, アイマイメーデー, アイドゥーミー！ and talk variants 5–8 exist for no
  stage. Stand-ins are approximate: about 3% of the cue entries land on fixtures stage 35 lacks (23% for
  stage 38's Overture, hence 39 first; the DMX exporter prints the share), renderer tracks for the source
  stage's own props are dead and stage 35's own props get none, and a talk is matched by variant number,
  not length. AUTUMN LINKED CARNIVAL 第2部 (stage 26; 14% of its cue entries miss) gets its three MCs.
  A Day in Summer Light (beach, 36) has no stand-in. Segments still without data use `--fallback
  3d_timeline_0031049371` (both exporters): the hall's pre-show house lights, venue only (the members keep
  their default lighting), named as `fallback` in renderers.json / dmx.json; the stage floor's look comes
  mostly from the DMX washes' floor pools, so a lighting-only fallback leaves it black. Setlist
  labels: from the timelines (`live_setlist.py`) where they exist, else from the archive details'
  `chapters` (song timelines are the `0050…`, `0031098…` (Overture) and `2031…` ids, a few seconds
  after each chapter starts). Then `live_song_titles.py` gives the song timelines llernote's titles
  (`titleEn` / `titleJa` from mting314/llernote `data/song-info.json`), which the viewer's setlist shows.
- **BGP extras.** The viewer doesn't read `lighting/` (the older per-timeline format), `live/cloth/`,
  `beats.json` / `keyposes.json` (no committed producer; rhythm-game chart beats, then key poses) or
  `videoDelay`, but keep them: about 20 MB, and older branches read `lighting/`.
- **BGP's clock is 1 s later than the exporter's.** The 2026-11-27 export (index.json, motion, lip,
  sub, expressions) used `packetClockOffset` 45186.498, where `alst_export.py` now calibrates 45187.498
  from the same recording and `liveStart`, so everything in it is on record time + 1 s (`videoDelay`).
  The later `--items` run wrote `items.json` and `camera.json` on record time, which hid Izumi's
  encore mic (`placeItems` gives a prop to the costume worn when it spawned, and on the two clocks it
  spawned before her change). Both files were moved 1 s later to match (originals in
  `.inspect-tmp/live-backups/`). Rerunning `--items` writes them on record time again, and
  `--index-only` recomputes the offset while keeping the old chunks: either one desyncs the live. Rerun
  the whole export instead.

The app reads assets as `/assets/<path>`. With `VITE_ASSET_BASE_URL` set (see `.env.local`),
`src/remoteAssets.ts` rewrites those URLs to the bucket: scenario data on load, plus Three.js
loads and `fetch()` as a backstop. `VITE_REMOTE_ASSET_PREFIXES` limits which paths go remote
(empty = all).

## Layout and naming (`public/assets/` = bucket)

```
3d/costume/<costumeId>/<costumeId>.glb              character model (body + face)
3d/costume/<costumeId>/<costumeId>_astc.glb         the same with the game's ASTC textures (export_astc.py)
3d/costume/<costumeId>/<costumeId>_materials.json   toon material values from the game
3d/costume/<costumeId>/SCSch0NN<Chr>_Eye_highlightmain.png
3d/ppadv/<propId>/<propId>.glb (+ extra GLBs, .webp textures)   story props / sets
3d/motions/mot_00_NNNNN.glb                          body animations
3d/emotions/emotion_<name>.json                     the game's EmotionData per character
3d/metadata/motions.json                             motion id -> description
story/backgrounds/story_bg_image_NNN.webp            2D backgrounds (000 = none)
story/voice/vo_adv_<scriptId>_<seq4>_m<charId>_01[@<name>].webm   voice (Opus)
sound/effects/se_adv_<name>_NNNN.webm                sound effects
bgm/bgm_adv_<mood>_NNNN.webm                         music from the game's CRI banks (+ older .mp3)
assets/charaicon/charamini_icon_face_sd_<charId>_01.webp
```

- **Script ids** `TTTEEEPP`: `10300101` = 103rd term, episode 001, part 01. URL/data-file slug
  `103-ep1-part1` (`src/storySlug.ts`, `slug_for_script_id` in `scripts/build_scenarios.py`).
- **Character ids**: 1031 Kaho, 1032 Sayaka, 1033 Rurino, 1021 Kozue, 1022 Tsuzuri, 1023 Megumi,
  1041 Ginko, 1042 Kosuzu, 1043 Hime, 1051 Izumi, 1052 Ceras, 1011 Sachi; NPCs use 9xxx
  (9009 = the dorm mother, 寮母).
- **Costume ids** `3d_costume_1001<charId><variant>`: `3d_costume_1001103101` = Kaho in the
  school uniform used in episode 1. Unity names: `SCSch011Kah` (body), `SCSch011Kah_Face_normal`.

## What's inside

**Costume GLBs** (`scripts/export_costume.py`, from the prefab bundle and its dependency closure).
Body skeleton bones are `<Chr>DeA_*` (e.g. `KahDeA_Hips`). The face is a separate rig
(`<Chr>_Spine_03/Neck/Head`, eye bones) under `3d_face_<id>`, a **sibling** of the body, not its
child: `Inspix.FaceBonesCopier.LateUpdate` (RVA 0x4F4A440) copies the body's UpperChest world
position/rotation onto `<Chr>_Spine_03` and the local rotations of Neck, Head and the eyes onto
the face bones every frame (`src/engine/faceBonesCopier.ts`; the exporter records the pairs as
node extras `faceBonesCopier`). The choreo viewer runs the same copier; live costume exports don't
record the pairs, so `LiveStage` builds them from the body Avatar's bones and the face rig's
`<Chr>_Spine_03/Neck/Head/LEye/REye` names (the eyes follow the stream's eye muscles). Live exports hang
the face root under the body's Head; the copier's world-space Spine_03 undoes that. Face/Brow/EyeShadow are skinned to `<Chr>_Head`; the Eye mesh is
one-bone-per-vertex (a blend-index channel and no weights: each iris follows its eye bone).
The GLB keeps the complete Unity material in `material.extras.unity` (shader, keywords, floats,
colours, texture slots), each renderer's root bone (`extras.rootBone`) and the prefab's inactive
objects / disabled renderers (`extras.active` / `rendererEnabled` = false, hidden by the reader).
Older hamproductions-derived costume GLBs (with `*_outline` meshes) still load through the old
material path until every costume is re-exported.

**Costume prefabs and MonoBehaviours (`3d_costume_<id>`).** While `__scsch0NN<chr>dea.fbx` holds
only the bare body FBX (`GameObject`, `Transform`, `SkinnedMeshRenderer`, `Mesh`, `Avatar`), the
assembled costume bundle `3d_costume_<id>` (e.g. `3d_costume_1001103101` for Kaho's uniform: 248
Transforms, 58 `MonoBehaviour`s, 13 `MonoScript`s, 19 dependency bundles) combines the body FBX,
face FBX (`__scsch011kah_face_normal.fbx`), materials, and runtime Unity components:
- **Secondary physics (`MagicaCloth2` assembly `MagicaClothV2`):**
  - **Hair, necktie, and collar (`clothType: 1` = `BoneCloth`):** 6 `MagicaCloth2.MagicaCloth`
    components on `Extension_MagicaCloth_{FrontHair,BackHair,SideHair01,SideHair02,Necktie,Collar}`
    drive the `SP_*` spring-bone chains (`rootBones` lists the root `SP_*` transforms, e.g.
    `KahDeA_SP_HairFront01_01`, `KahDeA_SP_Necktie_01`, `KahDeA_SP_Collar_01`), complete with
    serialized `gravity`, `damping`, `angleRestorationConstraint.stiffness` curves, inertia, and
    `colliderCollisionConstraint.colliderList`.
  - **Skirt (`clothType: 0` = `MeshCloth`):** `Extension_MagicaCloth_Skirt` has `rootBones: []`
    because the skirt is simulated as **vertex cloth** (`MeshCloth`), prebuilt in the dependency
    bundle `__magicaprebuild_<model>.asset` (`MagicaCloth2.PreBuildScriptableObject`), colliding
    against 9 of the 15 `MagicaCapsuleCollider` / `MagicaSphereCollider` nodes attached to
    `Hips` (1 & 2), `LUpLeg`, `RUpLeg`, `LLeg`, `RLeg`, `LFoot`, `RFoot`, `Spine_01`, `Spine_03`,
    `LShoulder`, `RShoulder`, `LArm`, `RArm`, `Neck`, and `Head`.
- **Twist / bend / slide helper bones (`Inspix.SubBoneController` & `SubBoneReference`):**
  The non-humanoid helper bones (`*BendHalf`, `*Roll`, `*RollHalf`, `*Slide`, `*ElbowSub*`,
  `*UpLegSub*`, `*KneeSub*`) are driven procedurally at runtime from the primary limb bones using
  the 42 constraint definitions in dependency bundle `__subbone_gate4_scs_base.asset` (e.g. `LArm`
  drives `LArmBendHalf` at `0.5×`, `LArmRoll` at `-1.0×`, `LArmRollHalf` at `-0.5×`; `LLeg` drives
  `LLegBendHalf` at `0.5×` and `LLegSlide` at `0.02×`). One master serves every costume (the dump has no
  other); `scripts/sub_bone_table.py` writes it to `src/engine/subBoneDefinitions.ts`. The story reader and
  the costume preview run it (`src/engine/subBoneController.ts`, a port of `TwistSubBone` / `SwingSubBone` /
  `MoveSubBone.UpdateTransform`, RVAs in the file); the live viewer applies the stream's own values. The
  prefab's `SubBoneMetaData` is the rest pose (the bones' rest locals; `initialMainRight` is the input's
  rest *world* right), so it's derived from the GLB. The live viewer runs it too where the stream has no
  helper values (the Sub-bones setting off, a gap), set up when each rig is built. Checked against the helper values the game computed in
  the Bloom Garden Party stream: rotations median 0.03° (hand rolls within 0.1°; upper-arm/thigh rolls up to
  3°, the performer-side pose not surviving the muscle round trip), positions within the packet's 1 mm
  truncation. Without them, the twist the hand now takes (see "Twist distribution") pinches the wrist.
- **Face rig coupling & expressions (`Inspix.FaceBonesCopier`, `ExpressionSettings`, `BlinkController`, `CryEyeController`):**
  - `FaceBonesCopier` on `3d_face_<id>` links the body's `spine03`, `neck`, `head`, `leftEye`, and
    `rightEye` transforms to the face rig.
  - `ExpressionSettings` points to `__<char>_expression_controller.controller` (a 2-layer
    `AnimatorController` referencing ~56 `__<char>_face_*.anim` and `__<char>_mouth_*.anim`
    blendshape clips) and lists `expressionData` (`label`, `key`, `ableBlink`, `enable`).
  - `CryEyeController` toggles `_UseCryParameters` on the eye highlight/distortion materials.

**Blendshapes and expressions.** Names are `<Mesh>_.<Shape>` (`Face_.Mouth_Smile`,
`Brow_.Eyebrow_Angry`, `EyeShadow_.Eyelids_Close_L`, `Eye_.Eyelids_pupil`). Expressions come from
the game's `Tecotec.EmotionData`, exported by `scripts/export_emotions.py` to
`3d/emotions/emotion_<name>.json` (the name is the 3rd argument of `[キャラ表示]`). Each emotion
sets every key (0–100) of the Face/Brow/EyeShadow/Eye meshes; `src/engine/storyEmotion.ts` ports
`Tecotec.EmotionHandler` (see "Expressions, blinking, lip-sync" below). The old hand-made
`<char>_expressions.json` presets are no longer used.

**Materials.** The game uses `MELPOT/Toon/UberToonShader`. `scripts/msl_to_glsl.py` converts its
compiled programs (Metal source in `__ubertoonshader.shader`: ForwardLit 6/14 and Outline 1/4;
every other variant in the bundle is byte-identical) to GLSL in `src/engine/shaders/uberToonGame.ts`,
and `src/engine/gameToonMaterial.ts` runs them as three.js materials with each material's stored
values and render state (cull, depth, blend, stencil: brows and eyes write 201 and the hair skips
201, so they show through the fringe; the renderer needs `stencil: true`). Unity's object space
for a skinned mesh is its root bone. **The project renders in Gamma space**
(`PlayerSettings.m_ActiveColorSpace = 0` in the APK's data): textures are sampled raw and colours
used as stored, with no output encoding. The story light is the APK scene's directional light
(level9, `StoryScene.directionalLight`): colour (1, 1, 1), intensity 1, rotation (0, 0, 0), i.e.
from the camera side; `[ライト回転]` (`LightRotateCommand`, RVA 0x413A884) and `[ライト光源色変更]`
(`LightColorCommand`, RVA 0x413A5F8, `StoryDefine.ConvertColor`, RVA 0x41506E8) update it per line
(`scripts/build_scenarios.py`, `src/components/StageCanvas.tsx`). Characters
are layer 21, drawn by the story renderer's `CustomRenderObjects` feature after opaques with
`[UniversalForward, Outline, SRPDefaultUnlit]`, so each outline follows its own lit pass; MSAA is
2× (`_AlphaToMaskAvailable` = 1). The eye shader (`Character/ToonShader_CharacterEye`,
`__toonshader_charactereye.shader`) is converted by `scripts/msl_to_glsl.py` into `EYE_VERT` /
`EYE_FRAG` in `src/engine/shaders/uberToonGame.ts` and wired via `createGameEyeMaterial` in
`src/engine/gameToonMaterial.ts`. A few NPC costumes (Sachi 9007, Tsukasa 9008, 9011) use older
versions of both: `MELPOT/Toon/UberToonShader(HLSLMacros)` (Sachi's face; same passes and variant
layout, its own property set with a tertiary colour layer, and an inline `sampler_Linear_Repeat`
whose state the converter emits as `*_SAMPLERS`) and `MELPOT/Toon/UberToonShader_Eye` (one Forward
variant, a highlight animated with URP's `_TimeParameters`, set per frame by `setToonTime`). They
bind render state to the same material properties as the current shaders, so `TOON_PROGRAMS` /
`EYE_PROGRAMS` in `gameToonMaterial.ts` only swap programs and defaults by shader name. The
extracted programs and ShaderLab text live in `.inspect-tmp/shader/` (`hlsl_*`, `ueye_*`). Read
render state from the shader's serialized `m_State` (it names the bound properties), not from
UnityPy's decompiled text, which prints `Cull [_CullMode]` as `Cull Off`.

**Motions.** A motion GLB has the skeleton plus clips `m_00_NNNNN@i/@a/@l/@o` (in, action,
loop, out; one motion, `mot_00_00040`, names them `@r@i` etc.), `m_breathing@l` and hand grip
clips. In the raw data each motion is an asset bundle with container `mot_00_NNNNN`
(11 `AnimationClip`s + an `AnimatorController`); the index has 2,534 `mot_*` containers.

What the controllers say (all 144 that episode 1 uses, dumped with UnityPy):
- Base layer `in → action → loop`: every transition is 0 s, fires when its clip ends (exit
  time 1), no interruption, speed 1, no mirror, Foot IK off. `loop → out` only on an `out`
  trigger. No AnyState transitions. A second layer plays `m_breathing@l` **additively at weight
  0.5**; two more hold the hand-grip poses at weight 0; one layer has an IK pass at weight 0.
- Every motion is a round trip from a shared neutral pose: `@o` ends exactly where `@i` starts
  (median 0.0°), and `@i` starts from one of a few neutral poses (standing; seated for every
  `着座` motion, hips 32.7 cm lower; running). Held `@l` poses are 22° (median) to 58° away.
- Many `@l` clips are just the held end pose, so **playing only `@l` skips the gesture**.
- How the game switches between motions, fires `out`, and reads the extra command arguments
  isn't in the bundles. It's in the game's code, decoded under "The game's code → Story motions"
  below.

`src/engine/storyMotion.ts` reproduces exactly that subset instead of a general blender: one clip
plays per character, the next starts when it ends with the leftover time carried over, and a new
motion blends in from the pose on screen, frozen at the switch (what a Unity transition does
when it starts mid-animation). It follows the game's code (see "Story motions" below): the
playType picks the start state (scripts almost always pass 2, so motions start at `@a`), the
switch blend is 0.5 s, playType 0 plays the old `@o` first, the 4th argument is the additive
breathing weight (default 0.2), and `即時再生` jumps to a normalized time with no blend.
`updateStoryMotion` replaces `mixer.update` in the render loop. Two three.js traps it handles:
the mixer only writes a property when its animated value changes (a held pose stops being written
after one frame), so anything that edits bones after `mixer.update` must put the mixer's values
back before the next update; and starting/stopping actions inside a mixer `finished` event
makes the mixer skip an action that frame. Earlier attempts that juggled several weighted
actions popped or sagged toward the rest pose whenever a switch interrupted another.
Breathing (`setBreathing`) plays the motion's `m_breathing@l` as a separate additive action
(`THREE.AnimationUtils.makeClipAdditive`) at the command's weight, keeping its phase across
motion switches.

Tracks target a reference character's bones (`KahDeA_*` and `Kah_*`). `retargetMotionClips`
renames them to the costume's prefix, skips spring (`SP_*`) and hair bones when the characters
differ, and scales the hips translation by the ratio of rest hip heights. The game solves each
motion on the character's own Avatar, and root motion scales with body size; without the scaling,
Kozue stood 10.5 cm too low. With it, every character's hands, feet and head land within about
1 cm of a per-character solve (bone rotations carry over by name almost exactly).

All motion GLBs in the store are exported from the raw data by `scripts/export_motions.py`
(see "Converting motions" below). The 127 older hamproductions-derived files are kept only as a
local backup in `.inspect-tmp/hamproductions-motions-backup/`; don't use them as a reference.

**Audio.** Voice and SE are Opus `.webm`; BGM is Opus `.webm` re-exported from the game (see BGM loops), else the older `.mp3`.
Voices and SEs come from the same CRI banks as BGM, via `scripts/export_voices.py --scripts …`
(reuses `export_bgm.py`'s bank lookup and vgmstream driver): each story part has a voice cue
sheet `vo_adv_<scriptId>` whose waves are named exactly like our files
(`vo_adv_10300101_0001_m1031_01@kaho`), decoded in one vgmstream call (`-S 0 -o ?n.wav`); every
`se_adv_*` cue is in one 50 MB sheet (248 waves), decoded 50 at a time. The episode-1 voices and
SEs originally came from hamproductions; their ambience SEs were truncated (the store had
`se_adv_ambience_classroom_0001` as a 0.48 s tap; the game's is 31.8 s), which is why the build
only loops SEs ≥ 3 s (durations in `data_cache/se_durations.json`, which the exporter updates).
Episode 1's SEs are re-exported from the banks; that rule may no longer be needed.

**BGM loops.** The game plays BGM through CRI ADX2 (`CriAcb BgmAdvMorning0001`, cue
`Morning_0001`, path `/BGM/adv/bgm_adv_morning_0001.acb`): an ACB cue sheet whose HCA wave
streams from an AWB bank, with the loop region in the HCA header. The player plays from the
start and jumps from loop end back to loop start. The old MP3s carry no loop data, start with
24–62 ms of encoder silence, and some have an intro, so `<audio loop>` paused at every wrap and
replayed the intro. `scripts/extract_cri_banks.py` streams `llll-assets-raw.7z` (bucket `dump/`)
and keeps only the CRI banks (`@UTF` / `AFS2` headers; the raw names are hashes, the real names
are in an encrypted on-device catalog). `scripts/export_bgm.py` finds each BGM's ACB by cue name,
pairs its AWB (the ACB embeds the AWB's `AFS2` header), decodes it with vgmstream's wasm build
under node (`scripts/vgmstream_wasm.cjs`; native binaries are blocked on this Mac), and writes
`bgm/<id>.webm` (Opus, 48 kHz like the HCA) plus the loop in samples to
`data_cache/bgm_loops.json`. The build sets `audio.bgmLoop` (seconds) and `src/engine/bgmLoop.ts`
loops an `AudioBufferSourceNode` with `loopStart`/`loopEnd`, which is also what Cleista does
(`audio/native-loop.js`). Tracks without a re-export still use the MP3, looped whole.

## Story scripts (`data-inspect/story_main_txt/story_main_<scriptId>.txt`)

One `[command args…]` per line, with `#` comments; scene names come from `#背景` comments.
Coordinates are Unity's: the player flips z (`x, y, -z`) and character yaw becomes `180 - ry`.
A background is a SpriteRenderer (`StoryModelSpace.SetBackgroundSprite`): its size is the sprite's
pixels ÷ pixels-per-unit times the command's scale. Most are 1940×1100 at 100 (19.4 × 11.0 m), but
not all (`data_cache/background_sizes.json`; the build puts `background.size` in every state). The
story camera is the `StoryCamera` prefab: vertical FOV 10°, clip planes 0.3 / 1000; only
`[カメラズーム fov]` changes the FOV (`CameraZoomCommand.DoZoom` → `Camera.DOFieldOfView`).
Commands `scripts/build_scenarios.py` handles:

- **Characters**: `キャラ表示` (name, costume, expression controller, pos, rot), `キャラ非表示`,
  `キャラ描画有効/無効`, `キャラ移動`, `キャラ向き変更`, `キャラ視線変更`, `キャラ表情変更`,
  `キャラモーション再生 / 即時再生` (motion id), `顔紅潮操作`, hand props
  `キャラ小物直接表示 / 表示 / 非表示` (see "Props and hand props" below)
- **Stage**: `3Dオブジェクト表示/非表示` (props), `背景表示/移動/回転`, `カメラ移動/回転`,
  `被写界深度開始/終了`, `プリセットポストエフェクト開始/終了`, `セピア…`, `モノクロ…`,
  fades `暗転_イン/アウト`, `ブラックアウト_…`, `円_…`
- **Audio**: `BGM再生`, `BGMクロスフェード再生`, `BGM停止`, `SE再生 <id> <volume> <fadeInSec>`,
  `SE停止 <id> <fadeOutSec>`
- **Timing**: `待機 秒数指定 <sec>`
- **Text**: `メッセージ表示 <speaker> <voiceId> <text>`, `ボイス無しメッセージ表示`, `ノベルテキスト追加`

The game's story is one timeline. Voiced messages don't block (`MessageCommand.IsWaitPlayEnd`,
RVA 0x413A9C0, returns false); only `待機` (`WaitCommand`) and fades with `完了待ち`
(`TransitionCommand.IsWaitPlayEnd`) advance it, and the waits after a line add up to roughly its
on-screen time. Tapping "next" (`StoryUIWindow.OnClickMessageArea`, RVA 0x41724A8) scans forward
from `StoryCore.ProgramCount` to the next `メッセージ表示` / `ボイス無しメッセージ表示` and
`SkipLine`s to its line and `startTimeSec`. So **a line starts at its message**, and the commands
after a line's last wait (camera cut, expression, motion for the next speaker) run *with the next
message*. The build holds them (`tail` in `compile_script`) and assigns them to the next line's
opening. Instant ones fold into its `stateBefore`; timed ones (pans, moves, fades) are scheduled
at offset 0 from their start value. They used to fire at the end of the previous line while its
text was still up. One voice file can span several consecutive lines; the build splits it into
sub-clips by those cumulative waits (`voiceStartSec`/`voiceEndSec`).

The compiled `public/data/scenarios/<slug>.json` has, per line, a full `stateBefore` stage
snapshot (so any line can be jumped to), timed `intraEvents`, aligned translations, `tokensJp`
(Japanese word segmentation, see `scripts/jp_lexer.py`), and a per-episode `lexicon`.

Building: `npm run build-scenarios -- 103003 10400701` compiles those parts (8-digit script ids)
or every part of a series (6-digit `AdvSeries` id); with no ids it rebuilds every part already in
`public/data/catalog.json`. Catalog text comes from `public/data/story_index.json` (the game's
AdvSeries/AdvDatas, `scripts/build_story_index.py`) with `EPISODE_OVERRIDES` for episode 1's
hand-written English; new parts are merged into the catalog in story order. Translations are
Hasu-KO's per-part pages (cached as `data_cache/hasuko_<lang>_<id>.html`; some bonus parts have
none) plus, for the 103rd term only, Idol Story's English (`en_idolst`, `scripts/idolst_en.py`):
idol.st's wiki is the public GitHub wiki `MagiCircles/IdolStoryWiki.wiki`, cached as
`data_cache/idolst_en_<id>.md`. Its rows are aligned by speaker sequence, and same-speaker runs
that idol.st merges or splits are re-cut using Hasu-KO's English as the reference. Every
contributor on the page's credit line goes into the source's `credits` (shown in the Credits panel). From 103 Episode 9 to the end of the 105th term, and for the bonus chapters 200001/200002, there is also Riimuda's English (`en_riimuda`, `scripts/riimuda_en.py`): one Pastebin transcript per episode (`pastebin.com/u/kahokozusaikou`). **Pastebin is blocked on this Mac**, so the pastes are cached verbatim in `data_cache/riimuda/` (fetched elsewhere; `NOTES.md` there) and that cache is the source of truth. `uv run scripts/riimuda_en.py index` cuts each episode into our parts against the compiled scenarios (speaker alignment over the whole episode, cuts snapped to its `PART n` markers) into `data_cache/riimuda_index.json`; the build aligns each part's rows like Idol Story's. Both share `idolst_en._norm_speaker`, which maps the scripts' Japanese-only NPC names and variants (`(慈)`, `慈・配信`, `広実` → Hiromi) to the translations' English ones. Afterwards set the index's `available` flags to the compiled files (rerunning
`build_story_index.py` also refreshes its Hasu-KO titles, a separate change). Assets must be in
the store manifest first (export, upload, `scripts/update_store_manifest.sh`); props whose
hamproductions index entry isn't complete in the store use our self-contained export. The files
are ~2 MB each (gzip ~150 KB); two thirds are the per-line `stateBefore`/`stateAfter` snapshots.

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
unzip it to `data-inspect/story_main_txt/` (git-ignored game data). A copy is in the bucket
(`dump/story_main_txt.zip`). In `llll-assets-raw.7z` they are among the AES-encrypted small raw
files, readable only with the resource catalog, which the 7z dumps don't include (the MEGA folder's
`Metadata/` has it). `scripts/build_scenarios.py`, `export_motions.py`, `export_voices.py`,
`export_item_sockets.py` and `cache_episode_assets.py` read the scripts from
`data-inspect/story_main_txt/` (they used to come from the old `../hasu-dub` checkout).

**Converting motions** (`uv run scripts/export_motions.py --scripts 10300101 10300102 --check`,
or explicit `mot_…` ids). The clips are Mecanim *humanoid* clips: curves hold muscle values,
root motion and IK goals, not bone transforms. `scripts/unity_assets.py` does it:
- `decode_clip`: `m_MuscleClip.m_Clip` = streamed (cubic segments), dense and constant curves,
  in that order; bindings with typeID 95 (Animator). Attributes 7–9 RootT, 10–13 RootQ, 14–41
  IK goals (LeftFoot, RightFoot, LeftHand, RightHand: T+Q each), 42–96 the 55 body muscles,
  97–136 the 40 finger muscles.
- `Avatar` + `HumanoidBaker`: Unity's humanoid math on a reference Avatar (Kaho's body rig,
  container `__scsch011kahdea.fbx`). Per bone: `preQ · ZYRoll(tan(½·angle)) · conj(postQ)`, with
  the muscle → angle from its limits. The hips come from RootT/RootQ, which describe the
  centre of mass and a body frame built from the legs and arms. The centre of mass is a mass-weighted mix of
  joints (`MASS_POINT`), read off Unity's own solve by least squares (bodyPosition is linear in the posed
  joints): the hips a third of the way to the spine, the upper chest at the mean of itself, the neck and both
  shoulders, head, hands, feet and toes at their joint, other bones halfway to their child, and the **left**
  forearm halfway between the left upper arm and the wrist (Unity's quirk; the right one is elbow to wrist).
  Exact to 0.0004 mm on three Avatars; the midpoint rule it replaced put the hips up to 3 mm off. The body
  frame (up = upper arms' midpoint − upper legs' midpoint, right = both left-to-right vectors summed) matches
  bodyRotation to 0.014° rms but up to 0.11° of yaw (correlated with spine twist, unexplained), which leaves
  joints within 0.003 mm median, 0.8 mm worst over 200 frames. The story motions in the store were baked with
  the midpoint rule (hips up to 3 mm off; not re-baked for that alone); `mrs_smd.py`'s five 2023 lives too.
- **Twist distribution** (`distribute_twist`): each limb bone keeps its Avatar's share of its own roll
  (the twist muscle's angle, ZYRoll's x term, about `postQ · x`) and turns its child by the rest about the
  same axis, so the child's world rotation stays put. The shares are the Avatar's Upper Arm / Lower Arm /
  Upper Leg / Lower Leg Twist (`m_ArmTwist`, `m_ForeArmTwist`, `m_UpperLegTwist`, `m_LegTwist`): (1, 0, 1,
  0) on 398 of the 415 body Avatars, so the forearm and shin twist muscles turn the hand and foot, not the
  forearm and shin (0.5 everywhere on 13, (1, 0, 0, 1) on 4; `src/live/avatarTwist.ts`). A bone passes
  on only its own roll, not what it received. The foot's "Twist In-Out" is Unity's FootInOut, on **y**:
  the Avatars give its x no range, and mapping it to x (as before 2026-12-11) dropped every foot twist.
  Checked with Unity 2022.3's `HumanPoseHandler.SetHumanPose` on three Avatars (one of each setting): every
  human bone within 0.04°, joints within 0.08 mm on those frames (`.inspect-tmp/unity-bundles`). Before the fix the
  forearms of 22,896 of the store's 25,330 clips were off by over 20° (worst 235°, `m_00_02350@a`), and
  260 clips lost over 20° of foot twist (worst 73°, `m_00_50322@o`). The live viewer's `humanoid.ts` does
  the same; its older avatar files have no `twist` and the foot twist on x, so it looks the shares up by
  Avatar name and moves muscles 27 and 35 to y itself. Except the 2023 SyncMotionData lives (103期10月度 to
  1月度): their packets are Transform rotations with the twist already placed (the forearm keeps its roll,
  the hands show none), which the game showed as they were, so their index.json has `twistDistribution:
  false` (`mrs_export.py` writes it) and the viewer skips the distribution there.
- The output uses the same Unity → glTF convention as the costume GLBs (`t: (-x, y, z)`,
  `q: (x, -y, -z, w)`).

**Validate against the raw data itself, never against third-party exports.** Each clip stores
IK-goal curves for the hands and feet, so `--check` measures how far the baked wrists land from
the clip's own hand goals. Across episode 1's 580 main clips the median is 0.3 cm, 90% are under
1.9 cm, and the worst is 2.8 cm. That gap isn't a decoding error or drift: the baked hand
*rotations* match the goals' rotations exactly (median 0.00°), and the error doesn't grow over a
clip. It's body proportions: the goals record where the hands were on the body the motion was
made on, and the same clips baked on the 14 character rigs give 0.26 cm (Sachi) to 2.5 cm (Kozue,
Hime). The game shows the same gap, since nothing applies IK (Foot IK off, IK layer at weight 0).
Foot goals sit at the sole, 8.1 cm below the ankle. Check motions in the real reader
(`<StageCanvas />` in Chrome, see "Environment gotchas"), not with `scripts/render_motion_preview.py`:
that CPU renderer predates the ground rule above and doesn't exercise the shaders, mixer or
retargeting; it's kept only for the old proof videos. `3d/metadata/motions.json` has the Japanese
description of each motion, which is useful for checking what you see.

## The game's code (`data-inspect/client-dump/`)

Pulled from the transfer VM (`hasu-archive-mover`, `~/client/dump/` and the APK's
`lib/arm64-v8a/`); git-ignored like the rest of `data-inspect/`.

| File | What it is |
| --- | --- |
| `dump.cs` (66 MB) | Il2CppDumper output: every C# class, field (with offsets), enum, constant and method signature, with each method's `RVA`. No method bodies. |
| `stringliteral.json` | The 27,915 C# string literals (metadata addresses, not VAs in the .so). |
| `libil2cpp.so` (161 MB) | The compiled ARM64 game code. Method bodies live here at the RVA from `dump.cs` (VA = RVA). |

How to read a method: find it in `dump.cs` (`grep -n "class CharaMotionCommand" …`), take its
RVA, and disassemble that range with
`/usr/bin/objdump -d --start-address=0x… --stop-address=0x… data-inspect/client-dump/libil2cpp.so`.
Float literals are `mov w8, #0x…` / `fmov` immediates or loads from `.rodata` (read them with
`struct.unpack('<f')`; the first PT_LOAD maps file offset = VA). Static fields are reached through
`[class + 0xb8]` + the field offset from `dump.cs`. Namespaces: `Tecotec.*` = story (ADV) engine,
`Inspix.*` = live/3D characters, `Alst.Protocol` = live-stream protobuf schema,
`School.*` = another set of story commands.

### Story motions (`Tecotec.CharaMotionCommand`, `Tecotec.MotionHandler`)

`[キャラモーション再生 <char> <mot> <playType> [breathing]]` (`CharaMotionCommand.DoExecute`,
RVA 0x4133244):
- `playType` is `MotionHandler.MotionPlayType`, and picks the state the new motion **starts in**
  (`PlayTypeToStateHash`): `0 Normal` → `in`, `1 LoopToLoop` → `loop`, `2 LoopToAction` →
  `action`. The story scripts almost always pass `2`, so **story motions start at `@a`, not
  `@i`**; the `@i` clip is skipped and the crossfade covers the gap from the current pose.
- It then calls `ModelHandler.Play(controller, stateHash, transitionDuration: 0.5, 0, 0)`. The
  **switch blend is 0.5 s**.
- The optional 4th argument is the weight of the additive breathing layer:
  `ModelHandler.ApplyLayerWeight(PostureLayer.Breathing (= 2), arg)`. **If it's omitted the game
  sets it to 0.2** (float at 0x1aff17c), not the controller's 0.5. Values in the scripts are
  0–0.09, so story breathing is subtle.

`MotionHandler` runs its own `PlayableGraph`: an `AnimationMixerPlayable` with two
`AnimatorControllerPlayable` inputs (current, next) whose weights it crossfades (`DoBlend`,
`TransitionState` `None / PlayingOut / PlayingMix`). `Blend` (RVA 0x497D9E0):
- No motion playing yet: plays the new controller straight away, no blend.
- New state is `in` (playType 0) and the current controller has an `@o` clip: fires `out` on the
  current motion (state `PlayingOut`), plays `@o` until `transitionDuration` before its end
  (`outClip.length − 0.5`), and only then crossfades into the new motion over 0.5 s. **This is
  the only path that ever plays `@o`.**
- Otherwise (playType 1 or 2, i.e. nearly every story line): crossfades from the current
  motion into the new one over 0.5 s right away. `@o` never plays.

`[キャラモーション即時再生 <char> <mot> <playType> <t>]` (`School.CharaMotionImmediatelyCommand`,
RVA 0x43ED9E8): the same `playType` → state mapping, then
`AdvCharaMotionState.CreateNovelState(controller, stateHash, normalizedTime: t)` and
`ModelHandler.SetMotionImmediately`. **The 4th argument (0.3–1) is the normalized time within
that state to jump to**, with no blend. E.g. `2 1` = the end of `@a`.

`ModelConstants` (static ctor RVA 0x497ADEC): `SecondsToEndLipSync = 0.2`,
`LookRatioSpeedMultiplier = 4.0`, `MagicaBoneClothBlendWeight = 0.2`, `LookAtMaxAngle = 90°`.
Animation-event keys use `#` between events, `$` before params and `:` between a param and
its value (keys `PlaySe`, `StopSe`, `OnLoopEnd`, `OnOutEnd`).

### Expressions, blinking, lip-sync in story mode (`Tecotec.EmotionHandler`)

Story mode turns the live `Inspix.CharacterExpression` AnimatorController system off
(`ModelHandler.DisableLiveExpressionSystem`) and drives blendshapes from `Tecotec.EmotionHandler`
with the per-character `emotion_<char>` bundle (`Tecotec.EmotionData`). For Kaho:
`TransitionTime = 0.2` s linear between expressions; blink every `5.0` s
(`CloseTime 0.1`, `CloseStayTime 0.1`, `OpenFadeTime 0.1`, `Eyelids_Close_L/R` at 100);
lip-sync on `Mouth_A…O`, plus an A/B mode (`Mouth_A`, `LipWeights [0, 40, 70]`,
`LipInterval 0.125` s); 46 named emotions, each with `OverrideBlink` (1 = no blinking),
`OverrideLipSync`, `UnuseTransition` and its blendshape keys. Decoded and ported in
`src/engine/storyEmotion.ts` (method names and RVAs in its comments):
- `PlayEmotion` lerps every key linearly from the weights on screen (read back as ints) over
  `TransitionTime`, or the command's 3rd argument (`[キャラ表情変更 c NAME 0.7]`, 0 = instant).
- Blink only for emotions without `OverrideBlink` (for Kaho 3 of 46): the timer runs only while
  no blink or expression transition is active; close linearly over `CloseTime`, hold
  `CloseStayTime`, then the eyelids **snap** back on the first open frame (verified in
  `TransitionBlink`, 0x4979A38). No randomness.
- **Story lip-sync is an A/B flap, not vowels**: while a voice is audible the CRI lip-sync callback
  calls `PlayABLip`, which every `LipInterval` sets `Face_.Mouth_A` to a random entry of
  `LipWeights` (never the same index twice) **on top of** the expression's mouth; 0.2 s after the
  last pulse the vowel keys snap back. `PlayLipSync` (per-vowel) is never called.
  `[キャラ口パク開始 c sec]` runs the same flap for `sec` seconds without a voice.
- `[顔紅潮操作 c lv fade]` (`SchoolTears.FlushingController`, `src/engine/faceFlush.ts`) fades
  `_SecondaryColor.a` on the face material (secondary texture `face_cheek_cry`) over 0.1–10 s.
  The shipped iOS UberToon programs never sample `_SecondaryTex`, so nothing is drawn (Android's
  shader is unchecked).

### Props and hand props (`ItemShowCommand`, `Tecotec.CharaItem*Command`)

- **The command's transform replaces the prefab root's own.** `[3Dオブジェクト表示 <prop> <alias>
  pos scale rot]` → `StoryModelSpace.ItemShow` (RVA 0x4154308) sets the instance's
  `localPosition` / `localScale` / `localEulerAngles`. 58 of our raw-data prop exports have a
  non-identity root (`ppadv252_rurinoroom` stores (0.35, 0.88, −1.31) and its children undo it), so
  the reader resets the root before placing a raw-data prop; composing them put Rurino's floor
  0.88 m above the cast.
- **Hand props** are parented to a bone of the character, by key:
  - `[キャラ小物直接表示 <char> <HumanBodyBones> <prop> <key> pos rot scale]`
    (`CharaItemBoneShowCommand.DoExecute`, RVA 0x41316F8): `ModelHandler.GetHumanBone(name)`, then
    `ModelAttachItemHandler.Attach(item, AttachParentData)` (RVA 0x497A7EC): `SetParent(bone, false)`
    and the local position / euler angles / scale. Every story body Avatar maps HumanBodyBones the
    same way (`LeftHand` → `<Chr><Var>_LHand`, `HUMAN_BONE_SUFFIX` in `StageCanvas.tsx`).
  - `[キャラ小物表示 <char> <socket> <prop> <key>]` (`CharaItemShowCommand`): a `Tecotec.ModelSocketData`
    asset gives `TargetBone` (a transform path under the costume root, found with `Transform.Find`,
    so another costume's path finds nothing and the item isn't shown) and the offsets.
    `scripts/export_item_sockets.py` exports the ones the scripts use to `data_cache/item_sockets.json`.
    Its `OverrideSettings` would set an Animator hand layer (`OverrideAnimation`, RVA 0x497A728),
    but only with a `LayerName`, and that is empty in all 69.
  - `[キャラ小物非表示 <char> <key>]` removes it.
- `StoryMnemonic` keeps vector arguments (`x,y,z`) in a separate list from the strings, so stray
  tokens (`… sayakasp  kahosp pos rot scale`) shift the strings but not pos/rot/scale
  (`split_mnemonic` in `build_scenarios.py`).
- Hand props are ordinary `ppadv` prop bundles, exported with `scripts/export_costume.py <id> --out
  public/assets/3d/ppadv` (most use `Universal Render Pipeline/Unlit`: texture × `_BaseColor`).

### Look-at (`Tecotec.CharaLookCommand`, `ModelHandler.OnIKPass`)

Unity's own humanoid look-at, ported in `src/engine/storyLookAt.ts`:
- `SightWeightSettings` lives on the shared `ModelHolder` prefab in `data-inspect/apk/data.unity3d`
  (`resources.assets`, `GameObject` `"ModelHolder"` `path_id=35845`, `MonoBehaviour` `path_id=125774`):
  `weight = 0.5`, `bodyWeight = 0.1`, `headWeight = 0.25`, `eyesWeight = 0.25`, `clampWeight = 0.5`.
- `ModelHandler.OnCostumeLoaded` (RVA 0x497B62C) caches `eye = bodyAnimator.GetBoneTransform(HumanBodyBones.LeftEye)`
  (`<Chr>DeA_LEye`); `DistanceToEye` (RVA 0x497B1F0) is `eye.position.y - transform.position.y`.
- `CalculateLookAtPostionByAngle(degree)` (RVA 0x497BF48) returns
  `transform.position + Quaternion.AngleAxis(degree, Vector3.up) * transform.forward + (0, DistanceToEye, 0)`.
- `CharaLookCommand.DoExecute` (RVA 0x4132B3C):
  - `"キャラ指定"`: targets the named character's `EyeBoneTransform` (`<Chr>DeA_LEye`) over optional `duration`.
  - `"座標指定"`: targets the given world `Vector3` over optional `duration`.
  - `"角度指定"`: calls `SetLookAtAngle(degree, !skip)`.
  - `"向き指定"`: calls `SetLookAtAngle(ratio * LookAtMaxAngle, !skip)` (`LookAtMaxAngle = 90°`).
  - Anything else: resets `SetLookAtTarget(null, !skip, duration)`.
- `ModelHandler.OnIKPass` (RVA 0x497E97C):
  - When `LookAtTarget == null` (angle/direction mode): calls
    `Animator.SetLookAtWeight(0.5, 0, 0, 0.25, 0.5)` (**only the eyes move**) toward `LookAtPositionByAngle`.
  - When `LookAtTarget != null` (character or position mode): calls
    `Animator.SetLookAtWeight(0.5, 0.1, 0.25, 0.25, 0.5)` (**spine, neck/head, and eyes move**) and
    `SetLookAtPosition(Lerp(lastLookAtPosition, setLookAtPosition, lookAtRatioForTarget))`.
- In `StageCanvas.tsx`, `char.lookAt.restore()` runs before `updateStoryMotion(char, dt)`, and
  `char.lookAt.apply(dt)` runs after `updateStoryMotion(char, dt)` and before `char.copyFaceBones?.()`.

### Live-stream motion packets (`alst`, `Inspix.CharacterMotion`)

- The wire schema is in `dump.cs` (`Alst.Protocol.DataPack` / `DataFrame`, ~line 1637280):
  `DataPack.Frames = 16`; `DataFrame` oneof `InstantiateObject = 128` (`ObjectId 8`,
  `OwnerId 9`, `PrefabName 10`, `InitData 11`), `UpdateObject = 129` (`ObjectId 8`,
  `Method 9` = the `[RpcId(n)]` of the `AlstromeriaComponent` field, `Payload 10`),
  `DestroyObject = 130`. Write a `.proto` from it and use `protobuf`; don't extend the
  schema-less parser in the choreo-study worktree.
- `MotionReceiver.MotionData` (RpcId 1) is a 550-byte `MotionPacketAndTime`: a 542-byte
  `MotionPacket` (body position long @0, body rotation long @8, 95 muscles int16 @16,
  16 sub-bone position longs @206, 26 sub-bone rotation longs @334) + `double TimeSec` @542.
- `MotionDataPacking`: muscles `short = value × 1000`. Positions × 1000 (mm), truncated.
  **Rotations are not quaternions**: `Quaternion → eulerAngles` (degrees, `[0, 360)`),
  × 2000, rounded half-to-even. They decode through `Quaternion.Euler` (Unity's ZXY order).
- `PackingLong` packs `acc = (acc << bits[i]) | v[i]` for i = 0…n−1, so **element 0 (x) is in
  the highest bits and the last element (z) in the lowest**. A negative entry in `bits` means
  signed: the stored value is `v + (2^(n−1) − 1)`, and decoding subtracts `2^(n−1) − 1` (not
  `2^(n−1)`). The bit widths themselves (`positionBits`/`rotationBits`) come from the
  metadata blobs and aren't extracted yet. choreo-study's empirical (22, 20, 22) / 3 × 20 match
  the field sizes. **But its `alst_decode.py` reads fields low→high as x, y, z, which this
  layout says is z, y, x, and its position offset is 1 mm off.** Check it against a segment.
- The remote side applies packets with `HumanPoseHandler.SetHumanPose` (`MotionController`),
  i.e. the same muscle space our `HumanoidBaker` solves. Sub-bones are written straight to the
  `SubBoneReference.moveSubBones` / `rotateSubBones` transforms.
- **Tracking-restart frames.** When a performer's tracking restarts between songs, the stream has a few
  seconds without frames, then (usually two) frames with an identity body rotation and a default pose,
  at (0, 1, 0) and at (root x, 1, 0) (撫子祭: 17 frames over 8 restarts, 竜胆祭 21); the helper-bone
  data has them too (92% identity rotations). ALST stores the rotation exactly, MRS up to 3e-6 off
  (103期10-12月度: 38 frames), so the test allows 1e-4. Interpolated they made members glide to the
  origin and back. The viewer drops them (`motion.ts` `dropResetFrames`, `subbones.ts`
  `dropResetSubFrames`), as do `alst_export.py` (`drop_reset_frames`, used by both exporters before
  writing and counting) and `live_moves.py`.
- **Gaps and teleports aren't blended.** The viewer holds the earlier frame and snaps to the next across a
  gap over 0.5 s (`MAX_BLEND_GAP`) or a root step faster than 8 per second in packet units (body
  position ÷ humanScale, about metres; `MAX_BLEND_SPEED`), and the helper bones follow (`Sample.blend`);
  `live_moves.py` cuts there too, measured the same way (`TELEPORT_SPEED`). Teleports: while tracking is paused the stream repeats the last
  packet bit for bit (竜胆祭: Kosuzu from 1413 s to 2036.4 s, then 6.1 m away on the next frame; 315 such
  freezes over 0.5 s in the 20 Fes×LIVEs), members land on a parked pose (fes-20241028-2 at 2073 s), and
  tracking glitches for a few seconds (撫子祭 5298–5309 s, 竜胆祭's last 7 s). Real dancing peaks around
  4 m/s (the clean lives' 99.99th percentile is 3–4). The game interpolates with no cap on gap or
  distance (`MotionReceiver.Update` → `TimeSortedCollection.Search`, 0x6A321B8: past/future and their
  rate; `GetLerpData`, 0x453941C: lerp/slerp), so the broadcast zipped too; the snap is the viewer's choice.
- **Stage placement is in the stream, not the video.** The packet's body position is
  `HumanPose.bodyPosition`: relative to the avatar root and divided by the avatar's
  `humanScale` (not world metres; raw x is about -100/scale). Each `3d_costume_*` spawn carries
  a MemoryPack `CharacterModelInitialData` (CharacterId, CostumeId, Vector3 Position, Quaternion
  Rotation): the root, (100, 0, 0) / identity for every member in fes-20260330. So
  stage = root + rotation × (packet position × humanScale) (`LiveStage.stageRoot`,
  `live_moves.to_stage`; `alst_export.py` writes costumes[].root / rootRotation into index.json).
  That gives the even MC lines the video shows with no fitted parameters. Anchors could move via
  `PositionController.SetPosition/UpdateAnchor`, but its only callers are `PositionReceiver`
  (`CharacterPositionCommunicator`, spawned but never updated in the recording) and
  `Inspix.Timeline.Avatar.CharacterMoveMixerBehaviour` (no bundle uses a CharacterMove track).
  Read from the 5.1.0 `libil2cpp.so` (in `.inspect-tmp/llll-alfa/`) with an Il2CppDumper run on its
  own metadata; its file offset = RVA - 0x4000, unlike 5.0.1's `dump.cs`.
- **Hand props (mics, fans) are in the stream too.** Each one is a `CharacterItemManipulator`
  spawn whose InitData (9-byte header, `u8, i32 count`, then `(u8 rpc, i32 len, value)`) holds
  `ItemManipulator`'s SyncProperties: RpcId 0 CharacterId, 1 ItemId (i32), 2 IsVisible (bool, also
  sent as updates). Props are destroyed and respawned at every costume change, and a member can
  hold two at once (mic in the left hand, うちわ in the right in A Day in Summer Light's encore).
  `alst_export.py` writes `items.json` (a full export, or `--items` alone). The props are `3d_item_<ItemId:D9>` prefabs
  (`export_live_items.py` → `live/item/`, with the masterdata `liveitems` records in
  `data_cache/live_items.json`: label, `bindBone` as a HumanBodyBones value, pose id).
  `ItemManipulator.CreateItemObject` instantiates the prefab under the manipulator, keeping the
  prefab root's grip offset, and `ItemSyncTransform` copies the bone's world position and rotation
  (not scale) onto the manipulator (`LiveStage.placeItems`). `CharacterPoseReceiver` also sends a
  grip pose id (e.g. 10011042 "L_Mic持ち"), but the `3d_pose_*` AvatarPoseSettings aren't in either
  final catalog, and the captured finger muscles already close round the mic.

### MRS recordings (Fes×LIVE before 2025-05-29, `mrs_export.py`)

Lives before ALST were recorded with Monobit MRS (`archive/mrs/<rec>/<name>.iarc` + 10 s
`segment_*.ias`, mirrored from `assets.chocoie.com` with `.inspect-tmp/tools/fetch_mrs.py`).
The MRS-era communicator code isn't in the 5.x dumps, so the payloads were read from the data;
the formats are in `scripts/mrs_export.py`'s docstring. In short:
- Timeline records `u32 ms | u8 type | u8 | u16 size`: 11 RPC (MrsFoundation object[] + a
  `{0: send time}` option), 12 CommandPacket (the 102-byte one carries the stage timeline id that
  starts: the setlist), 13 spawn, 14 destroy, 18 program audio (Opus).
- The members' streams are ALST's in other wrappers: `ReceiveMotion(byte[542])` is the same
  MotionPacket (no trailing time); `ReceiveLipSync` 6 bytes 0–100; `ReceiveExpression` 4 bytes
  NextId, LastId, Weight×100, IsSwitchControl; visibility is `UpdateAvatarVisibility` on
  VisibleCommunicator (`ReceiveVisible` belongs to FootShadowManipulator); costume spawn params
  end with the avatar root as Quaternion (0x73) + Vector3 (0x71), like CharacterModelInitialData.
- Time base: each RPC's send time maps to the timeline clock by a constant; the archive video
  runs 0.7–0.8 s behind it (drifting) in 蓮華祭. `scripts/mrs_audio_sync.py` measures it by
  cross-correlating the recording's MusicBroadcaster audio with the video's audio every 600 s and
  prints `--sync` for the exporter.
- **2023 recordings (103期 10月度 to 1月度) use another motion packet**: `SyncMotionData(byte[668])` (672 with a Jaw word, below) on
  each costume object, carrying Transform local rotations (packed quaternions in Unity's humanoid bone
  order, plus the `subbone_gate4` rotation helpers) and the hips position rather than muscles.
  `scripts/mrs_smd.py` inverts them through each costume's Avatar, so run the exporter with
  `--avatars <costume dir>` after exporting those costumes; its docstring has the layout and checks.
  Two 2023 Tsuzuri costumes were recorded as if their rig differed from the final dump's (no 2023
  copy survives to confirm; likely older versions of the costumes; every other 2023 costume matches):
  - 第1部 (`3d_costume_3011102205`): shoulders and upper legs (the float-quaternion bones) about 180°
    from the rest pose, a half-turn about (1, 0, ∓1) (bone X and Z swapped), so she did the splits.
    `Converter._float_frames` applies the half-turn on the left when a float bone's median offset from
    rest is over 120°.
  - 12月度 after the costume change (`3d_costume_3013102206`): 672-byte packets with a Jaw word (the
    packed list is HumanBodyBones order over the Avatar's bones; the final Avatar has no jaw). The
    exporter took only 668-byte packets, so she had no motion after the change; word 18 is now dropped.
  Their lip-sync and expressions are CommandPackets (object[6] / object[4], first value the
  communicator's object id << 16 as a u32); the expression one is `ReceiveExpression` without IsSwitchControl.
- **Expression ids are `expressionData` slot indices** (`ExpressionSettings.GetExpressionKey` indexes
  the array), and some slots in use until mid-2024 are disabled (`空欄`) in the 5.1.0 costumes, with a
  placeholder key: Tsuzuri 3 (20–30 min per live, 2023-11 to 2024-07; `wink-r`, blink off), Kaho 6
  (`panic`, a copy of her slot 5), Sayaka 11 (`normal-close`, blink off), Ginko 11 (`smile`). No older
  ExpressionSettings survive. The viewer draws Tsuzuri's 3 as `expression_laugh` (the one clip her
  controller has that no slot uses; it matches her face in the archive video) and the others as the
  normal face, blinking like the face drawn (`RETIRED_SLOTS` in `src/live/face.ts`).
- **103期2月度 packs muscles as (value + 1) × 10000** instead of value × 1000 (every other MRS
  recording, even 3月度, uses ALST's packing). `mrs_export.py` spots it by the raw median (≈10000 at
  rest instead of ≈0) and re-packs; decoded the plain way the members fold over with their legs up.
- Some archive videos start minutes into the recording (about 9 min for the 2023 lives); the exporter
  drops what was recorded before the video, and `mrs_audio_sync.py` searches ±15 min when needed.
  Segments missing from the mirror become index.json `gaps`, drawn red on the timeline.
- These lives have no timeline bundles: `--details <archive details JSON>` labels the setlist from
  the chapters (a song timeline starts a few seconds after its chapter) and sets `stage` from
  `live_location_id`. No lighting.

### With×MEETS (`withmeets_batch.py`)

The With×MEETS streams (archive list `live_type` 2, 369 of them) were broadcast like the concerts,
so their recordings decode the same way: 84 ALST (2025-05-29 to 2026-03-28, every stream from then
on) and 61 MRS (2023-11 to 2025-05); the other 224 have only their video. ALST recordings are 50 to
190 MB, a live folder about 100 MB (`live/wm-<yyyymmdd>[-n]/`, the recording folder's JST date).
`scripts/withmeets_batch.py <archive names | --all>` mirrors nothing itself (fetch with
`.inspect-tmp/tools/fetch_alst.py`, giving it an archive list filtered to With×MEETS: a few names
repeat across the list) and, per stream, remuxes `audio.m4a` from the bucket's HLS audio, measures
the video offset, runs `alst_export.py` (full, `--faces`, `--subbones`) and exports the rooms, props
and costumes they use.
- **The archive video starts about 540 s into the recording.** The recording starts when the room
  opens (the archive list's `live_start_time`); the video when the stream went on air, the details'
  `unixtime_live_rec_started` (whole seconds; 535 to 540 s later for every With×MEETS, about 0 for the
  concerts). `scripts/alst_audio_sync.py` measures it from the recording's program audio
  (MusicBroadcaster updates: `07 00 11`, u16 sequence, `01 00`, u32 48000, u16 2, 4 bytes, f64 send
  time, u32 length, a 20 ms Opus frame), 0.0 to 0.6 s past `unixtime_live_rec_started` in the pilots;
  `alst_export.py --video-offset` shifts every output and drops what was recorded before the video.
  Without it the motion is 9 minutes off (checked against the video: the dance in Edel Noteの練習配信
  at 680 to 720 s). The video ends about 2 minutes before the recording.
- **Venues are rooms** (`livelocations`: 3 部室, 6/41 花帆, 7 レッスンルーム, 9/40 さやか, 10 綴理, 11 梢,
  12 慈, 15 瑠璃乃, 24 撮影スタジオ, 27 吟子, 28 姫芽, 29 小鈴, 31 八重咲ステージ_with用, 32 泉, 34 セラス;
  `live_location_id` 0 for most early streams). Every one is in the iOS dump as
  `Assets/.../Live/3d/Scenes/3d_stage_NN.unity` (06 and 41 have no `_svc` shader-variant bundle, the
  others do). Their materials use `Ip0013/BG/unlit_lightmap_uv2_cull` (every room material enables
  `_IGNOREDIRECTIONALLIGHT_ON`, whose forward program is `base × _TintBaseColor × clamp(_LightMap(uv2) ×
  _TintLightMapColor + 1 - _LightMapBlend) × _EmissiveIntensity`; the lightmap is the material's own
  texture, the scenes have no Unity lightmaps; `createRoomBgMaterial` in `src/live/stageLighting.ts`),
  URP Unlit and Unity's built-in `Unlit/Texture` (`unity_builtin_extra` 10752 in the APK's
  `data.unity3d`: the texture alone). ChLight is the concerts' (white ×1 at (45, 180, 0), culling
  mask everything) and the ambient probe within 1%, but **rooms have no bloom volume**:
  `export_live_stage.py` writes `scenes[0].extras.bloom` (the InspixBloomVolume values, or `false`;
  pygltflib drops `null`) and the viewer renders without bloom then. The concert presets put the
  camera outside a room's walls: in a room (a venue under 20 m across) the front view is the stream's
  fixed camera and the others stay inside the room's bounds.
- **Room props**: `Prefabs/ScenePropManipulator` (5.1.0 dump.cs `ScenePropManipulator`):
  SyncProperties 0 propId (masterdata `liveprops`; the prefab `3d_prop_<id:03>`), 1 WorldPosition, 2
  WorldRotation, 3 IsVisible, 4 AnimationTrigger, re-sent every segment. `CreatePropFromMasterId`
  (RVA 0x502382C) instantiates the prefab at its own world pose, only if the venue lists the prop
  (`LiveLocationsMasterExtension.PropsIdsArray`, `livelocations` column 3); the position/rotation
  handlers set the prop's world transform. Most props never move. `alst_export.py` writes
  `props.json` (and `index.json` `props` = their count); props are exported with
  `export_costume.py 3d_prop_NNN --out public/assets/live/prop` (`src/live/props.ts`). RpcId 10 on the
  whiteboard carries an image name (`<hash>.jpg`, what was drawn on it); not available.
- **Cameras** (`camera.json`, the viewer's "On air" view, key 6; `src/live/broadcastCamera.ts`):
  `Prefabs/Camera/FixedCamera` InitData is a MemoryPack `CreatedFixedCameraInitialParam` after a 20-byte
  SyncProperty header (name, position, euler, viewSize = vertical fov, bool, Index; `index.json` `cameras`).
  The name is a MemoryPack UTF-8 string: `~byteCount`, then the UTF-16 char count, then the bytes. Read the
  length from the first field: the second only equals it for ASCII names, and Bloom Garden Party's Japanese
  ones (`八重咲_MC_…`) decoded 902 garbage cameras until that was fixed (24 real ones, Index 10–33).
  `SwitchReceiver` sends a 36-byte `SwitcherPacket` (program camera type and id first; `CameraType` 1
  Fixed, 2 Target, 3 Virtual, 4 CameraMan, 10 Timeline, 11 LookAt), `Prefabs/Camera/Cameraman` a 36-byte
  `MoveHandyCameraPacket` at 30 Hz, `VirtualCameraContainer` RpcId 0 a `VirtualCameraSyncParameter`
  (position and rotation longs in the motion packets' packing, SyncTime) and RpcId 1 the fov byte. In the
  With×MEETS the switcher stays on the room's fixed camera (Index 9, or 8 and 3 and 0 in a few rooms) except
  for a few cuts to the virtual camera (百生吟子生誕祭 at 1465.9 s: matches the video); the Cameraman moves
  only before the video starts. Where the archive video shows other framings (zooms, the mirrored dance
  practice) they were edited outside the game and aren't in the recording. Protobuf drops a field equal to
  its default, so an update to RpcId 0 has no Method field: pair payloads with `fields.get(9) or [0] * n`.
- **Foot shadows** (`src/live/footShadow.ts`): `FootShadowManipulator` (RpcId 1 a `FootShadowActivateCommand`,
  bool + double; `index.json` `members[].footShadow`) creates a `MetaballShadow`. Its values (colour, quadScale
  3, scale 0.015, cutoff 0.25, clamp 1.6, darkness 0.5, height 0.001) and the `Inspix/InGame/Character/
  MetaBallShadow` program are in the 5.1.0 APK's `resources.assets` (MonoBehaviour path id 109931, no type
  tree: dump.cs field order; the shader's GLES3 text, the APK being Android): metaballs at the hips and each
  foot/toes midpoint, `alpha = max(min(Σ scale / |Δuv|², clamp) - cutoff, 0) × darkness`, alpha-blended. The
  5.1.0 APK is `.inspect-tmp/llll-alfa/dl/L4-5.1.0-localify-patched.apk` (`assets/bin/Data/data.unity3d`).
- **Whiteboard / TV pictures and covers**: `AlstTvScreenReceiver.JoinedImageFileName` (RpcId 10 on a prop's
  object; `props.json` `images`) and `CoverImageReceiver`'s `CoverImageCommand` (`index.json` `covers`: the
  full-screen stills that replace the 3D view: waiting screens, title cards, slides, the AFTER card) name
  hashed files on the asset server's `wiht_fes_images/` (`TextureDownloader.GetWithFesImageDownloadUrl`, the
  client's spelling), which no mirror kept. `scripts/withmeets_tv_images.py` recovers them from the archive
  video: the screen's corners projected through the fixed camera land on the board within a few pixels, so
  frames are warped back and median-combined with the members masked out (`live/tv/<name>.webp`); covers are
  the whole frame (`--covers`, `live/cover/<name>.webp`). The viewer shows both ("The stream's still images").
- **Hand items**: With×MEETS use their own `3d_item_*` (三角帽, 黒猫カチューシャ, うさ耳, スマホ, ...);
  `export_live_items.py` merges into `live/item/items.json`, so seed it with the bucket's copy first.
- `withmeets_batch.py --reindex` reruns `alst_export.py --index-only` on finished lives (index.json,
  props.json, items.json, camera.json in ~5 s each), keeping the measured video offset and the chunks.
- **Some streams have no 3D member**: 朗読するよ！ (2025-10-16) shows a still image the whole time
  (`CoverImageReceiver`; no costume, no MotionCommunicator). They export with `members: []` (room,
  props, audio, chapters) and the viewer says so.
- Chapters: `alst_export.py --details` writes the archive details' `chapters` (本編開始, With×MEETS AFTER
  開場 / 開演; `extra` = the AFTER), which the viewer lists in place of the setlist. The AFTER is in
  the recordings.

### With×MEETS subtitles (`withmeets_subs.py`, `src/live/LiveSubtitles.tsx`)

Nothing in the game data or archive is a transcript (the details' `timelines` is viewer chat; the HLS
has no subtitle rendition), so the subtitles are machine-made: `scripts/withmeets_subs.py <ids | --all>`
drives autosub (github.com/mting314/autosub, profiles `hasu/base` + `hasu/withmeets`) per stream and
writes `live/<id>/subs.json` (`{version, source, cues: [{s, e, c, ja, en, r?}]}`, archive-video seconds
= audio time, `c` character id, `r` a backchannel) plus `index.json` `subs`. Work files are in
`.inspect-tmp/withmeets-subs/<id>/` (report.html is autosub's QC page). The viewer draws the cues over
the picture (`src/live/LiveSubtitles.tsx`: the CC button in the play bar, C key; English / 日本語 / both,
side by side in a wide frame; at most 2 cues at once, a backchannel hidden while another member's line is
up). The speaker is a colour, not a label, in the default style, YouTube's (text in her colour on a dark
box), and in the outlined one (autosub's: white text outlined in her colour); a third style, "Names",
puts her name before the line. All 84 ALST streams were done 2026-12-10.
- **Transcription**: Gemini 3.8 Flash (`--gemini-model`), $0.32 per audio hour on the Gemini API's paid
  tier (December 2026 promo; 44 h for $14). The free tier allows 20 requests a day per model (a stream is
  about 30), so it can't do a batch. A cost guard prices each stream from the tokens Gemini reports
  (`costs.jsonl`) and stops this run past 1.5× the estimate or `--budget`. gemini-4-carbon matched Flash on speech
  (0.80 similarity per 30 s, names as often right) at 2.6× the price.
- **Flash invents dialogue over music**: on the waiting screen (0 to 50 s) and the break before AFTER it
  wrote cast-flavoured talk nobody spoke (wrong honorifics, a sign-off as AFTER began, a story-like
  souvenir scene). Silero VAD drops lines whose surrounding 20 s hold under 15% speech: 10% of all lines,
  every checked block in silence with the members' lip sync at 0. Songs (karaoke streams) are skipped
  by Gemini itself; a couple of lyric lines get through.
- **Speakers: Gemini's labels are poor** (about 60% consistent with the voices). Per line, the first of:
  the recording's lip sync (`lip/` chunks, from each member's voice) when one member clearly leads; a voice
  classifier (sherpa-onnx CAM++ + ERes2NetV2, the models autosub's subtitling-projects use) trained on the
  stream's lip-settled lines (99% right on held-out ones at p ≥ 0.7); the lip leader by a smaller margin;
  Gemini. Over the 71 streams with avatars: lip 79%, voice 6%, loose lip 7%, Gemini 8%. Two Gemini habits
  had to be undone first: it nests interjections inside the speaker's long line (one voice can't say two
  things at once, so a decided overlapping speaker is excluded), and returns a line said in unison once per
  voice (kept once). Each member's mouth activity is scaled by her own 90th percentile, floored at 0.1:
  without the floor a member who barely moves her mouth had her noise amplified into speech (wm-20260301,
  wm-20250626). To fix speakers after translating, redo only the lip stage (`--redo lip --until lip`,
  then `--redo subs`): `write_subs` takes cue speakers from a lip stage newer than `formatted.json`.
- **Streams with no 3D member** (13) have no lip sync: solo streams take the one member; the others use a
  voice bank, the lip-settled lines of every other stream (`--voice-bank` rebuilds it; 96% right
  leave-one-stream-out, 98% with 2 members, 92% with 4 or more).
- **Translation**: autosub's claude-cli provider (Opus). It can't run inside a Claude Code session (the
  `claude` wrapper's sandbox-exec doesn't nest): run the translate stage from a terminal (`--jobs 3`).
  The local Qwen4-35B (Ollama) translated as well on most lines but slipped on self-reference (徒町 as
  "having Kosuzu around") and is about 6× slower.
- **This Mac**: uv's managed Python 3.12 gets SIGKILLed; use
  `UV_PYTHON=/usr/local/fbcode/platform010/Python3.12.framework/Versions/3.12/bin/python3.12`.

### Timeline cameras (`export_live_timeline_camera.py`, `src/live/timelineCamera.ts`)

While a song plays the switcher is usually on CameraType 10 (Timeline): the song's own camera work, the
`<Song>Cam` sub-timeline its Root timeline starts. The viewer's On air view plays it
(`LiveStage.timelinePose`; a live with `timelineCameras` but no `camera.json` follows the song cameras too).
Matches the Bloom Garden Party archive video shot for shot (close-ups, look-at and wide shots of Dream
Believers). From the 5.1.0 code (`Inspix.Timeline.ActiveCameraTrack` / `ActiveCameraClip` /
`ActiveCameraMixerBehaviour` / `LiveCameraTrackCore`):
- **Rigs**: one per AnimationTrack, `Cam_X / Cam_Move / Cam_RotY / Cam_RotX / Cam_PosZ / Cam_Offset (180°) /
  Cam_Rot / Cam`, plus `Aim_Cam_X / Aim_Cam_Move`. Clips animate local positions, local euler angles
  (generic binding attribute 4) and the Camera's `field of view` (not a physical camera:
  `m_projectionMatrixMode` 1). Binding paths are CRC32s of the path relative to `Cam_X`.
- **ActiveCameraTrack** clips name the rig on air (`activeCameraBindableField`) and set its root
  (AnimationRoot = `Cam_X`) to a base point in world space every LateUpdate, position only: the
  weighted mean of `trackingPoints` (character id, HumanBodyBones, weight; normalized over the members
  found; none = the world origin; `useComplexBasePoint` false = always the origin), `ignoreHeight` → y = 0.
  `Vector3.SmoothDamp(smoothTimeSec)` per clip with `Time.deltaTime`, snapped at clip start and on every
  frame a tracked member is missing; `shouldUpdateTracePoint` 0 freezes it at clip start.
- **Look-at** (`trackingMode` 1): the aim root follows the base point, the camera keeps its offset from
  its root as if the root were at the origin and turns to `Aim_Cam_Move` (LookRotation, world up).
- **Overlaps**: same rig, both base-point → the root lerps between the two base points by clip1's
  weight; same rig, both look-at with the same aims → the aim lerps; anything else the game
  cross-dissolves two render cameras (`AlphaBlendCamera`), which the viewer cuts at the halfway point.
  Gaps hold the last clip. Base points are stateful (SmoothDamp); a seek snaps them, so a damped shot
  (`smoothTimeSec` up to 10 s) only matches the broadcast when played in from its clip start.
- Exported per song to `<live>/camera/<timeline>.json` (constant channels as one frame; 0.5–1.7 MB each),
  listed in `index.json` `timelineCameras`. Bloom Garden Party has them (and `camera.json`, from
  `alst_export.py --items`; its index only gained `camera` / `cameras` / `timelineCameras`, the original
  is in `.inspect-tmp/live-backups/`). 竜胆祭 and The Buds still have timeline bundles too.

### Idol camera and the broadcast's Target camera (`src/live/idolCamera.ts`)

The viewer's fan cam is the game's idol camera, and On air plays the switcher's Target shots (5.1.0 code):
- **Player idol camera** (`LiveCameraType` 4, `IdolTargetingCamera`: `IdolFrontCraneCamera` +
  `FesLiveManualTargetFieldOfView` on `Inspix2DCamera`, whose parent `AudienceRoot` is turned 180° about y).
  The tracked point is the member's Head bone (no offset). Every FixedUpdate (0.02 s): the camera's angles to
  the head, measured in its own frame (so it settles about halfway) and clamped to pitch ±30° / yaw ±90°, are
  SmoothDamped (0.25 s) into `localRotation = gapRot · Euler(-pitch, yaw, 0)`; the position is
  `SmoothDamp(head, 0.25) + gapVec + (0, 0, 5)` (5 m audience-side, world); `fov = 2·atan(boundSize /
  distance)` (`boundSize` 1, so 22.6° at 5 m). Pan (`gapRot`, ≤ 90°), track (`gapVec`, ≤ 2 m) and zoom
  (`boundSize` 0.1–3) are the player's; a target change snaps back. Not focusable (off stage, or hips outside
  `focusCameraAreaLimit` x ±5 / z ±10) → the arena view (0, 0.856, 6.223), euler (2, 180, 0), fov 41.781.
  Values from `FesLiveIdolCameraSetting` "IdolCamera" (APK sharedassets14) and `3d_cameraparam_35…39`.
  The viewer maps the gestures to drag / right-drag / wheel (game sensitivities, tuned for phone pixels).
- **Broadcast Target camera** (switcher CameraType 2, id = characterId × 100 + index; `Inspix.TargetCamera`:
  `CraneCamera` + `ManualTargetFieldOfView`): position `SmoothDamp(head, 0.25) + (0, 0, 2.3)`, fixed
  rotation Euler(0, 180, 0), fov SmoothDamped (1 s, LateUpdate) to `2·atan(0.3 / distance)`. Matches
  Bloom Garden Party's Kaho shots (3948 s, 4286 s) frame for frame. The game runs it continuously; the
  viewer starts it settled when it comes on air. Not decoded yet: the switcher's zoom commands
  (`CameraSwitchCommandReceiver.ZoomCommand`, RpcId 1) and `CharacterFocusableReceiver` (per-idol focus
  off), both in the recordings.

### Live venue and its lighting (`export_live_stage.py`, `export_live_lighting.py`, `export_live_dmx.py`)

- **Venue**: `scripts/export_live_stage.py 3d_stage_39` exports the scene bundle
  (`Assets/.../Live/3d/Scenes/3d_stage_39.unity`) to `live/stage/<stage>.glb`: node pids =
  Transform path ids (what `<stage>_fixtures.json` uses), TEXCOORD_0/1/2 + COLOR_0, static-batched
  renderers cut out of their combined mesh into `<name> (batched)` nodes with `extras.renderer`,
  LOD 1+ skipped, disabled renderers flagged, blending read from the shader's forward-pass `m_State`,
  every material property in `extras.unity`. (The first `3d_stage_39.glb` came from an uncommitted
  exporter; `--compare` checks a new export against it.)
- **Lightbake shading** (all `RS_LightBake_*` variants): `base(uv0) × _BaseColor ×
  _BaseColor_intensity × clamp(vertexColour + _VertexColor) × _Default_LightMap(uv1) + Σ_c
  _A_Lightmap(uv2).c × _A_Lightmap_c_Intensity × _A_Lightmap_c` (c = R, G, B, A light layers).
  That is the output of `RS_LightBake_Add*`. `RS_LightBake_Ref` (stage floor) and `RS_FlowerSeal`
  use it as the **albedo** of URP Lit instead: the reflection probe (custom cubemaps,
  `scenes[0].extras.reflectionProbes`) plus `ChLight` where its culling mask has the renderer's layer
  (URP's `unity_LightData.z`, read by the forward program). **The scene has no other Light** (ChLight
  is its only `Light`, and no code creates one): the light pools on the floor are the fixtures'
  `BeamDecal` projector meshes drawn over it (see "Moving lights" below), not additional lights.
  Every lightbake shader defaults an unassigned `_Default_LightMap` or `_A_Lightmap` to **white**
  (the hall's stage floor and flower seal have no `_A_Lightmap`; RS_LightMap_Unlit* and
  `_Add_Both_Simple` have no layers at all), so the viewer routes them by shader name.
- **Main light per stage** (`scenes[0].extras.mainLight`, node `extras.layer`): ChLight's culling mask
  is layer 21 (the members) on 02, 04, 19, 21-23, 25, 26, 30, 33, 35, 37-39 (the halls among them), and **every layer**
  on 01, 03, 06, 07, 09, 15, 18, 27-29, 32, 34, 36, 40, 41 (most rooms, the beach). There it lights
  the URP Lit floors: the beach floor (A Day in Summer Light, no timelines) drew black without it.
  ChLight casts no shadows anywhere. Not applied: the ambient term (vertex SH × diffuse): the
  scenes save `m_AmbientIntensity` 0 or 1 but a probe that doesn't follow it (≈0.17 on most, 0 on
  02/04/07), and which one the player uses isn't in the data; and `_NormalMap`.
- **Reflections** (`scenes[0].extras.reflectionProbes` / `skyboxReflection`; `stageLighting.ts`
  `probeFor`, `RealtimeProbe`): URP's forward programs sample one cube, `unity_SpecCube0` (no
  `_REFLECTION_PROBE_BLENDING` variant). Per renderer: of the probes whose boxes its bounds touch, the
  highest `m_Importance`, then the most overlap; where none touch, the scene's **generated skybox
  reflection** (`RenderSettings.m_GeneratedSkyboxReflection`, a 128 px cubemap Unity bakes from its
  `Default-Skybox`: RGB24 on 01 and 39, ASTC on 18; × `m_ReflectionIntensity`). 02 and 04 have no skybox
  material and no generated reflection (`skyboxReflection: false`): black, taken to be the engine's
  default cube (no reflecting renderer there falls outside a probe anyway). Probe modes: custom
  (2) and baked (0) carry their cubemap; **realtime** (1: stages 01 and 18, `Reflection Probe`, 10 m box)
  is re-rendered by the engine **every frame** (`m_RefreshMode` 1), 16 px, from its transform, clip
  0.3–50 m, cleared to grey (0.64), static objects only. The viewer renders it with a CubeCamera into two
  targets in turn; the static flags it would filter on are stripped from player builds, so it draws every
  venue renderer (not the members). Its stale `m_CustomBakedTexture` (`Hall01_ReflectionProbe`) is
  unused. Without a reflection (exports before 2026-12-10 on 01/18) a Ref floor fell back to its plain
  albedo, which is why ChLight didn't reach 01/18's floors in #104.
- **Unported shaders are left out**, not drawn as a flat texture (`LiveStage.prepareVenue`; the
  diagnostics list them as "venue parts not drawn"). `uv run python -I scripts/audit_live_shaders.py
  <dir with stage/ prop/ item/> --unported` lists what still needs a port. As of 2026-12-10: URP Lit
  (s32's floor, the hall's front tables on 01/18, penlight holders; items' glasses lenses and props
  still draw it flat), `RS_Shadow_Alpha` (38/39 curtain shadows), `RS_Kirakira_Byoubu_2510` (37's
  folding screens), URP Particles/Unlit, `RS_VertexWind` (02's tanzaku) and `RS_Cutout*` (04).
- **The beach's sea, its reflection and the moons** (`stageLighting.ts` `createOceanMaterial`,
  `createUnlitGraphMaterial`): `RS_Ocean` builds its normal from the tangent frame alone (tangent-space z
  dropped) and `Kaigan_Sea` has no tangents. A mesh without them gets **TANGENT (1, 0, 0, 1)** (and NORMAL
  (0, 0, 1)), measured on Metal in Unity 2022.3.62f2 (the game's version) and 6000.7 with a probe shader
  (a quad without tangents drawn into a float target through a CommandBuffer; `GL` + `DrawMeshNow` draws
  nothing in 2022.3 batch mode). Running 2022.3 here: install it with the Unity CLI (`~/.unity/bin/unity
  install 2022.3.62f2 -d .inspect-tmp/unity-2022.3.62f2`; `/Applications` needs admin), get Santa approval
  for its ad-hoc-signed tools (`Tools/netcorerun/netcorerun`, `Tools/UnityShaderCompiler`,
  `Tools/ilpp/Unity.ILPP.Runner/Unity.ILPP.Runner`, `Tools/ilpp/Unity.ILPP.Trigger/Unity.ILPP.Trigger`;
  `internalfb.com/intern/appvote/<sha256>?origin=santa&uuid=<IOPlatformUUID>`), and launch it from
  Terminal.app: launched from the agent session its Package Manager is killed and macOS's Metal compiler
  can't write its module cache (`com.apple.metalfe`: Operation not permitted), so no shader builds. `RS_VertexWind_Alpha`
  and `RS_Glow` (Shader Graph unlit) have an alpha-to-mask branch, but URP 14 sets
  `_AlphaToMaskAvailable` only in the opaque pass (`DrawObjectsPass`: MSAA > 1 and opaque) and both sit in
  the transparent queue (3000, 2952), so their alpha is the texture's. (The live view does render with
  MSAA: `AlphaBlendCamera`'s ctor, 5.1.0 RVA 0x4F3CF08, takes its render textures' sample count from the
  URP asset's `m_MSAA`, field 0x5C.) Unity's `_TimeParameters.x` is the playback time (`venueClock`).
- **Bloom** (`src/live/bloom.ts`): the venue scene's only volume is a global `Volume` with
  `GlobalVolumeProfile2504` holding one `Inspix.PostProcessing.InspixBloomVolume` (iteration 4,
  threshold 1, intensity 1.5, tempTexRes 0.75; lowResolution not overridden, so the ctor default
  false; ctor RVA 0x4FAB8F4: defaults 5 / 0.5 / 0 / 0.6, threshold clamped to [0, 1]). No timeline
  has an InspixBloomTrack. It isn't URP's Bloom: `InspixPostFXRendererFeature` (on Fes live's
  renderer `FesLiveURPData`, pass event 500 = AfterRenderingTransparents) runs
  `InspixPostFXRenderPass.Execute` (0x4FAB00C) for cameras with `CameraInspixPostFXSetting` enabled,
  `Render` (0x4FAB1C0) skips intensity <= 0, `ApplyBloom` (0x4FAB2C4): copy the camera target
  (`_SourceTex`), pass 0 into (int)(0.75 × Screen) / 2, pass 1 for each further iteration (halving,
  stopping before a side < 4), pass 2 from the smallest target back onto the camera target. The
  temp targets are `GetTemporaryRT(id, w, h, 0, Bilinear)` = default LDR format, 8-bit. Shader
  `Inspix/InGame/PostProcessing/Bloom` (`InspixBloomMaterial`, `resources.assets` in the 5.1.0 APK's `data.unity3d`, `.inspect-tmp/llll-alfa/dl/`): pass 0 =
  average of 4 bilinear taps at (±1, ±1) source texels × max(b - threshold, 0) / max(b, 1e-5),
  b = max(r, g, b) (hard threshold, no knee); pass 1 = the same taps; pass 2 = source + intensity ×
  4 taps at (±0.5, ±0.5) of the smallest target; pass 3 = debug. **HDR**: the Fes live view
  (`School.LiveMain.DynamicCamera` → `Inspix.AlphaBlendCamera` ctor 0x4F3CF08) renders into
  `B10G11R11_UFloatPack32` render textures and URP takes the camera target format from the target
  texture, so values above 1 survive (the URP asset `InspixLiveURPAsset`, chosen for Fes by
  `InLiveSettingChanger.SwitchToLiveSceneSetting`, also has HDR on, 32-bit precision, MSAA 2x;
  `CameraManager.AddCamera` sets every live camera's `allowHDR` to `isActiveAntialias`, which nothing
  sets, but that doesn't apply to a camera with a target texture). URP post is on for live cameras
  but has no overrides (LDR grading: clamp + neutral LUT), and `Hidden/AlphaBlend` clamps the RTs
  for display: no tone mapping. The reader renders into a half-float target only while the venue is
  shown (the plain floor has no venue scene, hence no volume: the stack's intensity is 0).
- **Per-segment lighting**: each 3d_timeline's Root timeline starts sub-timelines through
  ControlTracks (BG, CharacterLighting, Effect, Pinspot, FixtureSequence, ...). `RendererTrack`s
  (BG) set the venue's `_BaseColor`/`_A_Lightmap_*` (and swap `_A_Lightmap` textures) per
  renderer: the hall's house light runs at ~0.1-0.2 in songs and dark MCs, and the layers carry the
  coloured washes. `AvatarRendererTrack`s set member material values (`_MainLightIntensity` stays
  1.0 on face/body). Mixing (`RendererMixerBehaviour`, `IntegratedRendererClip.FindActiveClips`):
  first two clips containing t, w = EaseInOut(0,1,1,0)((t - b.start)/(a.end - b.start)), value =
  a·w + b·(1-w), w > 0.99 / < 0.01 snap; no clip -> the material's own value.
  Plain `AnimationTrack`s in BG set the reflection probes' `m_IntensityMultiplier` per segment (bound
  by name: the track name is the probe's scene path). The hall floor shows nothing but `Reflection
  Probe_LIVE`, which the scene stores at 0.7 and the timelines set from 0.2 (dark transitions) to 4.0
  (BGP's MCs), each segment blending in from the last over its first second; `_Seal`, `_MirrorBall`
  and `_Mark` too, and 4 clips fade within themselves. Their weights follow Timeline 1.7.7's own source
  (`RuntimeClip.EvaluateAt`, `TimelineClip.EvaluateMixIn/Out`, `Extrapolation.CalculateExtrapolationTimes`,
  `WeightUtility.NormalizeMixer`; in a 2022.3 project's `Library/PackageCache/com.unity.timeline@1.7.7`),
  and what the clamped total leaves goes to the probe's own value. They write to the probe's `users`
  (whatever "Reflections" above gives each renderer; Unity 2022.3's `Renderer.GetClosestReflectionProbes`
  agrees for 3d_stage_39: both stage_floor renderers get `_LIVE` at weight 1). Tracks on the timeline
  prefab's own objects (`Root/UniqueRoot/MirrorBall_anm/...`) aren't venue probes and are skipped.
  `export_live_lighting.py <live dir>` writes all of it to `renderers.json` (+ swapped textures);
  `src/live/stageLighting.ts` applies it.
- **Member shading** (`src/live/memberToon.ts`): the live costumes use the very same shader objects
  as the story ones (`MELPOT/Toon/UberToonShader` from the same bundle, `Character/ToonShader_
  CharacterEye`, `..._CharacterHighlight`, `Highlight_Distortion` on the inactive EyeLens), so the
  viewer runs `gameToonMaterial.ts`'s converted programs (outline pass, stencil, render queues) when
  the GLB has `extras.unity` (`export_live_costume.py` writes it, plus tangents, node `rootBone`,
  `active`/`rendererEnabled` and `meshCategory`); older GLBs fall back to MeshToon. The live world
  is x-mirrored (`setUnityWorldMirror("x")`; the story's is z-mirrored), which matters for the light
  direction and `_MainLightOffset`. Lighting: `LiveSceneControllerLogic.LoadLocationAssets` loads
  the stage scene with `AddSceneViewAsync(name, active: true)`, so its RenderSettings apply. Main
  light = `ChLight`, the scene's only Light: directional, (1, 1, 1) × 1, world rotation (45, 180, 0)
  (from the audience side, 45° up), culling mask layer 21, never rotated by code. Ambient = the
  stored probe (Skybox mode; the client has no RenderSettings ambient setters, they're stripped);
  the toon shader reads only SHA.w = sh[ch*9] - sh[ch*9+6] = (0.155, 0.192, 0.265), as a floor
  `max(sRGB(SH), 0.1)` under the light colour, so it's what's left when tracks dim the key light.
- **Avatar tracks** (CharacterLighting): `AvatarRendererTrack.useAvatarPartsSelector` picks either
  every material slot of the character's renderers in `modelPartCategoryIndexes`
  (`Inspix.CharacterMeshCategory` 0 Face, 1 Hair, 2 Cloth, 3 Skin, 4 Eye, from the prefab's
  `CharacterMeshReference`; `AvatarModelsMaterialSlotResolver` takes `Range(0, materials)`), or
  `materialRefDataArray` (mesh name + slots; fes-20260330 uses it only for `Eye` slot 0, the
  highlight, `_MainLightIntensity` 1.5-2.5). `textureStPropertyNames` are vectors applied with
  `Material.SetVector` (`RendererTrackCore.FlushAllValues`), blended like colours: `_MainLightOffset`
  (added to the light direction; body (0, 1..5, 0)). Songs set `_OverrideMainLightColor` 1 with a
  dim `_KeyLightColor` × `_MainLightIntensity` (1.0 on face/hair/cloth/skin), so members sit near
  the ambient floor (there are no additional lights, and the DMX floor pools never land on members). `_MainLightOffsetMode`
  is keyword-backed and only changes the float. Tracks apply only with the 3D stage shown; the
  plain floor view keeps the materials' own values under ChLight. Not applied: the highlight's
  values (its program isn't converted; `createEyeHighlightMaterial` is the story's hand port).
- **Moving lights** (`Inspix.Dmx`, a lighting console; `scripts/export_live_dmx.py <live dir>` ->
  `dmx.json` + `dmx/<timeline>.json` + `dmx/*.png`; `src/live/dmx.ts` plays, `dmxRender.ts` draws;
  `node --experimental-strip-types scripts/check_live_dmx.mjs <live dir> --cue <t>...` checks the
  playback without a browser). The old `live/<live>/lighting/` files came from an uncommitted exporter
  and aren't used. RVAs below are the 5.1.0 `libil2cpp.so`:
  - Scene: one `Fixture` per light (`fixtureId`; every `FixtureProperty`'s default as a `RangedFloat`
    {normalized value, min, length}: real value = min + value × length; gobo/beam texture lists) with a
    `BasePropertySetter`. 162 moving heads (Spot/Wash/set) have a `FixturePropertySetter` with
    pan/tilt transforms, a `BeamCylinder` cone and a `BeamDecal` floor pool (93 of them through
    `CompoundFixturePropertySetter` together with a `VlbFixturePropertySetter`, a VolumetricLightBeam
    variant that `VolumetricLightBeamSwitchingTrack` clips swap in; the compound setter turns its own
    pan/tilt transforms, at once (`SetPan` 0x4FADA04), and its inner `FixturePropertySetter` has none:
    exports before 2026-12-09 read them from the inner one, so those 93 never moved); 41 Densyoku/Mole lights drive
    their mesh's `_BaseColor`; 24 lasers use `Noriben/noribenLaserLightSc`. HASU, MB, truss, the 16
    `demsyoku` and Baloon fixtures sit on inactive objects (not in the GLB, not drawn by the game).
  - `FixtureProperty` codes: 101 Dim; 201 Pan, 202 Tilt, 203 Roll (degrees); 301-303 Color R/G/B;
    401 BeamZoom (cone angle, degrees), 402 BeamRange (m), 403 SourceDiameterWS, 404/405 ShaperX/Y;
    501 BeamBaseTexture, 502 StrobeSwitch, 503 StrobeSpeed, 504 BeamRotateSpeed, 505 BeamFresnel,
    506 BeamZoomAtten, 507 BeamRangeAtten, 508 BeamMesh, 509-511 RootBoost power/range/atten;
    601 Gobo2BaseTexture (gobo wheel index), 602 GoboZoom, 603/604 GoboRangeMin/Max, 605
    GoboAttenuation, 606 GoboBaseMapFactor, 607 GoboAlphaCoefficient, 608 Gobo1BaseTexture, 609
    GoboSrcColorBlendMode (the pool's `_SrcBlend`; a BlendMode field, range 0..10, not a RangedFloat); 701-703 transform offsets. Layer index =
    category × 11 + code % 100 - 12 (`FixturePropertyLayer.GetIndex`). Values are real units, clamped
    to the fixture's range (`FixturePropertyLayer.SetValue`, 0x4FBF524).
  - Playback: each segment's `FixtureSequence` and `ManualFixtureSequence` sub-timelines have a
    `FixtureSequenceTrack` (bound GameObject = the `FixtureCue`s, in `GetComponentsInChildren`
    order); clip `cueIndex` is 1-based into that list. `FixtureSequenceMixerBehaviour.ProcessFrame`
    (0x4FCBA28) takes clips with Timeline input weight > 0.001 (EaseInOut blends/eases), time =
    `syncEffectTime` + clip time, `WeightData.Create` (0x4FB69B8; fadePosition/Color/Focus give
    category weights time/fade, individualFade per fixture+property, individualDelay), marks the earlier
    of two clips as fading out, and calls `FixtureCue.PlayCues` (0x4FB1850): value layers (weight from
    `WeightData.GetWeight` 0x4FB2BB0; `Fixture.AddProgrammerValue` 0x4FB0254: programmer value =
    lerp(current value, cue value, w), so values persist across cues and frames; a fading-in cue snaps
    non-dim properties of fixtures that were dark in the previous cue), flush, effect layers
    (`EffectLayerData.GetValue` 0x4FB29DC: phase = time/60 × BPM speed × speedScale, direction,
    phase offset, width, then a Form curve remapped low..high; effect value = programmer value + (v -
    programmer) × w), flush, and the shader globals `global_BeamIntensity`/`global_GoboIntensity` = Σ
    cue intensity × clip weight. Both tracks run every frame; in fes-20260330 FixtureSequence carries the
    value layers and ManualFixtureSequence the intensities plus more effects, so the viewer evaluates
    them in Root track order (FS, then MFS: the globals end up from MFS). That order is an inference;
    the game's sub-director update order isn't in the data. `FixtureCue.Prepare` (0x4FB243C) resets the
    programmer values at a segment's first frame; `FixtureCue.Stop` at graph stop flushes effect
    properties back to programmer values; the fixtures otherwise keep their state into the next
    segment.
  - Forms (waveforms: Sin, Pwm, Chase, colour chases...): `Inspix.XmlExportedForms`, loaded with
    `Resources.Load` from `scriptableobjects/xmlexporteddata/xmlexportedformdata` in the APK's
    `data.unity3d` (not in the bundles; read without a type tree, fields in dump.cs order).
  - Setter (`FixturePropertySetter`; in play mode it caches values and applies them in `LateUpdate`,
    0x4FC3C30): pan/tilt `localRotation = AngleAxis(angle, localRotation × axis)` (all rest rotations
    are about the axis); strobe multiplies dim by `1 + clamp01(switch)(0.5 cos(12π t speed) - 0.5)`,
    zeroed below 0.9; `_BaseColor` (cone) / `_Color` (pool) = (r, g, b, dim) through Color32 (clamped to
    0..1, quantized); renderers enabled while dim > minimumDim (pool also needs goboAlpha > 0); cone
    transform scale (D shaperX, range, D shaperY) with D = 2 tan(zoom/2) range + sourceDiameter,
    `_SourceDiameter` = sourceDiameter / D; the pool volume spans goboRangeMin..Max along the beam
    (`InternalSetGoboScale` 0x4FC2120); `_BaseScroll` integrates rotateSpeed × 0.3 per frame; zoom also
    sets `_BaseMapFactor` of the pool = remap(1 - zoom01) into goboBaseMapFactor's range. Gobo index =
    floor(clamp01((v - min)/length) × count) (`GetArrayIndex` 0x4FC26F8).
  - Shaders (Metal programs in the shader bundles, extracted from the LZ4 `compressedBlob`):
    `BeamCylinder` (cone mesh y -1..0, source end scaled by `_SourceDiameter`, fresnel, root boost,
    range/zoom attenuation; Blend OneMinusDstColor One, Cull Front, ZWrite off); `BeamDecal` (a
    projector box y -1..0: scene position from `_LowResolutionDepthTex`, gobo texture over a cone cross
    section, distance falloff by `_LightRange`/`_NearAtten`; Blend [_SrcBlend] One with _SrcBlend 1 or
    2 = DstColor, ZTest off, Cull Front; the `_IS_ANDROID` variant this client enables multiplies by 0.9
    for additive blends). The game draws the pools with the "IgnoreAvatarDecal"
    `LowResolutionRenderFeature` (APK `resources.assets`: passTag BeamDecal, BeforeRenderingTransparents,
    scale 0.5, blended back bilinearly with stencil Equal 0), so they never land on the members, and
    renderers on layer 25 (`CoreLayerDefine.IgnoreBeamDecal`: chairs, seat floor, stage edge, speakers;
    `dmx.json` `ignoreDecal`) don't get them; the viewer gets the same result from the draw order
    (receivers, pools, then members and layer 25) with a full-resolution depth pass of the receivers
    (camera layers, redrawn only when the view changes; pools depth-tested GreaterEqual against it).
    `RS_DensyokuLight_2508` (sRGB(_BaseColor) × texture × intensity × dim, overlay
    with a world-space noise texture; Blend SrcAlpha One). The cones and pools are the scene's first
    content above 1 in the half-float bloom target, so they bloom like the game's (OneMinusDstColor
    and DstColor blends are unclamped on float targets there too).
  - Follow spots (`LightLookAtTrack`, `dmx/<timeline>.json` `lookAts`, `src/live/lightLookAt.ts`):
    each track (named after the fixture's scene path, bound by name at run time) turns one light onto a
    member's `HumanBodyBones` bone, or the weighted mean of several, over the cues' pan/tilt. The point
    is taken when a clip starts and kept, or SmoothDamped (0.3 s) for `IsFollowing` clips; pan =
    −atan2(x, z), tilt = atan2(√(x²+z²), −y) in the setter's frame, Slerped from the cue's direction
    while a lone clip's weight is under 0.99. 179 clips in BGP (spots on the singer in songs, and
    whole-MC follow spots on the talkers); every live with `dmx.json` but fes-20241028-2 (talks only) has
    some. Details and RVAs in
    lightLookAt.ts.
  - `scripts/live_track_coverage.py <live dir>` lists the Timeline track types a live's timelines use and
    which exporter reads each: run it when porting a new part of the show (LightLookAtTrack sat unread
    until a spot visibly missed its member). It goes by track type, so a type read for one use passes
    for every use: BGP's `AnimationTrack`s also animate `Sc_bg026_Hall_2/monita`, which nothing reads.
  - Not played yet: the VolumetricLightBeam cones the switching
    tracks select (the viewer always draws the `BeamCylinder`), lasers, `BeamRootBoostTrack`,
    `MimicLensFlareByBeamCylinder` lens flares, Densyoku/blinder renderers not attached to fixtures,
    and the audience penlights (`AudiencePenlightTrack`).
- **Time-driven objects (`Inspix.TimedAsset`).** Only `3d_stage_02` (金沢駅東広場, 104期 TWINKLE STAR
  FESTIVAL!!, `fes-20240731`) has any, out of every stage and With×MEETS room: two fountain
  `DigitalClock`s (hour % 12 and minutes, each digit a ParticleSystem emitting from its digit mesh) and
  two `PlayableDirectorTimedTrigger` Shinkansen timelines (`_toucyaku`, an arrival, at 19:54:30,
  20:00:30, 22:22:30 and 22:31:30; `_syuppatu`, a departure, at 20:47:30). They run on the time the stream sends
  (`DateTimeReceiver` → `DateTimeProvider`; `AtelierDateTimeProvider` is editor tooling with
  `useDummyTime` off). In MRS recordings that's a 1 Hz `ReceiveTime` RPC (byte[4]: day, hour, minute,
  second, JST), the broadcast's own clock. `scripts/live_datetime.py` fits it to the video as index.json
  `dateTime` (`epochMsAtVideo0`, `utcOffsetMinutes`). `scripts/export_live_timed.py` writes
  `live/stage/3d_stage_02_timed.json` (digit sample points, slot matrices, particle values, train curves
  and trigger times; the clip asset's own position offset is folded into the curves), `_timed.glb` (the
  train) and `_timed_pt_funsui_ClockWater.webp` (the digits' particle texture, a 4×4 flipbook of water
  splashes). `src/live/timedAssets.ts` draws each digit's particles as additive point sprites with the
  flipbook, start colour and colour over lifetime, and shows each train while the wall clock is inside a
  trigger window. No other live has `dateTime` yet; ALST recordings send the time as a 16-byte
  `DateTimeConvert` (ticks + SyncTime), not decoded.
- **3d_stage_02's own shaders.** The fountain, plaza floor and roof lattice use
  `RS_LightMap_Unlit(CutOut)`, which `stageLighting.ts` renders with the lightbake material but with
  their own middle factor: Shader Graph converts `_DefaultLightMap_Color` (HDR, 1.98 here) to sRGB
  (1.35) and multiplies by the vertex colour; treating it like `RS_LightBake_*` blew the clock face out
  to white. The station dome's glass is `RS_Glass` (`createGlassMaterial`): lit like URP Lit plus its
  reflection probe at mip 0 × `_ReflectionStrength`, alpha `_GlassColor.a` (0.35). No light reaches it
  in the venue, so it's the `DomeReflection Probe`'s reflection at 35%, the probe chosen per renderer by
  box overlap (`probeFor`). The basic-material fallback drew it opaque (its texture's alpha is 1), which
  hid the Shinkansen platform from every audience-side camera.

### Live archive list (`Tecotec.SchoolConnectArchiveList*`, `src/live/LiveBrowser.tsx`)

The choreo viewer's live browser (`live.html` without `?live=`, or its header's Archive button)
copies the game's archive tab. RVAs are **5.1.0** (`data-inspect/client-dump-5.1.0/`):
- `SchoolIdolMeetUI` (スクールアイドルコネクト) tabs → screens (`OnTabChanged` 0x40B5BF4, jump table at
  0x1b02180): 0 MyPage, 1 SeasonList, 2 **ArchiveList**, 3 WithStationList, 4 MusicVideoList,
  5 RankingList.
- `SchoolConnectArchiveListView`: a `LoopListView2` whose row 0 is `archiveHeaderNode` (filter, sort,
  order toggle; `RowCount` 0x406CE58 = rows + 1), then `LiveArchiveRowItem`s of two `LiveArchiveItem`s.
  `get_archive_list` pages 16 at a time (`ArchiveLimitCount`); a cell click goes straight to
  `LiveSceneHelper.OutGameToLiveAsync` (`EnterToLiveScene` 0x406E184).
- Cell (`LiveArchiveItem.UpdateVisual` 0x406B454, model ctor 0x406BB50, built in `AddRowItems`
  0x406C248 from `LiveInfo`): thumbnail (`thumbnail_image_url`, 480×270 JPEGs with the date drawn in;
  `SetRecordDay` 0x406B85C sets the day text to "" even though it's given `LiveEndTime`), name
  (`TextAutoScroll`: ctor defaults wait 3 s, scroll 10 s, gap 50), playing time
  (`SchoolText.ToTimeSpanString` 0x441A0BC: `hh\:mm\:ss` from an hour, else `mm\:ss`), With Star
  icons (`SetWithStar`: icon i on when i < the player's `earned_star_count`) and the アフター icon
  (`GetAfterType` 0x406BCFC: None for Fes×LIVE, `live_type` 1; else None without an AFTER, CanWatchAfter
  or CanNotWatchAfter by the player's admission).
- The two アフター filter rows are `FilterAfterExist` (an AFTER or not: `has_extra`) and
  `FilterAfterAdmission` (the player's own admission). The browser has the first only (`hasAfter`).
- `ArchiveFilterPopup`: live type (指定なし / With×MEETS / Fes×LIVE), the two アフター rows (only
  interactable for With×MEETS, `UpdateAfterFilterInteractables` 0x4066D10) and per character
  指定なし / 出演 / 非出演 (`FilterCharacterCasting`); `ArchiveSortPopup`: the response's
  `sortable_fields` (日付順 = `live_start_time`, With Starの数 = `star_count`) plus an asc/desc toggle.
  Defaults: `live_start_time`, descending (`SaveDataStorage` ctor 0x3F37A18; the HAR captures'
  requests agree). Filter state persists (`SaveStorageFilteringState`).
- The UI isn't in the asset bundles (`ios_index.jsonl`) or the resource catalog
  (`mega-metadata/R2606002_ios.zip` `manifest.sqlite`); it ships in the APK's `data.unity3d` (no type
  trees on the script MonoBehaviours: walk the GameObject/Transform tree and read PPtrs and strings
  from the raw data). The screen is scene `level28` (`Canvas/SafeArea/SchoolIdolMeetUI`, tabs
  MYPAGE / ARCHIVES / With×STATION / MUSIC VIDEO / RANKING), its sprites (`ui_idolmeet_tab_icon_*`,
  `gauge_on/off` stars) in `sharedassets28`; `ArchiveFilterPopup` / `ArchiveSortPopup` are prefabs in
  `resources.assets`, drawn with procedural rounded rects and gradients rather than sprites. Read the
  colours from the raw Graphic data (`m_Color` right after `m_Material`; `GradientColor` = 4 colours):
  every gradient runs #65defc → #938aff (filter button while a filter is set, popup header with
  `title_deco_01`'s white diamonds, OK, the radio buttons' 25 px dot inside a #e7e9ea ring), section
  labels are #73a1ff pills, text #5e6c75 on a white card (r 40). Member rows are text only. The
  browser keeps its dark theme but uses that gradient, pills and radio style; its data rows (3D viewer,
  motion, video: 指定なし / あり / なし) are its own.
- **Fes×LIVE and With×MEETS share the ARCHIVES tab**, mixed, and a cell has no type marker. The only
  split is the popup's `LiveTypeFilterItem` "LIVE種類": 指定なし / With×MEETS / Fes×LIVE, in that order.
  The browser's All / With×MEETS / Fes×LIVE tabs above the list are the viewer's own, setting the same
  value (with 29 concerts among 369 streams, the popup alone buried them).

`scripts/build_live_index.py` writes `public/data/live_index.json` (committed) from the archive list
(`.inspect-tmp/llll-alfa/chocoie/archive.json`), the archive details (characters, venue) and the
exported lives in the bucket (matched by `index.json` `liveStart` = `live_start_time`), and converts
the thumbnails (MEGA `Assets/llll-assets-feslive.7z` and `llll-assets-with_meets.7z`: all but 2 of
the 369 With×MEETS ones, plus 4 `cover_image`s; the asset server no longer serves them) to
`live/thumbnails/<uuid>.webp`. Re-run it after exporting a live; archives without an export are listed
locked.

### Cast editor: any costume or character for a member (`src/live/wardrobe.ts`, `CastEditor.tsx`)

Each Members row has a member menu (draw her slot as another character) and a costume picker (a modal
of thumbnails, plus whose recorded motion drives the slot). `LiveStage.setCast` applies them; the URL
carries them in one compact `?cast=` (`wardrobe.ts` has the codec: a token per member in index.json order,
e.g. `319g1` = series 3019, Ginko, variant 01; `@e` = Sayaka's motion; 11 swaps fit in ~65 characters), so
Share links keep the cast. A cast costume that can't load falls back to the recorded one. What makes it
work, and the traps:
- **Any avatar takes any recording.** Every live costume's avatar has the same humanoid bones and the
  same 16/26 sub-bone order (checked across characters), so the muscles drive any costume. A cast
  costume replaces every recorded period (`Member.worn`, keeping each period's spawn root), so every
  `costumeEntryAt` caller (loading, lowMemory sweep, shadows) follows it.
- **Placement:** height scales by the worn avatar's humanScale (feet on the floor), ground position by
  the recorded costume's, so a taller body keeps the recorded formation instead of spreading ~11%.
  Another character's body keeps its own helper-bone offsets (only the packet's rotations apply).
- **Expressions don't carry over by index**: each character has her own ExpressionSettings list (Kaho
  20, Kozue 31, Hime 25 with `-02` keys, Kaho's `laught` typo), so `expressionRemap` maps the source's
  indices onto the worn face by key, label, key words, then the normal face. A disabled slot maps as the
  face her own rig draws for it (`face.ts` `RETIRED_SLOTS`); FaceRig looks slots up by `index`.
- **Slot reassign** (`source`): the source's muscles, rotation, face, lips and props, at the slot's own
  ground position (its position track).
- **Head & hair** (`head`, the picker's second tab; token `+<code>`, e.g. `309k1+301d1` = Ceras's
  training wear with Kaho's head): a viewer composite with no game equivalent (the game only swaps whole
  costumes). The rig key is `outfit+head` (`rigKey` / `outfitOf` / `faceOf`). `LiveStage.graftHead`
  drops the outfit's `3d_face_*` subtree and hair meshes (material slot category 1 or `Hair*`), then
  moves the donor's face rig and `Hair_*` meshes in. Only bones the recording drives (the avatar's
  humanoid nodes and sub-bones) map to the outfit's by prefix swap; every other bone the hair is
  weighted to stays the donor's, re-parented under its nearest driven ancestor at its rest offset from
  it. Don't map hair bones by name: `SP_BackHair_01` exists on Kaho and Ginko at different offsets and
  parents. The hair skins are rebuilt with the donor's bind inverses, the rest of the donor is freed
  (`freeParts`), and a head that fails to load or graft leaves the outfit with its own. The
  FaceBonesCopier pairs are the donor's face bones with the outfit's body bones. Placement and
  humanScale follow the outfit body; the face JSON and expression remap follow the head
  (`Rig.faceCostume`). Anything baked into the outfit's `Cos` mesh (hats, hair ornaments modelled on the
  costume) stays, and nothing of the donor's `Cos` comes along.
- **Catalog:** `scripts/build_live_costume_catalog.py` → `public/data/live_costumes.json` (committed):
  every costume model in masterdata (`costumemodels.tsv`, 473), which the viewer can load, where each was
  worn. Labels are the masterdata series names ("Live costume 01"): nothing in the data gives a costume
  its own title or song, and naming them after the songs a live shows them in is wrong (unit costumes
  appear in other songs), so don't. Re-run after exporting costumes, lives or thumbnails.
- **Thumbnails** (`live/costume-thumb/<id>.webp`, their own folder so they don't re-version the
  costume folders): rendered by the viewer itself, `scripts/costume_thumbs_driver.js` in the page
  (each costume on one slot at a standing MC moment, fes-20251031 t=900) POSTing to
  `scripts/costume_thumbs_receiver.py`; upload with `upload_assets_gcs.sh live/costume-thumb`.
- **Preview** (`src/live/costumePreview.ts`), modelled on Project Sekai's costume screen as its code shows it.
  `ScreenLayerLiveCostumeSelect` and `UIParts3DCharacterViewer` were read from the 7.1.1 client's Il2Cpp dump
  (mting314/sekai-reverse-engineering; that build moved the metadata XOR key to `0x1F3223C`); the Hasu client
  has no such screen. A click previews, and Wear or a double-click applies. Sekai's behaviour, ported:
  - **One signature pose per character, looped.** Sekai has one `costume_setting` motion per character unit
    (masterdata gameCharacterUnit3dMotions). Ours are the poses a story scene lines the nine 102nd–104th term
    members up in (`mot_00_90170`–`90178`), from the standalone motion of the same `<name>汎用N` pose where
    there is one: the lineup's own @a is the whole 12 s scene, and Kosuzu's @l there has broken hips. Kaho's
    「片手をグッとする」 exists only in the lineup, so she starts in its @l. Izumi and Ceras use shared 立ち汎用
    poses. The map is `SIGNATURE`.
  - **Costume changes don't restart the pose.** `PlayMotionCore` (RVA `0x640A740`) with `forceUpdate: false`
    keeps a playing motion. The new costume comes in at the same moment of the pose, and the old one stays up
    until it's ready.
  - **A flat silhouette behind her, offset** (the viewer's `shadowTexture` / `shadowColor`): a second pass with
    an opaque `overrideMaterial` pre-mixed with the backdrop. Object-space binds skip materials without
    `uObjectToWorld` for this.
  - **Drag to turn; wheel or pinch to zoom** towards her face, between limits.
  - **One renderer.** `LiveStage.lendRenderer` moves the stage's canvas into the picker, and the stage stops
    drawing until release. A costume already on stage is cloned (`cloneRig`: shared geometry and textures; its
    own skeleton, materials and object-space binds, recorded per mesh by `bindObjectSpace`), so it needs no
    download or upload. Anything else is built by `buildModel` like a stage rig.
  - **The grid has one tile per series**, its hairstyles (catalog `hair` = masterdata 髪型) in a balloon, like
    Sekai's colours. The hairstyle numbers are per character (Sayaka's usual is 09), so a tile is tagged only
    when its hairstyle isn't her most common one.

### SIFAS dances in the viewer (`sifas_export.py`, experimental, local only)

`scripts/sifas_export.py <music id> public/assets/live/sifas-so<id>` turns a SIFAS (School Idol Festival ALL
STARS) MV into a live folder that Hasu costumes perform (motion chunks, the MV's camera work as `camera.json`
for the On air view, the MV's lip-sync as lip/ chunks, an empty sub/ chunk, `audio.m4a`; no venue, eyes or
expressions). `--members` picks who dances which
part (centre first). **SIFAS data never goes to the bucket**: the signer serves `live/` to anyone. View it
with the dev server started as `VITE_REMOTE_ASSET_PREFIXES=live/costume/,live/costume-thumb/,live/face/,live/item/,live/stage/
npm run dev` and `live.html?live=sifas-so1060`. The sources and every format detail are in the script's docstring:
- Data: archive.org `ll-sifas-cdn-data` (decrypted JP masterdata, 51 MB: `masterdata.db`, `asset_a_ja.db`) and
  `love-live-all-stars` (the CDN packs one by one; a song's are ~25 MB). Cache in `.inspect-tmp/sifas/`. Never
  the 20 GB asset tars without asking.
- The member clips are **Transform curves on a generic rig, not humanoid muscle clips** (the Kosuzu handoff said
  otherwise), so they're retargeted by world rotation onto each costume's Avatar and solved to muscles with
  `mrs_smd.HumanPoseSolver`. The formation is each skeleton's `Move` node, in metres.
- The MV's main timeline (`m_live_3d_asset.timeline`) holds one camera clip per shot (position, euler, fov; the
  camera looks down the animated object's **-z**) and a `Member<n>` group per position whose LipSync track's
  clips are `MemberLipSyncClip {index, weight}` (index 1-5 A/I/U/E/O, 6 N closed, 13 E2, 7/8 Smile/Laugh). The
  live costumes' face rigs play them (no expressions.json: the normal face). Eye, gaze and cheek aren't read yet. Some
  stretches have the legs keyed only every 0.82 s while members travel (1:26-1:31 in so1060: they glide); the
  MV's close-up shots there keep the legs out of frame.
- Song audio is a plain CRI ACB/AWB inside a metapack (no encryption, no HCA key).

## Bookmarks and reading progress (`src/readerLibrary.ts`)

Line bookmarks (with a note) and the last line read in each part live in the browser only:
`localStorage["hasu-reader.library.v1"]` (`{ v: 1, bookmarks, progress }`), with JSON export /
import in the Bookmarks panel (`src/components/BookmarksPanel.tsx`). Import merges, newer
`updatedAt` wins. Opening the site without `?story=` resumes the part read last if it was left
mid-way, and the chapter menu opens such a part at its saved line. Lines are stored by
`lineNumber` **and** `textJp`, because a scenario rebuild can renumber lines: `resolveLine` looks for
the stored Japanese text nearest the stored number. Cleista has no equivalent; its only "bookmark"
is the URL (`?line=N`), and its favorites are per-story and need an account (`/api/favorites`).

## Inspecting the reference reader (Cleista, `pjsk.cleista.cc`)

Cleista (`https://pjsk.cleista.cc`) is the reference web story reader for UI/UX behaviour (stage
loading gates, fullscreen layout, pause-on-hide/scroll, line-list scrolling, controls).

### Local mirror & safe inspection rules

- **Local mirror in `/tmp/cleista/`**:
  - `/tmp/cleista/src/`: ~900 unbundled ES modules mirroring `https://pjsk.cleista.cc/v/<hash>/js/…`.
  - `/tmp/cleista/index.html`: entry HTML with the `#stage*` DOM skeleton and `<link rel="stylesheet">` URLs.
  - `/tmp/cleista/css/`: stylesheets (`reader-layout.css`, `reader-stage-hud.css`, `reader-controls.css`, `base.css`).
- **How to examine Cleista without hanging**:
  1. **Use the local copy in `/tmp/cleista/` first; never crawl or download in a loop.**
  2. **If a missing file must be fetched from `pjsk.cleista.cc`**, run a single `curl` with a
     browser User-Agent and a hard timeout:
     `curl -s --max-time 20 -A "Mozilla/5.0 Chrome/158" <url>`
     (Python's default `urllib` User-Agent gets an HTTP 403 from Cloudflare, and unbounded network
     fetches can hang background agents).
  3. **Grep first, then read targeted line ranges.** `reader/index.js` is ~3,900 lines; find the
     function or event listener with `grep -rn` across `/tmp/cleista/src/reader/` and read only the
     80–150 lines around the match.

### Cleista module map

| Area | Cleista files (`/tmp/cleista/src/` & `css/`) | Key symbols & behaviour |
| --- | --- | --- |
| Stage DOM skeleton | `reader/stage-template.js`, `index.html` | `.reader-stage` (`container-type: size; container-name: reader-stage`), `#stageFullcolor` (initial black cover, 1.0 s opacity fade), `#stageLoader` (centered spinner), `#stageJpLoading` (top-center loading pill), `#stagePrev` / `#stageNext` (`.stage-nav-btn`, fullscreen-only), `#stageSettingsPanel` (on-stage settings popover), `#dialogueOverlay` |
| Initial load & per-line asset gate | `reader/step-assets.js`, `reader/crash-guard.js`, `reader/index.js` | `warmStepAssets()` holds `runBeat()` (voice, typewriter, timed events) until stage assets settle (`FIRST_PAINT_WARM_TIMEOUT_MS = 15000`, `WARM_GATE_TIMEOUT_MS = 5000`). `#stageJpLoading` uses an 80 ms show grace timer and 200 ms hide debounce. While `storyLoading`, transport controls and keyboard/stage advance are blocked (`syncLineChrome()`), and `#dialogueOverlay` is hidden before first paint or while seeking to an unready line. |
| Script list & transport chrome | `reader/line-chrome.js` | `syncLineChrome()` sets `prevBtn.disabled` / `nextBtn.disabled` / `stagePrev.disabled` / `stageNext.disabled` from `storyLoading` + line index bounds, and scrolls `.line-list` minimally so the active `.line-item` stays in view without scrolling `window`. |
| Fullscreen & subtitle scaling | `reader/dialogue-layout.js`, `reader/index.js`, `css/reader-stage-hud.css`, `css/reader-layout.css` | Fullscreens `.reader-stage` via `requestFullscreen()` / `webkitRequestFullscreen()`, falling back to `.is-fake-fullscreen` (`position: fixed; inset: 0; width: 100vw; height: 100dvh; z-index: 1000`). Subtitles stay anchored at the bottom (`inset: auto 0 0 0; padding: 2.5rem 7% 5%`) with no max-width cap (`width: 100%; max-width: none; grid-template-columns: 1fr 1fr; gap: 4.2cqmin`) and scale proportionally via `cqmin` (`font-size: clamp(..., 3cqmin, 42px)`). |
| Pause when hidden / scrolled away | `reader/index.js`, `live2d.js`, `global-audio.js`, `reader/effect-clock.js`, `reader/auto-advance.js`, `reader/auto-resume.js`, `reader/freeze-probe.js` | `visibilitychange` (gated by `pauseWhenHidden`), overlay open state, and an `IntersectionObserver` (`threshold: [0, 0.05, 0.25]`) on the stage container pause audio, stop the 3D/Live2D `requestAnimationFrame` loop, freeze the virtual effect clock, pause CSS/WAAPI fade animations and mid-line timers, and discard the paused delta on wake so animations resume without a `dt` catch-up jump. |
| UI strings | `i18n/catalog/en.js` (and other locales) | `stageLoadingStory` (`"Loading {0}…"`), `stageLoadingLineAsset` (`"Loading line {0}/{1} · {2}…"`), button tooltips and aria labels. |

## Known gaps (episode 1)

The build prints referenced assets that aren't in the store. Currently unavailable or wrong:
- all 475 `3d_costume_*` prefabs (the 356 the story scripts use and the rest) are exported with
  `scripts/export_costume.py` and in the bucket, and every material uses a shader the reader
  converts, except one: Tsukasa's `3d_costume_2007900801` has a third Eye submesh (12 triangles)
  with `Universal Render Pipeline/Lit`'s `Default_Material`. The reader hides meshes with unknown
  shaders (`prepareGameCostume`), so it isn't drawn; what the game draws there is unverified.
  `scripts/audit_costumes.py` (`--props` for the props too) reads every prefab for renderers the exporters can't take as they are
  (empty or missing material slots, unconverted shaders, another character's materials, bones outside the
  prefab, face parts off the face rig). On 2026-12-10 the only visible ones, of 475 costumes and 1,125 props,
  were that Eye submesh and Tsuzuri's `3005102203` template face meshes under her body's head (every bone
  null, two with every slot empty). Both exporters leave renderers with no bones or no materials out;
  exported, those floated by her head, the empty ones in three's default material (a black blob in 103
  Episode 8 Part 7).
- the reader starts at the first line, so a motion played during an episode's opening fade-in
  (e.g. line 11 of 10300102) isn't shown
- secondary motion isn't wired up in the reader yet (the helper-bone constraints are: see
  "Twist / bend / slide helper bones"). As documented
  under "Costume prefabs and MonoBehaviours" above, the `3d_costume_<id>` prefab bundle specifies
  exact `MagicaCloth2` parameters: `BoneCloth` (`clothType: 1`) on the `SP_*` bone chains (front/
  back/side hair, necktie, collar), `MeshCloth` (`clothType: 0`, prebuilt in
  `__magicaprebuild_<model>.asset`) on the boneless skirt with 15 `MagicaCapsuleCollider` /
  `MagicaSphereCollider` body colliders (preventing leg-through-skirt clipping on high knee lifts
  like `mot_00_01280`). In Three.js, export the `MagicaCloth2` bone chains and colliders
  to JSON and drive the `SP_*` chains with `@pixiv/three-vrm-springbone` rather than writing a
  custom spring physics solver.
- Sachi's mini icon (`charamini_icon_face_sd_1011_01`): the game has none (`icon_face_sd_*`
  exists only for 1021–1052), so it needs a reader fallback
- props and backgrounds beyond hamproductions' index are exported from the raw data
  (`export_costume.py <ppadvId> --out public/assets/3d/ppadv`, which also generates Unity's
  built-in Quad for picture boards; `scripts/export_backgrounds.py`). The 10 early props from
  hamproductions (`ppadv002/004/014/026/027/028/061/101/141/201`) are still their files: the build
  uses an index entry only while its main GLB, extra GLBs and texture-map files are all in the
  store. To replace one with a raw-data export, delete its extra GLBs and textures from the
  bucket as well (`export_costume.py` refuses to write beside them without `--replace`), or the
  reader loads both. Not exportable as meshes:
  particle-only props (rain, confetti, cherry blossoms) and parts on Unity's other built-in
  meshes (e.g. drink straws on the Cylinder). A background exported without its
  `data_cache/background_sizes.json` entry is drawn at the standard 19.4 x 11.0 m (the build
  warns); re-run `export_backgrounds.py` for it

## Environment gotchas

- In zsh, don't use `path` as a loop variable; it's tied to `$PATH`.
- Chrome can't be launched from Claude Code on this machine (sandbox). For browser checks, the
  user starts Chrome with `--remote-debugging-port`; attach with `agent-browser --cdp <port>`.
  Chrome reports the tab `hidden` when its window is behind VS Code, which stops
  requestAnimationFrame and smooth scrolling (stale screenshots). The VS Code browser stays
  visible but has no Opus decoder (voices/SEs are silent there).
- Android checks: the SDK's emulator (`~/Library/Android/sdk/emulator/emulator -avd LLLL_alfa -gpu host
  -feature -Vulkan`; the default Vulkan path draws WebGL blank while still reporting 60 fps) and adb
  (`~/Library/Android/sdk/platform-tools/adb`, not on PATH). Processes started from Claude Code get no
  internet (the emulator neither, even with `-http-proxy`), so for the story reader cache the part's assets
  (`npm run cache-assets -- <scriptId>`; re-run until only real misses are left, gcloud times out through the
  session proxy), serve them locally (`VITE_ASSET_BASE_URL= npx vite --port 5264 --host 127.0.0.1`), `adb
  reverse tcp:5264 tcp:5264`, and open `http://localhost:5264/?story=<slug>&debug=1` with `adb shell am start
  -a android.intent.action.VIEW -d '<url>' com.android.chrome`; `adb exec-out screencap -p` and `adb shell
  input tap x y` (device pixels) drive it. The story reader's `?debug=1` panel (G, or Performance & diagnostics
  in the settings) shows the device, frame timings and texture memory, like the choreo viewer's.
- The APK's built-in Unity data (`data.unity3d`: story scene, URP assets, PlayerSettings) is in
  `data-inspect/apk/`, pulled from the `hasu-archive-mover` VM (SSH only via
  `--tunnel-through-iap`). Script MonoBehaviours there have no type trees: find them by the raw
  header (GameObject, enabled, Script PPtr, name) and decode fields in `dump.cs` order.
