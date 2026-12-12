# Dev environment and checking your work

Setup is in the README. This is what trips agents up on the user's Mac.

## Running the app

- Work in a worktree off `origin/main` and run `npm ci` there: the main checkout's `node_modules`
  can be older than `package.json` (on 2026-12-11 it had no `mediabunny`, and Vite failed on
  `src/live/shareRender.ts`).
- `npm run dev` reads assets through the signer when `.env.local` sets `VITE_ASSET_BASE_URL`
  (copy `.env.local` from the main checkout; `localhost` and `127.0.0.1` are allowed origins). Unset
  it to serve `public/assets/` locally (`docs/asset-server.md`, "How the app uses it").
- uv's managed Python 3.12 gets SIGKILLed on this Mac (seen running `withmeets_subs.py`); if a
  `uv run` dies that way, prefix it with
  `UV_PYTHON=/usr/local/fbcode/platform010/Python3.12.framework/Versions/3.12/bin/python3.12`.
- In zsh, don't use `path` as a loop variable; it's tied to `$PATH`.

## Looking at it in a browser

Check rendering in the real viewers (`<StageCanvas />`, `LiveStage`), never with CPU renderers.

- The VS Code browser is the default: it stays visible, but has no Opus decoder, so voices, SEs and
  BGM are silent there (`BGM decode failed` warnings are expected).
- Chrome can't be launched from Claude Code on this machine (sandbox). For Chrome, the user starts it
  with `--remote-debugging-port`; attach with `agent-browser --cdp <port>`. Chrome reports the tab
  `hidden` when its window is behind VS Code, which stops requestAnimationFrame and smooth
  scrolling (stale screenshots).
- `?debug=1` on either viewer opens the diagnostics panel (device, frame timings, texture memory);
  in the story reader also G, or Performance & diagnostics in the settings.
- Headless Chromium / Playwright works for scripted checks of the real page.

## Phones

- **iPhone**: the local Xcode simulators. `xcrun simctl list devices available` has the iPhone 18
  Pro (the regular size) on iOS 27. Open a page with `xcrun simctl openurl <udid> <url>` (it
  reaches the Mac's dev server at 127.0.0.1, or use the Pages site), screenshot with `xcrun simctl io
  <udid> screenshot <png>`. Taps go through the device-control tools in points (402×874), not
  pixels; there's no pinch. iPhone Safari has no element full screen or orientation lock, so the
  viewers use their own CSS full screen there.
- **Android** (the low-end device): the SDK's emulator (`~/Library/Android/sdk/emulator/emulator -avd
  LLLL_alfa -gpu host -feature -Vulkan`; the default Vulkan path draws WebGL blank while still
  reporting 60 fps) and adb (`~/Library/Android/sdk/platform-tools/adb`, not on PATH). Processes
  started from Claude Code get no internet (the emulator neither, even with `-http-proxy`), so for the
  story reader cache the part's assets (`npm run cache-assets -- <scriptId>`; re-run until only real
  misses are left, gcloud times out through the session proxy), serve them locally
  (`VITE_ASSET_BASE_URL= npx vite --port 5264 --host 127.0.0.1`), `adb reverse tcp:5264 tcp:5264`,
  and open `http://localhost:5264/?story=<slug>&debug=1` with `adb shell am start -a
  android.intent.action.VIEW -d '<url>' com.android.chrome`; `adb exec-out screencap -p` and `adb
  shell input tap x y` (device pixels) drive it.
