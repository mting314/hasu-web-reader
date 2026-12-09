# Choreo viewer performance follow-ups

The choreo viewer (`live.html`) is a practice tool: people scrub, pause, loop A–B sections,
orbit and follow members constantly. With the 3D stage, the game's venue lighting, moving lights,
bloom and the members' toon shading all on, it is now game-accurate but heavy. This file collects
ways to make it lighter, in two groups:

1. **Quality options**: user-facing switches that drop detail (and fidelity) for speed.
2. **Optimizations outside the game's code**: our own techniques that keep the image (nearly)
   the same. The game's renderer is the reference for *what* we draw, not for *how* we draw it.

## What we measured (2026-12-07)

MacBook (Apple silicon), VS Code browser, 1209 × 814 canvas, t = 47:32 (11–12 members on stage),
3D stage on. The machine was under heavy load (load average 10–34), so absolute numbers are
pessimistic; compare them with each other.

| | |
| --- | --- |
| Paused, camera still | 120 fps (the display's cap) |
| Paused, camera orbiting | 87 fps, p95 frame 17 ms |
| `LiveStage.update(t)` on the CPU (motion solve, faces, sub-bones, lighting tracks, DMX) | ~10 ms |
| `renderer.render` of the scene | ~7 ms, 492 draw calls, 725k triangles |
| Pools' depth pass (redrawn only when the camera moves) | ~7 ms, 172 draw calls, 113k triangles |
| Same depth pass at half resolution (the game's size) | ~7.6 ms vs 7.8 ms: **no gain** |
| Seek 0.5 s / far seek (synchronous part) | ~6 ms / ~3 ms, then motion chunks load from the network |

Takeaways:

- **We're CPU- and draw-call-bound, not pixel-bound.** Halving the depth pass's resolution changed
  nothing; its cost is 172 draw calls of venue meshes. The same goes for the main pass (492 calls).
- **The per-frame update costs more than rendering**, and it runs every frame even when paused:
  `LiveViewer`'s `tick` calls `stage.update(t)` on every `requestAnimationFrame`.
- Moving the camera is what costs the most now (the depth pass is redrawn per moved frame).

### Re-measured (2026-12-09), after #38, #64, #67

MacBook (Apple silicon), VS Code browser, unloaded machine. BGP 47:32, 11 members, Game quality,
3D stage on, 120 frames of playback stepped at 60 fps, each part of `update(t)` timed:

| per frame | |
| --- | --- |
| render (incl. the passes) | 4.9 ms: members ~2.7, venue ~1.1, base passes and bloom ~1 |
| `applyPose` (writing the solved pose into the bones) | 0.84 ms |
| lighting tracks | 0.40 ms |
| DMX engine + renderer | 0.34 ms |
| humanoid solve (all members) | 0.23 ms |
| faces, items, sampling, the rest | ~0.16 ms |

The ~10 ms update above was a loaded machine: the solve is cheap. What cost most was work done
more than once: every `renderer.render()` recomputed all ~7,400 world matrices (~0.8 ms each, three
times in the pools' depth pass), and `applyPose` forced each member's whole model through it again.
Fixed by #71 and #72 (K and L below).

## 1. Quality options (drop detail for speed)

Proposed UI: a **Quality** select in the View section (`Game` / `Balanced` / `Light` / `Minimal`,
plus `Auto`), with the individual switches below it under "Advanced". Persist with the other
settings. Rough expected savings are guesses until measured.

| Option | What goes | What you lose | Saves |
| --- | --- | --- | --- |
| **Moving lights: full / beams only / off** | the 146 cones, 134 pools and their depth pass; or just the pools | the light show; "beams only" keeps the look without the depth pass | depth pass on camera moves, ~280 additive draws, DMX update |
| **Bloom off** | the HDR target and bloom passes (`__liveStage.bloom` exists, not in the UI) | glow around lights | a full-screen half-float MSAA target + 6 passes per view |
| **Venue lighting: animated / static** | per-segment `renderers.json` tracks (keep the venue at one look) | the hall dimming/colour washes per song | per-frame track mixing and uniform uploads on ~300 materials |
| **Venue: full / stage only / off** | the hall shell, seats, organ, flowers (stage only) or everything (exists: 3D stage toggle) | context | most of the 882 venue meshes |
| **Member shading: game / simple / plain** | the game's UberToon (outline pass, stencil, many uniforms) → MeshToon without outlines (simple) or flat colours (plain, exists) | the game look | roughly half the member draw calls (outlines) and cheaper shaders |
| **Others: full / plain / ghost / hidden** while following someone | detail on everyone but the followed member | detail on the people you aren't studying | ~10 × member cost in group songs |
| **Faces: all / near only / off** | expressions, blinks, lip-sync and eye highlights for members far from the camera | facial detail at a distance you can't see anyway | per-member morph and face-rig updates |
| **Secondary motion off** | sub-bone (skirt/hair/accessory) poses from the stream | swing of skirts and hair | sub-bone decode and writes per member |
| **Resolution: 100 / 75 / 50 %**, **MSAA on/off** | pixel ratio below the screen's | sharpness | fill rate (matters on laptops with 4K panels) |
| **Frame cap: max / 60 / 30** | frames above the cap | smoothness | everything, proportionally; good on battery |
| **Auto** | steps down the list above when p95 frame time stays over budget for a few seconds, steps back up when there's headroom | — | keeps scrubbing responsive on weak machines |

Suggested presets:

- **Game**: everything on (today's default with the stage).
- **Balanced**: moving lights "beams only", bloom on, faces "near only".
- **Light**: moving lights off, bloom off, venue lighting static, member shading simple,
  resolution 75 %.
- **Minimal (practice)**: venue "stage only" or off, plain members, others ghosted, faces off,
  60 fps cap. This is the "I just want to see the formation and the moves" mode.

## 2. Optimizations outside the game's code (keep the image)

### A. Don't redo work while paused (render on demand)

**Done (#38).** `LiveStage.needsUpdate(t)` gates the update: the time, OrbitControls' `change`, a fingerprint of the settings the viewer assigns, `invalidate()` from loads, and the chunk stores' load counters. Measured at 47:32 (Game, 3D stage): paused and idle went from an update every frame to 0; an orbit redraws during the drag and its damping glide (~3 s), a seek or a setting change once, a far seek twice (the DMX catch-up). Follow-up: the settings fingerprint is a hand-kept list; accessors that call `invalidate()` would catch new fields automatically.

When paused and nothing changed (time, camera, settings, a model finishing loading), skip
`stage.update` and the render entirely. Track a `dirty` flag set by seeks, OrbitControls `change`,
settings, resize and asset loads; while playing, render every frame as now. Practice is mostly
paused-and-looking, so this removes most of the cost in that state (and the laptop fan).
The DMX engine and lighting tracks are already deterministic in t, so re-evaluating at the same t
is pure waste. **Big win, low risk.**

### B. Light mode while scrubbing ("scrub LOD")

While the user drags the timeline or holds the arrow keys, temporarily drop to a cheap look
(no bloom, no pools/depth pass, simple member shading, 50 % resolution), then restore the full look
~200 ms after the last seek and render one full-quality frame. Same idea as video editors' proxy
playback. Scrubbing feels instant; what you stop on looks like the game.

### C. Batch the static venue

The venue has 882 meshes and drives most of the 492 draw calls, but nothing in it moves.

- **Depth pass:** merge all receivers into one geometry per cull side (plus one for the
  alpha-tested ones) at load (`BufferGeometryUtils.mergeGeometries`). 172 calls → ~4, no visual
  change. The pass's 7 ms on camera moves should mostly go away.
- **Main pass:** merge meshes that share a material *and* the same lighting-track bindings (the
  tracks address renderers by scene path, so group by "set of tracks that touch this renderer").
  Or keep one merged mesh per material with a per-vertex renderer id and a small data texture of
  per-renderer track values, written once per frame. Same image, far fewer calls.

**Done for the untracked renderers (#64).** Not everything is static: 178 of 竜胆祭's 438 fixture
housings pan and tilt. So renderers that draw alike (same source material, render order, layers,
vertex layout, winding) become one `THREE.BatchedMesh` each (`src/live/venueBatch.ts`), which copies
its originals' world matrices before every draw. Batches keep the receiver layers, so the depth pass
batches too. Track-driven materials, DMX meshes, transparent and glass materials stay separate.
竜胆祭: 455 renderers in 4 batches, draws 499 → 291 with the depth pass (28–41% fewer across the
camera presets); 撫子祭: 540 → 325. Frames match to < 0.02% of pixels. Frame time on Apple silicon
barely moves (it isn't draw-call-bound there). Left: the ~80 track-driven hall renderers (the data
texture above).

### D. Instance the moving lights

The 146 beam cones share one shader, and so do the 134 pools. Draw each kind as one
`InstancedMesh` with per-instance attributes (colour/dim, zoom, source diameter, scroll, gobo index
into a texture array, transform), updated from the DMX state each frame. ~280 draws → 2–4. Skip
instances with dim 0 on the CPU (most fixtures are dark most of the time) and cull off-screen ones.

**Measured, set aside (2026-12-09).** In 竜胆祭 at 69:45 (92 beams, 73 pools) all their draws cost
~0.6 ms (front view: lights off 2.05 ms, beams only 2.30, full 2.64), so instancing would save ~0.4 ms.
The pools' depth pass was the real cost (+3.1 ms per camera move for 37 draws), and that was the
repeated matrix updates: fixed by #71 (K).

**Stale housings in the pools' depth: measured, left as is (2026-12-09).** The depth is redrawn only
when a view's camera moves, so the 89 moving heads (of 156 fixtures in 竜胆祭) whose housings are
receivers keep the pose they had then (a #64 follow-up). Redrawing it whenever one of them pans or
tilts (tried on a branch, not merged) redraws it every frame during a song, +0.26–0.40 ms per frame,
and changed nothing on screen: a second of playback with a still camera, stale depth vs a fresh
redraw, was 0 px different in all 17 samples (BLAST!! front/back/top, then 14 moments across eight
songs in four views). The housings hang at each light's source, where no floor pool lands.

### E. Bake the members' bone rotations offline

Every frame the viewer decodes muscle values and runs `HumanoidSolver` for each member (Unity's
humanoid maths, on the CPU). That is deterministic, so `scripts/alst_export.py` could solve it once
per live and ship per-bone local rotations per frame (quantized, e.g. smallest-three 3 × 10 bits,
per chunk) next to or instead of the muscles. The viewer then just copies quaternions into bones.
That removes most of the ~10 ms update, makes scrubbing to any frame O(1), and moves work to the
exporter, where it is free. Keep the muscle path for live streams/debug.

Cheaper interim version: cache solved poses per member per frame in a ring buffer, so an A–B loop
only solves each frame once.

**Measured, not worth it (2026-12-09).** The solve is 0.23 ms per frame for 11 members (~3% of the
frame; see the re-measurement above). Baking it would need an exporter step, a new chunk format and a
re-export of every live for ~0.2 ms, and scrubbing is bound by chunk downloads, not the solve.

### F. Skip what's off screen or too small

- Member meshes have `frustumCulled = false` (skinned bounds don't follow the animation). Give
  each member a bounding sphere around the hips (updated per frame from the solved pose) and skip
  members outside the frustum: in fan cam or close-ups most of the group is off screen.
- Skip face updates (morphs, blinks, lip-sync) and outlines for members whose head covers only a
  few pixels; skip sub-bones the same way.

**Done in Light and Minimal (#67).** A quality detail (`cull`, Advanced "Skip unseen members"): each
member's bounding sphere is her solved joints plus 0.4 m and the props she holds, and `prepareView`
hides her in views whose frustum misses it (per view, so split and mirror keep their own); members
under 60 px tall in a view lose their outline pass there. A rig is culled only once it has been
drawn, so a costume that loaded out of view doesn't upload all at once on the frame she comes into
view. BGP 47:36, fan cam on the end member: 240 → 96 draws, render 4.2 → 2.1 ms; culling never
changed a pixel over ~480 test frames, the outline cutoff is the one visible change. Faces of far
members are already skipped by the `faces` "near" option.

### G. Skip bloom when nothing is bright

With threshold 1, bloom only changes pixels brighter than 1. The DMX state and the lighting tracks
tell us on the CPU whether anything can exceed 1 this frame (no lit fixture, no lightbake
intensity over 1, no member highlight over 1). If not, render straight to the canvas like
today's `bloom = false` path. Same image, no HDR target that frame.

**Measured, skipped (2026-12-09).** 竜胆祭, 13 moments across the live, front view, Game: bloom's
thresholded downsample was empty at 7 (nothing over 1, so bloom added nothing) and nearly empty at 5
more; only the lit BLAST!! frame was really bright (1.6% of it). Bloom's own cost measured −0.12 to
+0.56 ms, mostly 0.1–0.25 ms (noise level), so G saves ~0.15 ms on about half the frames. Not worth it:
detecting "nothing bright" on the CPU has to cover every source (DMX, lighting tracks, member
highlights) or glow silently disappears, and a GPU readback lags a frame; and the no-bloom path isn't
pixel-identical to the bloom path even where bloom adds nothing (34k–988k px differ, often a fixed
~238k, probably the half-float 2× MSAA target vs drawing straight to the canvas; not looked into), so
skipped frames would look slightly different. Phones and weak devices default to Light (bloom off).

### H. Move CPU work off the main thread

The DMX engine (`dmx.ts`), motion chunk decoding and, if E isn't done, the humanoid solve are pure
functions of t. Run them in a Web Worker and post compact typed arrays (bone quaternions, fixture
states) back each frame, double-buffered, so input and rendering never wait on them. Seeks become
"ask the worker for t" without frame hitches.

### I. Smaller, faster assets

- **meshopt / Draco geometry and KTX2 (Basis) textures** for the venue (~24 MB gzip today) and
  costumes (~10–11.6 MB each): smaller downloads, much faster GPU upload (no PNG/WebP decode on the
  main thread) and less GPU memory, so fewer hitches when members first appear. three.js loads both
  (`MeshoptDecoder`, `KTX2Loader`); gltf-transform can convert in the export scripts.
- **Prefetch around the playhead and the loop region**, and keep motion chunks and GLBs in the
  Cache API / IndexedDB so revisits and loop jumps never hit the network (signed URLs change, so key
  the cache by asset path, not URL).

### J. Smaller things

- Upload uniforms only when values change (lighting tracks and DMX write ~300 materials per frame;
  most values are constant between cues). **Measured (2026-12-09):** the venue's renderer tracks are
  only ~0.07 ms (reset + apply, 竜胆祭 and BGP), and three already skips GL uploads of unchanged values.
  The cost was the members' avatar tracks (CharacterLighting): `AvatarTrackWriter` looked each
  property up by name per track, member slot and material every frame and cloned every saved
  original. **Done (#76):** a track's uniforms on a rig are bound once (`bindAvatarTrack`) and the
  originals reuse one copy per uniform: BGP 47:32, 11 members, `lighting.update` 0.42 → 0.34 ms per
  frame (median of three alternating runs), pixel-identical. A small win; most of the rest is the
  per-frame clip mixing and the save/restore of every written uniform.
- Share programs: give equal material configurations the same `customProgramCacheKey` so three
  doesn't compile duplicates (55 programs live at 47:32).
- Split view renders the scene twice. In Light/Minimal, render the back view at half resolution.
- Longer term: WebGPU renderer with render bundles for the static venue.

### K. Work out the world matrices once per frame

**Done (#71).** Every `renderer.render()` recomputed all ~7,400 world matrices (~0.8 ms; drawing an
empty layer is 0.04 ms), and a frame has several renders: the pools' depth pass (one per cull side)
and split view's back view. `LiveStage.render()` now updates them once after posing and turns the
renderer's own update off for its passes; the mirrored view updates around its scale flip through
`updateWorld()` (the flag also stops the scene's own matrix, which holds the mirror). 竜胆祭 69:45,
Game: a camera-moving frame 6.07 → 2.94 ms, split view 13.67 → 5.13 ms, mirror 7.06 → 4.08 ms,
pixel-identical frames.

### L. Pose without forcing each member's whole model

**Done (#72, #73).** `applyPose` forced a world-matrix update of the member's whole model (~250
nodes) and each face bone's subtree to copy the body's spine/neck/head onto the face rig; the chain
walks `getWorldQuaternion` does are enough, and K covers the rest. BGP 47:36: 0.83 → 0.24 ms per frame
for 11 members, pixel-identical. #73 then replaced the viewer's own face follow with the story
reader's port of the game's `FaceBonesCopier` (`src/engine/faceBonesCopier.ts`): faces unchanged, and
the eyes now follow the stream's eye muscles like the game (they stayed straight ahead before).

## 3. Minimal as the data saver on mobile data (decided 2026-12-08, not built yet)

Data, not GPU, is the cost on cellular. Stored sizes for fes-20260330: costumes 153 MB (22 ×
~7 MB), venue 25 MB, motion ~2.2 MB/min, sub-bones ~3 MB/min, audio ~1.2 MB/min. Today
`LiveStage.preload()` downloads **every** costume in the background after the ones on stage, so a
single 4-minute, 3-member song costs ~200 MB; with data saving it's ~35–40 MB.

Decisions:

- **Data saver is part of the Minimal preset**, not a separate setting. Minimal gains a
  `dataSaver` detail (also an Advanced checkbox, so "Custom" still works):
  - load costumes only for members on stage or entering within ~15 s (the existing lookahead in
    `update()`); skip the background preload of the rest;
  - no sub-bone downloads (Minimal already turns secondary motion off; make sure nothing prefetches
    them), smaller motion/lip prefetch window;
  - never auto-load the venue; if the user turns the 3D stage on themselves, respect it.
  Accepted trade-off: there's no "game visuals but save data" combination short of Custom.
- **Auto-default to Minimal on metered connections** (only while the user hasn't picked a
  quality themselves; store a `qualityChosen` flag):
  - Android Chrome/Edge: `navigator.connection.type === "cellular"`, `saveData`, or
    `effectiveType` 2g/3g. Listen for `connection` `change` (Wi-Fi ⇄ mobile data) and switch
    while the user hasn't chosen.
  - **iPhones / browsers without `connection.type`** (Safari, Firefox, desktop Chrome): on a
    phone (`(pointer: coarse)` + `userAgentData.mobile` / UA), show a one-time prompt: "On mobile
    data? Use Data saver (Minimal)" with Yes / No; remember the answer.
  - Whenever the viewer switches by itself, show a dismissible notice ("Data saver on (mobile
    data) · Turn off") so nothing changes silently.
- **Separately, for everyone:** a path-keyed Cache API layer for motion, sub-bones, lip-sync and
  GLBs (signed URLs change on every request, so the HTTP cache never hits and loops re-download).

Effort: detection + defaults + prompt + notice ~half a day; lazy costumes / no sub-bones / no venue
autoload small; Cache API layer medium. Depends on the Quality presets (PR #30).

## Suggested order

| # | Item | Impact | Effort | Fidelity risk |
| --- | --- | --- | --- | --- |
| 1 | ~~A. Render on demand while paused~~ **done (#38)** | high (most practice time is paused) | low | none |
| 2 | B. Scrub LOD | high for scrubbing | low–medium | none at rest |
| 3 | ~~Quality presets + Auto (section 1)~~ **done (#30, Auto #43)** | high on weak machines | medium | opt-in |
| 4 | C. Batch the venue: ~~untracked renderers, depth pass~~ **done (#64)**; track-driven ones not yet | medium (camera moves) | low | none |
| 5 | ~~K. World matrices once per frame~~ **done (#71)** | high (camera moves, split view) | low | none |
| 6 | ~~L. Posing without whole-model matrix updates~~ **done (#72, #73)** | medium (every frame, scales with members) | low | none |
| 7 | ~~F. Skip unseen members, tiny members' outlines~~ **done in Light/Minimal (#67)** | high in close-ups | low–medium | outlines only |
| 8 | ~~Redraw the pools' depth when the moving lights move~~ measured: invisible (0 px in 17 samples) for +0.3 ms per frame, left as is (D) | | | |
| 9 | ~~G. Skip bloom when nothing is bright~~ measured: ~0.15 ms on half the frames, not pixel-identical, skipped (G) | | | |
| 10 | ~~Lighting tracks (J)~~ **done for the avatar tracks (#76)**: 0.42 → 0.34 ms; the venue's renderer tracks are ~0.07 ms | low | low | none |
| — | ~~E. Baked bone rotations~~ measured, not worth it; ~~D. Instanced beams/pools~~ measured, ~0.4 ms, set aside | | | |
| 11 | H, I, rest of J | varies | varies | none |

Ruled out: **half-resolution pool depth** (the game's `_LowResolutionDepthTex`). Measured no gain
here (7.6 vs 7.8 ms per pass) because the pass is draw-call-bound, and it would add slight halos at
pool edges. Revisit only together with C.
