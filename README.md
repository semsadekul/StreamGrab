# StreamGrab

StreamGrab is a free, open-source Chrome extension (Manifest V3) for downloading HLS, DASH, direct video/audio, and YouTube streams so you can watch them offline. Downloads can run in the browser or be handed to an optional local Windows engine that uses multiple connections and ffmpeg.

**Supported formats:** HLS (`.m3u8`), DASH (`.mpd`), direct MP4/WebM/M4A/MP3, and YouTube progressive, adaptive, and SABR streams.

**What people use it for:** saving streams you have permission to download, watching course or own-upload content offline, extracting audio, and getting through a weak internet connection.

Only download content you own or are allowed to save, and respect the terms of the sites you use.

## Features

- **Stream detection:** HLS (`.m3u8`), DASH (`.mpd`), and direct video/audio files.
- **Quality picker:** choose a variant per download from the card dropdown.
- **Audio only:** the ♪ button downloads just the audio track.
- **YouTube:** progressive and adaptive formats, plus SABR streams (play the video for a few seconds first — see below).
- **Multiple entry points:** toolbar popup, side panel, context menu, and keyboard shortcuts.
- **Download manager:** queue, live progress, cancel, retry, and local history.
- **Smart naming:** per-site rules with templates such as `%title%_%quality%.%ext%`.
- **Optional local engine (Windows):** multi-connection ranged downloads, ffmpeg remuxing, and no browser memory limit.
- **Unreliable connections:** configurable connections, retries, and timeouts; stalled requests are retried; direct downloads resume from the last received byte when the server supports `Range`.

### DRM is not supported

StreamGrab detects DRM-protected streams (Widevine, PlayReady, FairPlay, ClearKey) and marks them with a **DRM** badge. It does **not** extract license keys or decrypt DRM-protected media, and downloads of those streams are refused with a clear message. Use the streaming service's own offline-download feature for those videos.

## Requirements

- Chrome or a Chromium-based browser with Manifest V3 support.
- Optional local engine: Windows, Python 3, and ffmpeg on `PATH`.

## Installation (Load Unpacked)

1. Clone or download this repository.
2. Open `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `StreamGrab` project folder.
5. Pin the extension if you want quick access from the toolbar.

After changing the extension's code, click the **reload** icon on its card in `chrome://extensions`, then close and reopen the popup.

## How to use it

1. Open the page and **start playing the video**. Players often load streams only after playback starts (or after you seek).
2. Click the StreamGrab toolbar icon. Detected streams appear under **Media**.
   - `◫` opens the same UI in the side panel.
   - Right-clicking a page/video and choosing **Open StreamGrab** opens the side panel too.
3. Pick a quality in the dropdown and click **↓ Download**. Use **♪** for audio only, or **ⓘ** for stream details.
4. Open the **Downloads** tab for progress, cancel, retry, and completed files.
5. Use **◷ History** for past downloads and **⚙ Settings** for options.

### YouTube note

YouTube streams use short-lived URLs and tokens tied to the current playback session. Most qualities are only offered through SABR, so StreamGrab captures a fresh token from the player.

- Let the video play for a few seconds before downloading. If you see a message asking you to play the video, play or seek briefly and click Download again.
- **YouTube tokens expire.** A tab left open for hours — or reopened days later — will have stale stream URLs. Reload the page, play a few seconds, and download again. StreamGrab does not keep old tokens around.
- Restarting the browser or the extension's service worker also clears captured sessions.

### DRM note

If a card shows a **DRM** badge or you get a message like `This stream is DRM-protected (Widevine) and cannot be downloaded`, the video is protected (for example Netflix, Disney+, or a DRM-only web player). This extension deliberately does not bypass that protection. Use the service's own app to download it for offline viewing.

## Safe to share

StreamGrab does not bypass DRM, paywalls, logins, or access controls, and it sends no telemetry. It only downloads media your browser can already access. That is why this project is published openly.

### Keyboard shortcuts

- `Alt+Up` — previous detected media / open the downloader
- `Alt+Down` — next detected media / open the downloader

## Settings overview

- **Downloads & Quality** — maximum concurrent downloads and default quality/format preferences.
- **Connection & Reliability** — per-stream tuning:
  - **Connections per stream** (1–8, default 4)
  - **Retries per request** (0–10, default 4)
  - **Network timeout** (5–180 s, default 45)
  - For slow or unstable connections, try **1–2 connections, 8 retries, 90 s timeout**. Fewer parallel requests are less likely to overwhelm a weak link.
- **Download Engine** — `Auto` uses the local engine when installed, otherwise the browser; you can force `Local engine only` or `Browser only`, set a save folder, and choose connections per file.
- **Appearance & Interface** — theme, sort order, and preview style.
- **History & Notifications** — local history retention and completion notifications.
- **Smart Naming** — per-site rules; filename tokens are `%title%`, `%domain%`, `%date%`, `%time%`, `%quality%`, and `%ext%`, plus optional subfolders such as `Videos/%domain%`.

## Local download engine (optional, Windows)

The local engine is a Python process installed as a Chrome native-messaging host. It downloads outside the browser with multiple connections and uses ffmpeg to merge separate video/audio tracks or extract MP3.

1. Install Python 3 and ffmpeg (`winget install Gyan.FFmpeg`).
2. Copy the extension ID from `chrome://extensions` on the StreamGrab card.
3. In PowerShell, from the project folder:

   ```powershell
   .\host\install.ps1 -ExtensionId <your-extension-id>
   ```

4. Reload the extension. **Settings → Download Engine** should show the engine as connected.

Extra save folders must be allowlisted in `%LOCALAPPDATA%\StreamGrab\host_config.json`:

```json
{
  "allowed_dirs": ["D:\\Videos"],
  "default_dir": "D:\\Videos"
}
```

To remove the engine:

```powershell
.\host\install.ps1 -Uninstall
```

If the footer still says **Browser engine**, the host is not connected — reinstall it with the correct extension ID and make sure Python is on `PATH`.

## Troubleshooting

- **No streams detected:** start playback or seek, then reopen the popup. Streams loaded only inside a `blob:` URL or behind EME/DRM cannot be sniffed.
- **Download says DRM-protected:** expected; see the DRM note above.
- **HTTP 403 / expired link:** signed URLs expire. Reload the page, start playback again, and download promptly.
- **HTTP 403 / `SERVER_FORBIDDEN` on a site that plays fine:** StreamGrab replays the page's captured `Referer`/`Cookie` headers for direct downloads and retries once through its worker. If it still fails, the link has expired or the server only permits playback — reload the page, start the video, and retry promptly.
- **Download stalls on a weak connection:** lower **Connections per stream** to 1–2, raise retries to 8, and set the timeout to 90 s.
- **YouTube download won't start:** play the video for a few seconds so StreamGrab can capture the SABR token, then retry.
- **Popup feels slow or buttons do nothing:** update/reload the extension (this was a fixed YouTube re-probe loop) and try again.

## Development

Run the test suites from the project root:

```bash
node --test tests/*.test.js
python -m unittest host/test_host.py
```

Layout:

- `src/background/` — service worker: sniffing, queue, native-host bridge, settings
- `src/worker/` — HLS/DASH parsers, download worker, remuxer
- `src/offscreen/` — offscreen document hosting the worker
- `src/ui/` — popup, side panel, options, history, naming
- `src/content/` — page metadata and YouTube SABR capture
- `host/` — native-messaging download engine and installer

## Privacy

Stream detection, header replay, downloads, settings, and history stay on your machine. There is no telemetry and no remote service.

## License

ISC — free and open source.
