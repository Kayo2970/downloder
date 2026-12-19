# Video Downloader & Converter — v1.0.1

A sleek, native-window, liquid-glass desktop GUI for **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** and **[FFmpeg](https://github.com/ffmpeg/ffmpeg)** supporting **Windows, macOS, and Linux**.

Opens in its own **native OS application window** (via `pywebview`) — no terminal popup, no browser tabs, and no `localhost` URL bar.

## Features

- **Video Downloader**
  - Auto-fetches video metadata, thumbnail, duration, and channel as soon as you paste a URL
  - Friendly quality cards: Best Quality (Auto MP4), 1080p Full HD, 720p HD, 480p Data Saver, Audio (MP3 / M4A / Lossless FLAC), with raw format options tucked under **Advanced options**
  - **Interactive Playlist Selector**: toggle **Whole playlist** to browse all tracks with thumbnails, durations, search filter, **Select all / Clear**, and per-song checkboxes
  - Subtitle download toggle, native folder picker, and embedded cover art thumbnail
  - Lower-right **Downloads** tray with live progress, click-through details, and quick access to **Downloads & Queue**
- **Video Converter**
  - Native file picker and drag-and-drop upload fallback
  - Stream, codec, resolution, and duration inspection
  - **Visual trimmer** for Trim / Cut, Create GIF, and Extract Audio: video thumbnail filmstrip + audio waveform, draggable grips, keyboard nudging, and live selection preview
  - 7 easy presets: Convert Format, Trim / Cut, Shrink File Size, Extract Audio, Remove Audio, Create GIF, and Combine Files
  - Live progress bar, collapsible log viewer, cancel button, and Open Output Folder
- **Downloads & Queue**
  - Real-time job progress, speed/ETA badges, cancellation, and persistent history saved locally in `.data/`
- **Updates & Setup**
  - Auto-detection of downloader & converter engines (including WinGet package folders on Windows)
  - One-click **Install FFmpeg Automatically** on Windows when missing (`winget install Gyan.FFmpeg`)
  - Checks official upstream GitHub repositories (`yt-dlp/yt-dlp` and `ffmpeg/ffmpeg`), safely updates installed tools with binary re-verification, and shows a **"While you were away"** What's New pop-up

## Prerequisites

- **Python 3.10+** (zero `pip install` required — Python standard library only)
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** & **[FFmpeg](https://github.com/ffmpeg/ffmpeg)** (includes `ffprobe`)

| Platform | Install FFmpeg | Install yt-dlp |
| --- | --- | --- |
| **Windows** | `winget install Gyan.FFmpeg` *(or one-click in app)* | `winget install yt-dlp.yt-dlp` |
| **macOS** | `brew install ffmpeg` | `brew install yt-dlp` |
| **Linux (Ubuntu/Debian)** | `sudo apt install ffmpeg` | `pipx install yt-dlp` *(or package manager)* |

## Quick Start (v1.0.0)

Download the **standalone application** for your OS from the [Releases](https://github.com/Kayo2970/downloder/releases) page (no Python install needed):

- **Windows:** Run `VideoDownloaderConverter-v1.0.0-windows-x64.exe`
- **macOS:** Open `VideoDownloaderConverter-v1.0.0-macos.dmg` and drag **Video Downloader & Converter** into **Applications** *(first launch: right-click → Open if Gatekeeper prompts)*
- **Linux:** Run `chmod +x VideoDownloaderConverter-v1.0.0-linux-x64 && ./VideoDownloaderConverter-v1.0.0-linux-x64` (or extract the `.tar.gz`)

### Running from source (optional)

Requires Python 3.10+ (zero `pip install` needed — stdlib only):

- **Windows:** Double-click `start.bat`
- **macOS:** Double-click `start-mac.command`
- **Linux:** Run `chmod +x start-linux.sh && ./start-linux.sh`
- Or run `python3 app.py` directly on any OS.

This starts the local server on `http://127.0.0.1:8765` and opens your default browser automatically.

### CLI Options

```bash
python3 app.py [--host 127.0.0.1] [--port 8765] [--no-browser]
```

## Building Release Archives

```bash
python3 scripts/build_release.py v1.0.0
```

Produces `dist/VideoDownloaderConverter-v1.0.0-{windows.zip,macos.tar.gz,linux.tar.gz}`.

## Project Layout

```text
├── app.py                   # CLI entrypoint & server launcher
├── start.bat                # Windows launcher
├── start-mac.command        # macOS launcher
├── start-linux.sh           # Linux launcher
├── scripts/build_release.py # Cross-platform release archive builder
├── .github/workflows/       # Automated GitHub Release workflow
├── backend/                 # Python stdlib REST API, SSE hub, updater, tool runners
└── web/                     # Zero-build HTML/CSS/ES6 JS liquid-glass UI
```

Runtime files (`.data/`, `uploads/`, `downloads/`, `dist/`) are ignored by Git.
