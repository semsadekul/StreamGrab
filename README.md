# StreamGrab

100% free, open-source, zero-cooldown Manifest V3 Chrome extension for downloading HLS, DASH, and direct media streams.

## Features

- **Multi-format stream detection:** Detects HLS (`.m3u8`), DASH (`.mpd`), and direct video/audio streams.
- **Zero-cooldown & completely free:** No paywalls, no rate limits, and no tracking.
- **Popup, Side Panel & Options UI:** Quick access from the toolbar popup or persistent side panel, plus configurable settings.
- **Keyboard navigation:** Cycle through detected media items quickly using keyboard shortcuts.

## Installation (Load Unpacked)

1. Clone or download this repository.
2. Open Chrome (or any Chromium-based browser) and navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `StreamGrab` project folder.

## Keyboard Shortcuts

- `Alt+Up` — Select previous detected media or open downloader
- `Alt+Down` — Select next detected media or open downloader

## Running Tests

```bash
node --test tests/*.test.js
```

## License

100% free and open-source (ISC).
