# The story reader

How the bilingual 3D story player (`index.html`, `src/App.tsx`, `src/components/StageCanvas.tsx`,
`src/engine/`) turns the game's story data into what's on screen: costumes, motions, expressions,
materials, audio, the story scripts and their commands, the compiled scenario JSON, translations,
bookmarks. Method RVAs here are the 5.0.1 client's unless marked 5.1.0 (`docs/game-data.md`, "The
game's code").

## Costumes, motions, materials, audio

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
Every costume in the store is an `export_costume.py` export (generator "hasu-web-reader
export_costume.py" 2.0, all dated 2026-11-26 or later), so the old material path for
hamproductions-derived GLBs (meshes named `*_outline`, `createUberToonMaterial`) no longer runs for
costumes.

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
`EYE_PROGRAMS` in `gameToonMaterial.ts` only swap programs and defaults by shader name.
`msl_to_glsl.py` takes a directory of the programs extracted from the shader bundles, plus each
shader's decompiled ShaderLab text. The earlier extraction (`.inspect-tmp/shader/`, `hlsl_*`,
`ueye_*`) isn't on this machine (checked 2026-12-12), so re-extract from `__ubertoonshader.shader` /
`__toonshader_charactereye.shader` when the GLSL needs regenerating. Read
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
  isn't in the bundles. It's in the game's code, decoded under "Story motions" below.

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
(see "Converting motions" below). Don't use hamproductions' older motion files as a reference.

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
(`<StageCanvas />` in a browser, see `docs/dev-environment.md`), not with `scripts/render_motion_preview.py`:
that CPU renderer predates the ground rule above and doesn't exercise the shaders, mixer or
retargeting; it's kept only for the old proof videos. `3d/metadata/motions.json` has the Japanese
description of each motion, which is useful for checking what you see.

## Story motions (`Tecotec.CharaMotionCommand`, `Tecotec.MotionHandler`)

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

## Expressions, blinking, lip-sync in story mode (`Tecotec.EmotionHandler`)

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

## Props and hand props (`ItemShowCommand`, `Tecotec.CharaItem*Command`)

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

## Look-at (`Tecotec.CharaLookCommand`, `ModelHandler.OnIKPass`)

Unity's own humanoid look-at, ported in `src/engine/storyLookAt.ts`:
- `SightWeightSettings` lives on the shared `ModelHolder` prefab in the APK's `data.unity3d`
  (`resources.assets`, `GameObject` `"ModelHolder"` `path_id=35845`, `MonoBehaviour` `path_id=125774`;
  those path ids are from the older APK copy, `data-inspect/apk/`, which isn't on this machine any more;
  in the 5.1.0 APK (`docs/game-data.md`) find `ModelHolder` by name, the ids may differ):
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

- **Local mirror in `/tmp/cleista/`** (`/tmp` is wiped on reboot; it was gone on 2026-12-12, so
  re-mirror the few files you need with the `curl` below):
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

## Known gaps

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
