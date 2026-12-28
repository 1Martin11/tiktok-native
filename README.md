# TikTok Native

A lightweight native TikTok client for Windows x64, written in Rust (Tauri v2 + system WebView2)
with its own HUD instead of browser chrome.

No browser tab, no Android emulator, no Electron app: one native window with a custom overlay —
DoomScroll, playback speed, ad skipping, one-click downloads, clean UI, tray icon, mini player and
global hotkeys.

![TikTok Native in clean UI](docs/screenshot.png)

## Download

Get the portable ZIP from the [latest release](https://github.com/1Martin11/tiktok-native/releases/latest),
extract it and start `TikTok Native.exe`. No installer needed.

The exe is not code-signed, so Windows SmartScreen may warn on first start. It needs the WebView2
runtime, which Windows 11 already includes.

## Features

| Feature | Description |
| --- | --- |
| **DoomScroll** | Automatically jumps to the next video after a configurable time (2–60 s, default 12 s) — only while the video is actually playing. Countdown ring in the HUD. If playback hangs for no reason, a watchdog restarts it after 6 s or advances; a pause you triggered yourself stays paused. |
| **Ad skip** | Videos flagged as ads (`isAd` from TikTok's API or an `ad-tag` in the DOM) are skipped after ~1.2 s. |
| **LIVE skip** | LIVE cards (`live_…`) have no end — DoomScroll moves past them after ~4 s. Downloads are blocked for LIVE with a clear message. |
| **Speed** | 0.25×–4× via `playbackRate` (pitch preserved). Presets in the panel, `+`/`-`/`0` as hotkeys. |
| **Loop** | Repeat the current video when it ends. |
| **Download** | Saves the current video as a watermark-free MP4 to `Downloads\TikTokNative\`. Rust downloads straight from the TikTok CDN (`reqwest`) using the webview's session cookies (without them the CDN answers 403); progress shown as toast. Verified: 1080×1920 HEVC/AAC. |
| **Repost** | One click reposts the current video, a second click removes the repost. Uses TikTok's own share entry and reports TikTok's answer. |
| **Clean UI** | Optional (`C`): hides TikTok's sidebar, header, footer and duplicated arrows, leaving the video plus our own HUD. Off by default; the mini player always uses it. |
| **Navigation** | TikTok's own sidebar by default. In clean UI the HUD bar offers `For You` · `Friends` · `Chat` · search instead. |
| **Login** | Once via "Open TikTok login" in the panel (QR code or credentials). The session persists in the app's own WebView2 profile (`%LOCALAPPDATA%\de.user.tiktoknative\webview`). |
| **Overlay handling** | Cookie banner → "decline optional cookies" (once), login/onboarding/age dialogs are closed automatically — except while you are logging in. |
| **Pause when minimised** | Pauses the video when minimised or hidden and resumes when it comes back. |
| **Tray + mini player** | Closing (×) quits the app; minimise it to keep it in the background. Starting it again brings the running window to the front. Mini player = 9:16 window, always on top. Tray check marks stay in sync with the HUD. |
| **Global hotkeys** | Work even when the app is not focused. |

## Hotkeys

Inside the app (when the window is focused):

| Key | Action |
| --- | --- |
| `Space` / `K` | Play / pause |
| `↓` / `J` | Next video |
| `↑` | Previous video |
| `G` | Toggle DoomScroll |
| `+` / `-` | Speed up / down |
| `0` | Speed 1× |
| `L` | Loop |
| `M` | Mute |
| `D` | Download video |
| `C` | Toggle clean UI |
| `H` | Toggle HUD |
| `F` | Fullscreen |
| `F1` / `?` | Settings panel |

Global (even when the window is unfocused):

| Hotkey | Action |
| --- | --- |
| `Ctrl+Alt+P` (fallback: `Ctrl+Alt+Space`) | Play / pause — Space was already taken on this machine |
| `Ctrl+Alt+→` / `Ctrl+Alt+←` | Next / previous video |
| `Ctrl+Alt+G` | Toggle DoomScroll |
| `Ctrl+Alt+S` | Speed up |
| `Ctrl+Alt+M` | Mute |
| `Ctrl+Alt+F` | Always on top |
| `Ctrl+Alt+B` | Mini player |

## Usage

- **Default:** DoomScroll, speed, repost, download and settings in one row at the top right. The row moves aside when comments are open.
- **Clean UI:** navigation, search, DoomScroll and speed at the top left; previous, play/pause, next, repost, download and settings at the right.
- The HUD fades out while the mouse rests and comes back on movement.
- Feature settings live in the webview profile (localStorage); window settings in
  `%APPDATA%\de.user.tiktoknative\settings.json`.

## Launch options

```powershell
& ".\TikTok Native.exe"                                    # normal
& ".\TikTok Native.exe" --debug-log                        # diagnostic lines into the log (panel switch works too)
& ".\TikTok Native.exe" --url https://www.tiktok.com/friends   # start on a specific TikTok page (tiktok.com only)
& ".\TikTok Native.exe" --soft-decode                      # decode video in software: ~150–200 MB less GPU memory, a bit more CPU
```

## Build

Requirements: Rust (MSVC toolchain), Visual Studio Build Tools 2022 (C++), WebView2 runtime
(included in Windows 11).

```powershell
cd app
cargo build --release
# result: app\target\release\tiktok-native.exe
```

Tests:

```powershell
cargo test
```

DevTools inside the client: tray menu → "Developer tools" (or `F12` in debug builds).

## Project layout

```
app/
  src/main.rs        startup, state, command registration
  src/window.rs      window, WebView2 data dir, enhancer injection, window events
  src/settings.rs    window settings (JSON)
  src/tray.rs        tray icon + menu
  src/shortcuts.rs   global hotkeys
  src/commands.rs    IPC: download, window flags, log, state sync
  src/download.rs    CDN downloader (host whitelist, file names, progress)
  assets/enhancer.js     injected script: HUD, DoomScroll, speed, overlays, IPC bridge
  assets/enhancer.css    clean-UI rules (only while <html class="ttn-clean"> is set)
  capabilities/remote.json  ACL: tiktok.com may only call the app's own commands
  tauri.conf.json, build.rs, icons/, dist/
tools/               CDP test scripts + PowerShell helpers (see below)
docs/                screenshots
```

### How the client gets its data

TikTok signs its web API calls (X-Dynosaur / X-Gnarly / X-Bogus). That is why the real TikTok page
runs in the webview and its own signing code performs the requests. The enhancer script hooks in
before the page (`initialization_script`), reads the `item_list` responses (`fetch`/`XHR` hook) and
therefore knows for every video: id, author, caption, `isAd` and the direct `playAddr` URLs
(including the 1080p variant from `bitrateInfo`). The downloader uses exactly that URL.

The logged-in feed renders its first cards from SSR state
(`#__UNIVERSAL_DATA_FOR_REHYDRATION__` → `__DEFAULT_SCOPE__["webapp.updated-items"]`), later ones
come from `/api/recommend/item_list/` and `/api/prefetch/explore/item_list/` — the enhancer reads
all three sources, otherwise exactly the first videos would be missing (no download, no ad flag).

By ACL (`capabilities/remote.json`) the page may call only the app's own `ttn_*` commands — no
Tauri core or plugin permissions, no `withGlobalTauri`.

### Memory notes

WebView2 private memory across all processes: ~0.7 GB freshly started · ~1.2 GB after a minute of
DoomScroll (GPU process ~0.68 GB, renderer ~0.46 GB) · ~1.0 GB with `--soft-decode` (GPU ~0.51 GB).
The GPU process of the webview grows with every video played — that is Chromium/WebView2, not the
enhancer (JS heap is only ~145 MB). Videos on far-away cards are released
(`removeAttribute("src")` + `load()`); a page reload does not help (WebView2 keeps the renderer
process).

## Test tooling (`tools/`)

For tests without mouse or screenshots the webview can be started with an open DevTools port:

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
& ".\TikTok Native.exe" --debug-log
```

| Script | Purpose |
| --- | --- |
| `tools/cdp.py` | shared CDP helper (websocket, evaluate) |
| `tools/cdp_eval.py "<js>"` | run JS in the running app (e.g. `window.__TTN.debug()`) |
| `tools/cdp_net.py reload 18` | list `/api/` paths after a reload |
| `tools/cdp_bodies.py 15` | summarise the bodies of the `item_list` endpoints |
| `tools/cdp_test.py` | smoke test: speed, mute, play/pause, next/prev, DoomScroll |
| `tools/cdp_test2.py` | loop, ad skip and download test |
| `tools/cdp_download_test.py` | jump to a regular video and trigger the download |
| `tools/cdp_repost_test.py` | dry run of the repost button with all requests blocked |
| `tools/ram.ps1` | sum private memory of every app process |
| `tools/package.ps1` | build the release exe and the portable ZIP in `dist/` |
| `tools/make_shortcut.ps1` | create a desktop shortcut |

## Limitations

- **Login required** for the friends feed, chat and a personalised "For you". Without login TikTok
  shows login walls after a few videos — the client clicks them away automatically.
- **WebView2**: the page itself runs in the system webview (that is why login, comments, chat etc.
  work without reverse engineering). It costs webview-typical RAM (see above).
- **Unofficial**: not a TikTok product; use at your own risk. TikTok may change layout/selectors at
  any time. If something stops working: enable the diagnostic log in the panel, it is written to
  `%LOCALAPPDATA%\de.user.tiktoknative\logs\enhancer.log`.
- Selectors rely on `data-e2e` attributes (`recommend-list-item-container`, `feed-navigation-next`,
  `feed-video`, `video-desc`, `login-modal`), which are relatively stable.

## License

MIT — see [LICENSE](LICENSE).
