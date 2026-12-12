# Handoff: the asset server

How hasu-web-reader stores and serves its game assets: where they live, how to get access, how
to download and upload, and how the app loads them. Checked against the live bucket and signer on
2026-12-09.

## The pieces

| Piece | What it is |
| --- | --- |
| `gs://hasu-web-reader-assets` | The asset store: a private GCS bucket in project `future-name-201021` (location `US`, uniform bucket-level access, **public access prevention enforced**). Same layout as `public/assets/`. |
| `hasu-asset-signer` | A Cloud Run service (`us-central1`) at `https://hasu-asset-signer-278890546984.us-central1.run.app`. Code in `services/asset-signer/`. Takes `GET /<path>` and 302-redirects the browser to a signed URL (up to 7 days for versioned requests, 1 hour otherwise) for `gs://hasu-web-reader-assets/<path>`. |
| GitHub Pages site | `https://mting314.github.io/hasu-web-reader/`, built by `.github/workflows/deploy-pages.yml`. Contains only the app and `public/data/` (scenario JSON); every `/assets/…` URL goes to the signer. |
| `gs://hasu-web-reader-docs` | A separate **public** bucket for images/videos used in docs (renders of game models). Not involved in the app. |
| `gs://hasu-web-reader-share` | A separate **public** bucket for the choreo viewer's shared clips ("Link with a video preview"): short clips recorded in the sharer's browser, their thumbnails and meta, deleted after 365 days. Only clips the signer has checked get here; see "Shared clips" below. |
| `gs://hasu-web-reader-share-staging` | **Private** (public access prevention enforced): where those clips are uploaded before the check. Everything is deleted after a day. |
| Firestore `hasu-share` | A small Firestore database (native mode, us-central1) holding only the share daily cap's counter, `shareQuota/<day>-<n>`, which a TTL policy removes. See "Shared clips" below. |
| `hasu-admin` | The private monitoring site (`services/admin/`, `https://hasu-admin-278890546984.us-central1.run.app`, Google sign-in with an email allowlist): the signer's traffic and share-link logs, which lives get opened, bucket sizes, and the shared-clip gallery with takedowns. Its service account reads logs and metrics only; it has no access to this bucket. See `docs/monitoring.md`. |

```
browser (Pages or localhost)
   │ GET https://hasu-asset-signer-…run.app/3d/costume/x/x.glb   (Origin: mting314.github.io)
   ▼
Cloud Run hasu-asset-signer ── checks origin + prefix, signs with IAM signBlob
   │ 302 Location: https://storage.googleapis.com/hasu-web-reader-assets/3d/costume/x/x.glb?X-Goog-Signature=…
   ▼
GCS serves the bytes directly (CORS GET/HEAD from *, gzip Content-Encoding for GLB/JSON)
```

The CORS rule (on the bucket, and on the signer's redirect) is required: the live viewer loads its
audio with `crossOrigin="anonymous"` so practice-clip recording (`src/live/recorder.ts`) can capture
it, and without CORS that audio wouldn't load at all.

Local dev doesn't need the signer at all: with `VITE_ASSET_BASE_URL` unset, Vite serves
`public/assets/` as `/assets/…`.

## How the bucket is organized

The bucket holds two kinds of things side by side:

- **Served assets**: what the app loads, exported by our scripts. The path in the bucket is
  exactly the path under `public/assets/` and the URL path after `/assets/`, so
  `gs://hasu-web-reader-assets/3d/motions/mot_00_00010.glb` = `public/assets/3d/motions/mot_00_00010.glb`
  = `/assets/3d/motions/mot_00_00010.glb` in the app. Nothing is renamed, hashed or versioned.
- **Source material and storage**: `dump/`, `archive/`, `tools/`, `docs/`. The app never loads
  these and the signer refuses them.

Counts and sizes as of 2026-12-09 (`live/` and `archive/alst/`; the rest 2026-12-08; about 577 GB in total, almost all of it `archive/hls/`):

| Prefix | Objects | Size | Served? |
| --- | ---: | ---: | --- |
| `3d/` (costume, ppadv, motions, emotions, animations, metadata) | 3,668 | 2.9 GB | yes |
| `story/` (voice, backgrounds, activity_record) | 37,166 | 1.3 GB | yes |
| `sound/effects/` | 172 | < 0.1 GB | yes |
| `bgm/` | 58 | 0.2 GB | yes |
| `assets/charaicon/` | 11 | < 0.1 GB | yes |
| `live/` | 13,916 | 18.5 GB | yes |
| `pjsk/` | 27 | < 0.1 GB | dev key only |
| `archive/hls/` | 2,417 | 503 GB | no |
| `archive/alst/` | 24,257 | 17.2 GB | no |
| `dump/` | 16 | 36.3 GB | no |
| `tools/` | 183 | 0.7 GB | no |
| `docs/` | 7 | < 0.1 GB | no |

The served prefixes are `ALLOWED_PREFIXES` in `services/asset-signer/env.yaml`; anything else
returns 403 from the signer even if the object exists. A new top-level folder the app should load
has to be added there and redeployed.

### Story reader assets

```
3d/
  costume/<costumeId>/            one folder per costume (475 costumes)
    <costumeId>.glb                 body + face model (scripts/export_costume.py)
    <costumeId>_astc.glb            the same model with the game's ASTC 6x6 textures as KTX2
                                    (export_astc.py), loaded where WebGL has ASTC
    <costumeId>_materials.json      toon material values
    SCSch0NN<Chr>_Eye_highlightmain.png
  ppadv/<propId>/                 571 story props and sets: <propId>.glb, plus extra GLBs and
                                  .webp textures for the older hamproductions-derived props
  motions/mot_00_NNNNN.glb        2,533 body animations (scripts/export_motions.py)
  emotions/emotion_<name>.json    per-character EmotionData (scripts/export_emotions.py)
  metadata/motions.json           motion id -> Japanese description
  animations/<char>_expressions.json   old hand-made expression presets, no longer used
story/
  voice/vo_adv_<scriptId>_<seq4>_m<charId>_01[@<name>].webm   36,250 voice clips (Opus)
  backgrounds/story_bg_image_NNN.webp                         2D backgrounds (000 = none)
  activity_record/series/<seriesId>.webp, parts/<scriptId>.webp
                                  catalog artwork (scripts/build_story_index.py)
sound/effects/se_adv_<name>_NNNN.webm      SEs
bgm/bgm_adv_<mood>_NNNN.webm (+ older .mp3)  BGM; song BGMs are bgm_adv_<id>@<song>.webm
assets/charaicon/charamini_icon_face_sd_<charId>_01.webp      speaker icons
```

Id formats (script ids `TTTEEEPP`, character ids, costume ids `3d_costume_1001<charId><variant>`)
are in `docs/game-data.md` under "Ids".

### Live viewer assets (`live/`)

```
live/
  fes-<yyyymmdd>[-2]/      20 Fes×LIVE concerts (-2 = second show that day)
  wm-<yyyymmdd>/           84 With×MEETS streams (withmeets_batch.py; -2 would be a second stream that day)
    index.json               members, costumes, timing, setlist cues, stage (alst_export.py)
    audio.m4a                the stream's audio, the viewer's clock
    motion/chunk_NNNN.bin    body motion        ┐
    sub/chunk_NNNN.bin       helper bones       ├ chunked so the viewer streams them
    lip/chunk_NNNN.bin       lip sync           ┘
    expressions.json, items.json, moves.json (live_moves.py)
    Fes×LIVE only, when the venue's timeline bundles exist:
      renderers.json + renderers/ (lightmaps), dmx.json + dmx/ (per-timeline lighting),
      camera/<timeline>.json (each song's own camera work, export_live_timeline_camera.py; listed in
      index.json timelineCameras; so far fes-20260330)
    camera.json (the switcher's cameras, alst_export.py): the With×MEETS, and fes-20260330
    With×MEETS only: props.json (room props, screen pictures)
    With×MEETS only: subs.json (machine-made Japanese + English subtitles, withmeets_subs.py; named
      by index.json subs)
  costume/<costumeId>/     467 live costumes shared by every live: every member costume model in the
                           masterdata (the 262 not worn in an exported live added 2026-12-09 for the
                           cast editor; the NPCs' 8 aren't exported), plus the 106th term's uniforms
                           (3d_costume_1001901201 Maika, 1001901301 Aoi; added 2026-12-10, story-only):
    <costumeId>.glb, <costumeId>_avatar.json, <costumeId>_materials.json
    <costumeId>_astc.glb     the same model with the game's own ASTC 6x6 textures as KTX2
                             (export_astc.py), loaded where the GPU has ASTC
  costume-thumb/<costumeId>.webp the cast editor's costume pictures, 300×400, rendered by the viewer
                                 (scripts/costume_thumbs_driver.js + costume_thumbs_receiver.py); a
                                 folder of their own so adding them doesn't re-version costume/<id>/
  face/<costumeId>_face.json     face rig data (export_live_face.py)
  cloth/<costumeId>_cloth.json   MagicaCloth parameters
  stage/3d_stage_NN.glb (+ _report.json)   venue models and With×MEETS rooms (export_live_stage.py)
  ui/<sprite>.png          the game's live-screen UI sprites the viewer reuses (the camera menu's ic_dynamic,
                           ic_arena, ic_sky, ic_focus, ic_view, ic_close, ic_not_allowed, sellect), from the APK's built-in
                           data (data.unity3d resources.assets); 8 files, ~6 KB
    face/icon_face_<id>_01.webp  the members' normal face icons the camera dial's idol list shows
                           (the icon_face_* atlas bundle, each sprite on its full 256 px canvas), plus
                           icon_face_<id>_01_{64,96,128,192}.webp: Lanczos-shrunk copies for the dial's
                           srcset; 11 members, 55 files, ~700 KB
  stage/3d_stage_02_timed.json, _timed.glb, _timed_<texture>.webp
                                            stage 02's fountain clocks (and their particle texture) and
                                            Shinkansen, run on the index.json dateTime
                                            (export_live_timed.py, live_datetime.py)
  prop/<3d_prop_NNN>/<3d_prop_NNN>.glb      With×MEETS room props (export_costume.py)
  tv/<name>.webp                            whiteboard / TV pictures recovered from the videos
  cover/<name>.webp                         the streams' full-screen stills, recovered from the videos
                                            (both: scripts/withmeets_tv_images.py)
  item/<itemId>/<itemId>.glb, item/items.json   hand items (43)
  icons/icon_charasymbol_<charId>.png           minimap icons (9012 Maika and 9013 Aoi: made from the
                                                official site's member icons, for the cast editor)
  thumbnails/<uuid>.webp                        archive thumbnails
  effect_forms.json
```

The viewer URL is `live.html?live=<folder>` (e.g. `live=fes-20251031`). Costumes live once in
`live/costume/` rather than per live, so a new live only needs its own folder plus any costumes
not already there. Where WebGL has `WEBGL_compressed_texture_astc` (iPhones, Android, Apple Silicon
Macs) the viewer loads `<costumeId>_astc.glb` (~22 MB of GPU textures instead of 100-200 MB decoded)
and falls back to `<costumeId>.glb` on a 404; `?astc=0` forces the plain one. The story reader does
the same with `3d/costume/` (astcSupport.ts). `export_live_costume.py` and `export_costume.py` write
the `_astc.glb` next to each costume they export (`--no-astc` skips it), so upload both files; for a
`.glb` exported some other way, run `export_astc.py <costumeId> --src <dir with <id>/<id>.glb>`.
The cast editor (pick any costume or character for a member) lists costumes from the committed
`public/data/live_costumes.json` (`scripts/build_live_costume_catalog.py`, which reads which costumes
have an avatar, a face and a thumbnail here): re-run it after exporting costumes or rendering thumbnails.
Bloom Garden Party (`fes-20260330`) has extra files from older work
(`lighting/`, `beats.json`, `keyposes.json`); keep them (see `docs/live-viewer.md`, "BGP extras").

### Project Sekai models (`pjsk/`)

`pjsk/models.json` (the model list) and `pjsk/3d/model/<NN><name>/` (e.g. `01ichika/`), for the
`pjsk-cast-swap` branch. Protected by the dev key.

### Source material (not served)

```
dump/                    the community dumps of the game's asset server
  llll-assets-{ios,android,raw,feslive,news,with_meets,with_station}.7z (+ .sha256)
  story_main_txt.zip     decoded story scripts
  README.md              the dump's own description of the layout
archive/                 the stream archive, in the game server's layout
  hls/<streamUuid>/<date>T<time>/hls/…   403 streams: byte-range fMP4 HLS video, best video
                                         and audio rendition only
  alst/<yyyymmddHHMMSS>-<uuid>/          71 live-motion recordings: <id>.m3u8, <id>.md and
                                         <id>_segmentNNNNN.ts (the ALST packets alst_export.py decodes)
tools/
  backups/               copies of files taken before overwriting them in place
                         (named <path>-<date>-before-<change>)
  archive-mover-logs/    logs of the archive copy (copy.log, done.txt)
  il2cpp-dump-android-5.0.1/   the older client dump
docs/media/              old copy of docs media; the live copy is gs://hasu-web-reader-docs
```

`dump/` is where the raw game data comes from: download a `.7z`, extract it under
`data-inspect/`, and run the exporters on it. `archive/` is the input for the live exports
(`alst/` → `live/<folder>/` motion via `alst_export.py`, `hls/` audio → `audio.m4a`). Before
overwriting a served file by hand, copy the old one to `tools/backups/` the same way.

## Access

Everything in the bucket is private. You need a Google account with a role on project
`future-name-201021`:

- **Project owners/editors** (currently the user's account `tinmsnake@gmail.com`) can read and
  write every object (legacy bucket/object owner bindings).
- **Project viewers** can read.
- `hasu-asset-signer@future-name-201021.iam.gserviceaccount.com`: `roles/storage.objectViewer`
  on the bucket (read only), `roles/iam.serviceAccountTokenCreator` on itself (to sign), and
  secret accessor on `hasu-dev-access-key`.
- `hasu-archive-mover@…`: `roles/storage.objectAdmin`. Left over from the archive copy; the VM
  that used it is gone, so this binding can be removed.

Setup on a new machine:

```sh
gcloud auth login                       # account with a role on the project
gcloud config set project future-name-201021
gcloud storage ls gs://hasu-web-reader-assets/   # should list 3d/, archive/, …
```

Plain `https://storage.googleapis.com/hasu-web-reader-assets/…` URLs return **403** (since
2026-11-25, when the `allUsers` reader binding was removed). Use `gcloud`, or the signer from an
allowed origin.

## Downloading

**For local dev, per story part** (the usual case):

```sh
npm run cache-assets -- 10300101 10300102     # scripts/cache_episode_assets.py
```

It parses the story scripts, works out every costume, prop, motion, background, icon, voice, SE,
BGM and emotion file they need, and downloads the missing ones into `public/assets/` with
`gcloud storage cp` (thread pool). Env overrides: `HASU_ASSET_BUCKET` (default
`gs://hasu-web-reader-assets`), `HASU_ASSET_BASE_URL` (download over HTTP instead of gcloud;
only useful for a public mirror now).

**Anything else**, mirror the path directly:

```sh
gcloud storage cp -r gs://hasu-web-reader-assets/live/fes-20251031 public/assets/live/
gcloud storage cp gs://hasu-web-reader-assets/dump/llll-assets-ios.7z data-inspect/
```

GLB/JSON objects are stored with `Content-Encoding: gzip`; `gcloud storage cp` decompresses them
on download, and browsers do too.

## Uploading

The bucket is the source of truth for exported assets. Export into `public/assets/`, then:

```sh
scripts/upload_assets_gcs.sh 3d/costume/3d_costume_1001103101   # any path under public/assets/
scripts/upload_assets_gcs.sh live/fes-20251228
scripts/update_store_manifest.sh
# then commit data_cache/asset_store_manifest.txt and src/assetVersions.ts, and deploy
```

`upload_assets_gcs.sh`:
- mirrors `public/assets/<rel>` to `gs://hasu-web-reader-assets/<rel>` (`gcloud storage cp
  --recursive`);
- gzip-encodes `.glb` and `.json` (`--gzip-local=glb,json`; GLBs shrink to about 60%);
- sets `Cache-Control: public, max-age=604800`, 7 days (`HASU_ASSET_CACHE_CONTROL` to override). Safe
  because asset URLs are versioned and versioned signed links stay identical for 6 days (see "Asset
  versions and caching"). Every object under the six public prefixes was set to this on 2026-12-09;
- fixes content types gcloud guesses wrong: `.glb` → `model/gltf-binary`, `.webm` → `audio/webm`;
- finally runs `scripts/update_asset_versions.py`, which regenerates `src/assetVersions.ts` (see
  "Asset versions" below).

Its header comment still says the bucket is public-read; that's out of date.

`update_store_manifest.sh` lists `story/voice`, `assets/charaicon`, `3d/motions`, `3d/ppadv` and
`bgm` into `data_cache/asset_store_manifest.txt`, then also refreshes `src/assetVersions.ts`.
`npm run build-scenarios` checks references against the manifest, not against your local cache, so
**re-run it after every upload** or the build will report assets as missing.

**After any write to the bucket, commit `src/assetVersions.ts` and deploy the site**, or browsers
can keep showing the old files for up to 6 days (a versioned link's window). Upload only what changed:
re-uploading unchanged GLB/JSON still bumps their directory's version (gcloud's gzip header holds a
timestamp), and returning users then re-download that whole directory. Uploads made some other way (a direct
`gcloud storage cp`, `.inspect-tmp/tools/fetch_alst.py`) don't regenerate it; run
`uv run scripts/update_asset_versions.py` yourself.

Docs media goes to the other bucket: `scripts/upload_docs_media.sh [files…]` uploads
`docs/media/` to `gs://hasu-web-reader-docs/docs/media/` and prints the public URLs to link.

## How the app uses it

All asset URLs in the app and in the compiled scenario JSON are written as `/assets/<path>`.
`src/remoteAssets.ts` decides where they actually go:

- `VITE_ASSET_BASE_URL` (build-time env): if set, `/assets/<path>` becomes
  `${VITE_ASSET_BASE_URL}/<path>`. Locally it's in `.env.local` (pointing at the signer); in CI
  the Pages workflow sets it.
- `VITE_REMOTE_ASSET_PREFIXES`: comma list limiting which paths go remote (e.g. `3d/` to load
  models from the bucket but everything else from `public/assets/`). Empty = all.
- `VITE_BASE_PATH`: the site subpath (`/hasu-web-reader/` on Pages); local `/assets/` and
  `data/` URLs get it prepended.

`installRemoteAssets()` runs at startup in both entry points (`src/main.tsx`,
`src/live/main.tsx`) and hooks three places, so call sites don't need to know:
1. `THREE.DefaultLoadingManager.setURLModifier(assetUrl)` for GLTF/texture loads,
2. a `window.fetch` wrapper for string URLs,
3. `rewriteAssetUrls(data)`, called on scenario/catalog JSON after load, which rewrites every
   `/assets/…` string inside it (audio `src`, `<img>`, prefetch lists).

`<img>` / `<audio>` sources built by joining a bucket base and a file name don't pass through any
of these, so that code calls `assetUrl` itself (the live viewer's audio, the minimap icons).

For a production build with all assets remote (`VITE_ASSET_BASE_URL` set,
`VITE_REMOTE_ASSET_PREFIXES` empty), `vite.config.ts` disables `publicDir` and copies only
`public/data/` and the files at the top of `public/` (web app manifest, icon) into `dist/`, so the
multi-GB local cache never ships.

### Asset versions and caching

Paths in the bucket aren't versioned, so the URLs are:
- **Assets:** `assetUrl` appends `?v=<hash>` to every bucket file URL. The hash belongs to the
  file's directory and comes from `src/assetVersions.ts`, a generated module with one entry per
  directory (about 1,400). `scripts/update_asset_versions.py` builds it from the bucket's MD5s. When
  an upload changes a directory, its hash changes, so browsers request URLs they've never cached.
  Only file paths are versioned (the last segment has an extension). Code that derives a sibling URL
  from an asset URL must keep the query (`x.glb?v=…` → `x_materials.json?v=…`). The module only
  covers the signer's public prefixes, so `pjsk/` URLs stay unversioned and its folder names aren't
  shipped in the bundle.
- **Scenario data:** `dataUrl` adds `?b=<build id>` (`__BUILD_ID__`, a Vite `define`) to
  `public/data/` URLs, so a new deploy never reads the previous deploy's JSON from the Pages cache
  (10 minutes).

Re-uploading GLB/JSON that didn't change still changes its directory's hash, because gzip writes a
timestamp into the file. That only costs one extra download.

How long browsers keep a file:
- **Versioned requests** (`?v=`, everything under the public prefixes): the signer signs `v` into the
  GCS URL and dates it at the start of the current 6-day window (epoch-aligned, `STABLE_WINDOW_SEC`),
  valid 7 days (the V4 maximum). Every instance hands out the identical link for the whole window, the
  302 is cached for a day (never past the link's expiry, less an hour), and the object's 7-day
  `Cache-Control` lets the browser reuse the file. So a file is downloaded at most once per window, and a
  new version always means a new link. **A file overwritten without regenerating the versions can stay
  stale for up to 6 days**, until the window rolls over. Google rotating the signBlob key occasionally
  changes a link mid-window (one extra download).
- **Unversioned requests** (`pjsk/`, pages from before versioning): 1-hour links re-signed every 45
  minutes and a 15-minute 302, so at most about an hour.

**Reload latest files** (`ReloadLatestFilesButton`, `refreshAssets()` in `remoteAssets.ts`) reloads
the page and sends each fetch to the network once (`cache: "reload"`), replacing the cached copies.
Three.js `TextureLoader` images and `<audio>` elements don't go through `fetch`, so it doesn't
refresh those.

To test against the bucket locally, keep `.env.local` as is and run `npm run dev`;
`localhost` and `127.0.0.1` are allowed origins. To work offline from `public/assets/`, comment
out `VITE_ASSET_BASE_URL` and restart Vite.

### Protected `pjsk/` assets (dev key)

`pjsk/` paths need a shared secret. The browser stores it once: open the site with
`#devKey=<secret>` (stripped from the URL and saved in `localStorage["hasu-reader.devKey"]`;
`#devKey=clear` removes it), or set `VITE_DEV_ACCESS_KEY` for a local build. `assetUrl` then
requests `${BASE}/_k/<key>/pjsk/…`, and the signer compares the key (constant time) against
`DEV_ACCESS_KEY`, which Cloud Run reads from Secret Manager secret `hasu-dev-access-key`. Read
the value with `gcloud secrets versions access latest --secret=hasu-dev-access-key`; don't
commit it. The `pjsk-cast-swap` branch is built into `/hasu-web-reader/pjsk/` by the same
workflow.

## The signer in detail (`services/asset-signer/server.mjs`)

Per request:
1. `OPTIONS` → 204 with CORS headers if the origin is allowed.
2. Only `GET`/`HEAD`.
3. **Origin check**: the `Origin` (or else `Referer`) host must be in `ALLOWED_HOSTS`
   (`mting314.github.io,localhost,127.0.0.1`). No header → 403. So `curl` without
   `-H "Origin: http://localhost"` gets `Forbidden: origin not allowed`. This only stops casual
   hotlinking: headers are easy to forge.
4. Strips an optional `/_k/<key>/` prefix, then validates the path (no `..`, `//`, `\`, NUL,
   trailing `/`) and the prefix (403 `prefix not allowed`); `pjsk/` needs a valid key.
5. Signs a GCS V4 URL without a key file: it gets a token from the metadata server and calls IAM
   Credentials `signBlob` as its own service account. With a valid `?v=` (`parseVersion`) the URL
   includes `v` as a signed query parameter and is dated at the start of the current 6-day window
   (`stableWindow`, `STABLE_WINDOW_SEC`) with a 7-day expiry, so it's identical across instances for
   the whole window; it's cached until the window ends. Without `v` it's dated now, valid 60 min
   (`SIGN_EXPIRES_SEC`) and cached 45 min (`CACHE_TTL_MS`). The cache (max 20,000 entries) keeps one
   entry per object; a different version replaces it, so made-up `v` values can't grow it.
6. 302 with `Cache-Control: private, max-age=86400` for versioned requests (capped an hour before the
   link expires), `max-age=900` otherwise. It never checks that the object exists: a
   missing file shows up as a 404 from `storage.googleapis.com` after the redirect.

Signing errors return 502 `Signing unavailable` and are logged as `[asset-signer] failed to sign`
(Cloud Run logs). For how long things are cached, see "Asset versions and caching" above.

`/api/share…` and `/s/…` are answered by the share routes (`share.mjs`) before any of this, when
`SHARE_BUCKET` is set.

### Shared clips (`services/asset-signer/share.mjs`)

The choreo viewer's Share popover has **Link with a video preview** (5, 8 or 15 s). Chat apps
(Discord, …) build embeds from the `og:*` tags at the pasted URL without running JS. Pages can't vary
those per `?live=&t=`, and Discord's media proxy can't pass the signer's origin check, so the clip and
the tags come from here instead:

1. The viewer makes the clip from the chosen time, from the view on screen, plus a JPEG thumbnail
   (`src/live/shareClip.ts`):
   - **Where WebCodecs can encode H.264** (Chrome, Edge, Safari 16.4+), it renders the stretch
     offline (`src/live/shareRender.ts`). It poses and draws the stage for each 30 fps clip time
     (`LiveStage.update(t)` depends only on t), copies each frame into a canvas of at most 1280 px,
     and encodes with Mediabunny (lazy-loaded). The result is video only, ~2.4 MB for 8 s, with
     `addAudio: true`.
     - Frames are paced by `requestAnimationFrame`: as many per display frame as fit in 10 ms, and at
       least one. The viewer's React UI holds still meanwhile.
     - The render is invisible: `freezeFrame` lays a copy of the share time's frame over the stage
       canvas while the clip draws underneath. It comes off before the upload.
     - Measured on an M-series Mac: 8 s of clip in ~3.3 s.
     - With the CPU throttled 4×: 5 s in ~11 s, where normal playback manages 1.9 fps. So it never
       loads a device more than playing the live does.
   - **Elsewhere,** it records the stretch in real time with the practice recorder, sound included.
   - **Instant replay ("Link with the last N s you watched", `src/live/replayBuffer.ts`; View →
     "Instant replay for sharing", on by default).** While playing at 1×, the viewer keeps encoding
     the stage into a rolling buffer of the last 16 s: 960 px, 30 fps, a key frame every second.
     Sharing then only muxes existing packets, about 2.4 s from click to link.
     - It follows live time: a pause keeps the buffer, while a seek or another speed starts it over.
     - It runs only with a **hardware** H.264 encoder. On a desktop it cost about 5% of the frame
       rate (94.7 → 90.3 fps, 0.1 ms a frame).
     - On an emulated low-end phone (2 cores, 2 GB, SwiftShader GPU, no hardware encoder), software
       encoding took playback from 5.0 to 3.8 fps and still dropped 45% of frames. There it now
       switches itself off (8.7 vs 8.8 fps).
     - It also switches off if a 3-second window shows more than 4 ms of main-thread work per frame,
       or more than 30% of frames dropped.
2. `POST /api/share` (origin-checked like the assets) with `{live, t, seconds, mime, bytes, width,
   height, title, view}`. It checks `live` (`fes-`/`wm-` id whose `live/<id>/index.json` exists), the
   type (`video/mp4` / `video/webm`), ≤ 10 MB, ≤ 15 s, then the **abuse limits** (below) in order:
   per caller, bot check, daily cap. It writes `u/<id>.json` (status `pending`) in the staging
   bucket and returns two V4 signed **PUT** URLs (10 minutes) for staging `u/<id>.<mp4|webm>` and
   `u/<id>.jpg`. They sign `content-type` and `x-goog-content-length-range`, so the browser can't
   upload another type or more bytes.
3. The browser PUTs both files straight to staging, then `POST /api/share/<id>/done`: both must
   exist, be within size, and start like an MP4 (`ftyp`) / WebM (EBML) and a JPEG. Then they're
   copied server-side (the rewrite API) into the public bucket as `s/<id>.<ext>` / `s/<id>.jpg`, with
   `s/<id>.json` (status `ready`), and the staged files are deleted. For an `addAudio` clip, the signer
   first muxes the live's audio for `[t, t + seconds)` in with ffmpeg: `-ss t -t seconds -i <signed
   GET of live/<id>/audio.m4a>`, read by range rather than downloaded, stream copy both ways,
   `+faststart`, under a second. It then uploads the result instead of copying the upload. The upload
   is someone else's file, so ffmpeg reads it only as MP4 (`-f mp4`) from local disk
   (`-protocol_whitelist file`): a playlist or concat list dressed up as `.mp4` fails instead of making
   ffmpeg fetch URLs such as the metadata server's. Only the audio input may use `https`. The image
   installs `ffmpeg` and `ca-certificates`, and the service has 512 MiB. A refused upload is deleted at
   once. One that's never finished goes with the staging bucket's 1-day lifecycle, and it was never
   downloadable.
4. `GET /live.html?live=<id>&t=<s>&clip=<id>` (no origin check) is the link people paste: the
   viewer's own path and query plus `clip` (the query keeps the clip's lineup: `cast` and `hide`, validated
   by `CAST_RE` / `HIDE_RE` and stored with the share), on the signer's host (Pages is static, so it can't serve
   per-clip tags itself). It gives the crawler `og:video`, `og:image`, `twitter:player` etc. and an
   oEmbed link (`GET /oembed?clip=<id>`), whose `author_name` / `author_url` Discord shows as a
   clickable "▶ Open in the 3D viewer at m:ss" line above the title (embeds can't have real
   buttons). People get a meta refresh / `location.replace` to the same `live.html?…&clip=` under
   `SITE_URL`. `/live.html` without `clip` just 302s to the site with its query. The first links,
   `/s/<id>`, still give the same page. Unknown or pending ids get a plain card that opens the viewer.

**Abuse limits.** A bot calling the API directly can fake the Origin header, so the real bounds are,
in the order a create checks them:
1. **10 creates an hour per caller,** in memory per instance. The caller is the **right-most**
   `X-Forwarded-For` entry (`clientKey`): Cloud Run's front end appends the address it saw after
   whatever the client sent. The first version read the first entry, and on 2026-12-09, 11 creates with
   different made-up first entries all passed. IPv6 is grouped by /64 (`ipKey`), since one connection
   usually gets a whole /64.
2. **A bot check.** The viewer sends an invisible reCAPTCHA Enterprise token (action `share`; the
   script loads only when someone makes a preview, and its badge is hidden behind the notice in the
   Share popover). The signer asks reCAPTCHA for an assessment and needs: a valid token, for `share`,
   from an `ALLOWED_HOSTS` page, scoring at least `RECAPTCHA_MIN_SCORE` (0.5). Failures get 403 and
   are logged as a refused `share-create` with the reason and score (see "Logs" below). It runs after the per-caller limit, so a bot can't
   spend our assessments (free up to 10k a month), and fails closed if reCAPTCHA is unreachable.
   Site key `6Ldpr0MuAAAAAPn0AEWdDUIkFOSeME8HicQWR7T-` (score type; domains `mting314.github.io`,
   `localhost`, `127.0.0.1`).
3. **A daily cap,** `SHARES_PER_DAY` (default 300), shared by every instance. It's a counter in the
   Firestore database `hasu-share` (native mode, us-central1), split over 8 documents per day,
   `shareQuota/<yyyy-mm-dd>-<n>`. A create reads all eight (one batchGet), stops at the cap, else
   increments a random one with an atomic transform. A TTL policy on `expireAt` removes old days. The
   first version used one GCS object, and GCS's ~1 write a second per object threw 429s in bursts.
   Concurrent creates can pass the check together, so the cap can be overshot by about as many
   requests as arrive at once. Once it's hit, creates return 429 until the next UTC day, and it fails
   closed if Firestore can't be reached. With the signed size limit, a day's uploads are at most about
   300 × 11 MB ≈ 3.3 GB, and only checked clips are kept.
4. **`--max-instances=5`.**

Nothing stops someone repeatedly downloading a public clip (GCS egress); Discord caches the clips it
embeds.

**Cost alert.** The billing budget "future-name-201021: above last month (hasu share links)"
(`gcloud billing budgets list --billing-account=0186E9-54F383-377581 --billing-project=future-name-201021`)
covers the whole project, ll-bot and ll-predictions included. Its amount is *last month's spend*
(`--last-period-amount`), so no number needed picking, and it emails the billing account's admins
and users at 120%, 150% and 200% of it, and when the month is forecast to pass 100%. It was created
once (needs the Cloud Billing Budget API and billing access, so it isn't in `deploy.sh`) with
`gcloud billing budgets create --billing-account=0186E9-54F383-377581 --billing-project=future-name-201021
--filter-projects=projects/future-name-201021 --last-period-amount --threshold-rule=percent=1.2
--threshold-rule=percent=1.5 --threshold-rule=percent=2.0 --threshold-rule=percent=1.0,basis=forecasted-spend
--display-name="…"`. The emergency
brake is `SHARES_PER_DAY=0`: `gcloud run services update hasu-asset-signer --region=us-central1
--update-env-vars=SHARES_PER_DAY=0`, and every create then gets 429.

**Takedowns.** `services/asset-signer/delete-share.sh [--reason TEXT] <id or link>...` deletes a
share's clip and thumbnail and replaces its meta with a tombstone (`status: "removed"`, with
`removedAt`, the reason and where it pointed). The link then shows a plain "This clip was removed" card
with no video, and `done` answers 410. `--list [N]` shows the most recent shares with their live, time
and title. To make takedowns stick quickly, caches are short:
- instances re-read a share's meta after 10 minutes;
- the share page and oEmbed are `max-age=600`, and the ready meta `max-age=300`;
- clips and thumbnails are `max-age=3600` (GCS's default for public objects; muxed uploads set it
  too).

So within about an hour no cache we control serves a removed clip. A copy Discord already made of an
embed it showed is out of our hands.

**Logs.** The clip is rendered and encoded in the sharer's browser; the signer only signs uploads,
checks them and (for offline renders) muxes the audio in with ffmpeg. Every step that can fail writes
one JSON line to Cloud Logging (`severity`, `message`, the rest in `jsonPayload`, tied to the request's
trace):

| `jsonPayload.event` | Logged when |
| --- | --- |
| `share-create` | every create: `outcome` `ok` (INFO: id, live, t, seconds, mime, declared bytes, reCAPTCHA `score`, ms) or `refused` (WARNING: `status` and `reason`: validation, `per-caller hourly limit`, `bot check: …`, `unknown live`, `daily cap`) |
| `share-done` | every done: `ok` (INFO: published `bytes`, `uploadedBytes`, `muxMs`, ms) or `refused` (WARNING: `upload missing` with which file, `upload too large`, `not a video` with the file's first 16 bytes in hex, `this clip was removed`, `unknown share`) |
| `share-mux` | ffmpeg failed (ERROR, with its stderr). The caller gets 502; the staged upload `u/<id>.*` stays until staging's one-day lifecycle, so it can be looked at or muxed by hand. |
| `share-create` / `share-done` / `share-report` with `outcome: failed` | anything else threw (GCS, Firestore, reCAPTCHA, signing): ERROR with the message and stack, 502 to the caller |
| `share-client-failure` | a preview that failed **in the browser** (rendering, encoding, the bot-check script, the PUT to staging, the network): WARNING with `which` (preview or replay), the `stage` it was at, the `error`, live, t, seconds and the user agent |

The browser reports its failures to `POST /api/share/report` (`reportShareFailure` in
`src/live/shareClip.ts`, fire and forget): origin-checked like the other API routes, at most 20 an
hour per caller per instance, a body of at most 4 KB of which only those short fields are kept
(`validateFailureReport`). Failures the signer itself refused aren't reported again.

```sh
# failures and refusals in the last day
gcloud logging read 'resource.labels.service_name="hasu-asset-signer" AND jsonPayload.event:"share" AND severity>=WARNING' \
  --project=future-name-201021 --freshness=1d --format='table(timestamp, severity, jsonPayload.event, jsonPayload.status, jsonPayload.message)'
# browser-side failures only
gcloud logging read 'resource.labels.service_name="hasu-asset-signer" AND jsonPayload.event="share-client-failure"' \
  --project=future-name-201021 --freshness=7d --format=json
```

`s/<id>.json` also keeps `view` (camera preset, position/target/fov, follow, fan cam, mirror,
split), so old previews could be re-rendered someday. Re-exporting models doesn't touch existing
clips: they're snapshots, and the link opens the viewer with the current models. Env:
`SHARE_BUCKET`, `SHARE_STAGING_BUCKET` (default `<SHARE_BUCKET>-staging`), `SITE_URL`,
`SHARES_PER_DAY`, `PROJECT_ID`, `FIRESTORE_DATABASE` (`hasu-share`), `RECAPTCHA_SITE_KEY` (none = no
bot check, for local runs) and `RECAPTCHA_MIN_SCORE`. The Pages build needs `VITE_RECAPTCHA_SITE_KEY`
(in the workflow). The service account is `objectAdmin` on these two buckets only (still
`objectViewer` on the asset bucket), `datastore.user` limited by an IAM condition to the `hasu-share`
database, and `recaptchaenterprise.agent`. `deploy.sh` also creates the Firestore database and its
TTL policy if missing, and enables the APIs. The site key itself is made once by hand (the command is
in `deploy.sh`). `deploy.sh` creates both buckets if missing and (re)applies:
- CORS: PUT/GET from any origin, since uploads need a signature anyway.
- The lifecycles: 365 days for the public bucket, 1 day for staging.
- `allUsers:objectViewer`, on the public bucket only.
- The SA bindings. A local run of the routes needs `GCP_ACCESS_TOKEN`
(`gcloud auth print-access-token`), which is used for the GCS calls and `signBlob`.

```sh
curl -s "https://hasu-asset-signer-278890546984.us-central1.run.app/live.html?live=<live>&t=<s>&clip=<id>" | grep og:video
```

**Deploy / change config**: edit `env.yaml` or `server.mjs`, then
`services/asset-signer/deploy.sh`. Traffic follows the latest revision; if it was ever pinned (`gcloud run
services update-traffic --to-revisions=…`, e.g. after testing a `--no-traffic --tag` revision), a deploy
leaves it on the old one until `gcloud run services update-traffic hasu-asset-signer --region=us-central1
--to-latest`. It creates the service account if missing, (re)applies the
three IAM bindings, sets up the share buckets (above), and runs `gcloud run deploy --source` (1 CPU, 512 MiB, concurrency 250,
max 5 instances, unauthenticated invocations allowed). Overrides: `GCP_PROJECT`, `GCP_REGION`,
`CLOUD_RUN_SERVICE`, `HASU_ASSET_BUCKET`, `HASU_SHARE_BUCKET`, `HASU_SHARE_STAGING_BUCKET`, `DEV_KEY_SECRET`. To serve a new site origin, add its
host to `ALLOWED_HOSTS`; for a new top-level folder, add it to `ALLOWED_PREFIXES`.

**Tests**: `node services/asset-signer/server.test.mjs` (CI runs it before every Pages build).

Quick check that it's up:

```sh
curl -sI -H "Origin: http://localhost:5173" \
  https://hasu-asset-signer-278890546984.us-central1.run.app/3d/metadata/motions.json
# expect: HTTP/2 302, location: https://storage.googleapis.com/hasu-web-reader-assets/…
```

Don't use `/healthz` for this: the handler has the route, but on Cloud Run the request is answered
by Google's front end with its own 404 page and never reaches the container.

## Deploying the site

Push to `main` (or `pjsk-cast-swap`), or run the workflow by hand. The workflow runs `npm ci`,
the signer tests, and `npm run build` with `VITE_BASE_PATH=/hasu-web-reader/` and
`VITE_ASSET_BASE_URL=<signer>`, then publishes `dist/` to Pages. Assets are fetched from the
bucket at runtime, so a new asset works without a deploy. A deploy that includes the regenerated
`src/assetVersions.ts` is what makes browsers pick up a re-uploaded file straight away. New or
rebuilt scenario JSON in `public/data/` always needs a deploy.

## Gotchas

- The bucket and the signer are in the user's personal Love Live project (shared with
  ll-bot/ll-predictions); a dedicated project couldn't be created because the account hit
  Google's project quota. Billing for egress lands there.
- Never fetch from or point at hamproductions' `llll-card` bucket. Missing assets get exported
  from the raw game data (`dump/` in this bucket, extracted under `data-inspect/`) and uploaded.
- Run exporters from an up-to-date `origin/main` before uploading; stale checkouts have
  overwritten good exports in the bucket before (see `docs/live-viewer.md`, "Which lives we have").
- `public/assets/` is git-ignored. Never commit assets, and don't put game renders in the public
  docs bucket beyond what the docs link.

## Keeping this doc current

A project hook (`.claude/hooks/asset-doc-reminder.sh`, registered in `.claude/settings.json`)
reminds Claude Code agents to check this doc after they upload to or delete from the bucket, run
`upload_assets_gcs.sh` / `update_store_manifest.sh` / the signer's `deploy.sh`, or edit
`services/asset-signer/`, `src/remoteAssets.ts`, the upload/cache/version scripts or the Pages
workflow.
Update this doc when a top-level folder or a folder layout changes, when the signer's env, prefixes,
hosts or IAM change, or when the counts drift noticeably. Downloads and small uploads into existing
folders don't need an edit.

Refresh the counts and sizes in the organization table with:

```sh
B=gs://hasu-web-reader-assets
for p in 3d story sound bgm assets live pjsk archive/hls archive/alst dump tools docs; do (
  n=$(gcloud storage ls -r "$B/$p/**" | grep -vc '/$')
  s=$(gcloud storage du -s "$B/$p" | awk '{printf "%.1f GB", $1/1e9}')
  echo "$p  $n objects  $s" ) & done; wait
```

and update the "Checked against …" date at the top.
