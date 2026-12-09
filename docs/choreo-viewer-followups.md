# Choreo viewer: follow-ups

Known issues and planned work for the Fes×LIVE choreo viewer (`live.html`) that aren't started yet.
Performance work has its own page: [choreo-viewer-performance.md](choreo-viewer-performance.md).

## Practice-clip recording: a canvas resize mid-clip

**Status:** open (2026-12-08). Worked round in #39, not solved.

**The problem.** Record (`src/live/recorder.ts`) captures the stage canvas with
`canvas.captureStream` + `MediaRecorder`. The canvas's pixel size follows the stage: container size
× device pixel ratio (capped at 2) × the Quality preset's resolution (`LiveStage.resize`,
`pixelRatio`). When it changes during a recording, an H.264 MP4 can't keep a single codec
description:

| Format | After a mid-clip resize | Decode errors (6 s test clip) | QuickTime |
|---|---|---|---|
| `avc1` MP4 | the header keeps the first size; later frames decode as garbage | 262 | plays (broken after the resize) |
| `avc3` MP4 | frames change size cleanly (parameter sets in the stream) | 0 | **won't play** (audio only) |
| VP9 WebM | frames change size cleanly | 0 | won't play (no WebM) |

Measured in Chromium 150 with a canvas resized 640×360 → 480×270 → 800×450. Chrome logs "the
codec description is not supposed to change… switch to avc3".

**What #39 does now.** It records `avc3`, watches the canvas's `width`/`height`, and on save
relabels the H.264 sample entry `avc1` if the size never changed. Chrome fills `avcC` either way,
so the file plays in QuickTime. A clip whose canvas did change stays `avc3`, and the Saved note
says it plays in Chrome and VLC but not QuickTime. Every recording also waits two frames for the
layout to settle before starting, because clearing the previous Saved note used to resize the
canvas in the first frame.

**What still resizes the canvas while recording:**
- resizing or maximizing the window, entering or leaving fullscreen
- opening or docking DevTools beside the page
- moving the window to a screen with a different pixel ratio
- changing the Quality preset or its resolution (`setResolution`)
- anything that reflows the layout around the stage (bars that wrap, loading indicators)

**Options**, in order of preference:
1. **Freeze the render size while recording.** At start, set the canvas to its current pixel size
   and keep it there until stop: the canvas is CSS-scaled (letterboxed to keep its aspect) if the
   stage changes size meanwhile, so the encoder never sees a new size and the clip can always be
   `avc1`. The hook exists on the `live-export` branch (milestone 2's cost harness):
   `LiveStage.setRenderSize({ width, height })` sets an exact size that `resize()` leaves alone, and
   `setRenderSize(null)` goes back to following the container. The camera aspect would need to
   stay at the recorded size's aspect too (`layout()` takes it from the renderer size, so it does).
   With this, the size watcher and the relabel in `recorder.ts` could go (record `avc1` directly),
   or stay as a safety net.
2. **Restart the recorder on a resize** and keep the pieces as separate files or a playlist. That
   means more files, or concatenating MP4s in the browser. Not worth it.
3. **Frame-by-frame export (milestone 2)** renders at a fixed output size with WebCodecs, so it
   has no resize problem at all. It doesn't replace live capture, though: live capture is the only
   path for slow-motion clips with pitch-kept audio.

Option 1 is small (a few lines in `startRecording` / `stopRecording` plus the `LiveStage` hook) and
fixes the cause rather than the label.
