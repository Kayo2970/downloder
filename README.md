# Media Studio — yt-dlp & FFmpeg GUI

A clean, modern, zero-dependency local web GUI for **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** and **[FFmpeg](https://github.com/ffmpeg/ffmpeg)** built for Windows.

## Features

- **yt-dlp Downloader**
  - Paste single or multiple URLs
  - Fetch video metadata, thumbnail, duration, uploader, and available formats/resolutions
  - Presets: Best Video+Audio (MP4), Audio Only (MP3 / M4A / FLAC), or Custom format selector
  - Subtitle download toggle (with language selection) & playlist toggle
  - Native Windows output folder picker
  - Live download progress, speed, and ETA via Server-Sent Events (SSE)
  - Video thumbnail is always embedded as cover art (`--embed-thumbnail`, needs FFmpeg)
  - Lower-left "On it — downloading…" tray (built on a vanilla port of React Bits' AnimatedList) with each video's thumbnail, live progress, click-through details, and a link to the Downloads page
- **FFmpeg Studio**
  - Native file picker and drag-and-drop upload fallback
  - Stream, codec, resolution, and duration inspection via `ffprobe`
  - **Visual trimmer** for Trim/Cut, GIF Maker and Extract Audio: video thumbnail filmstrip + waveform, draggable grips, drag/click/keyboard control, and a live preview of just the selection (inspired by React Bits' TrimRange, ported to dependency-free JS)
  - Easy presets: Convert (MP4/MKV/WEBM/MOV/MP3/WAV/AAC/FLAC), Trim/Cut, Compress/Resize, Extract Audio, Mute/Strip Audio, GIF Maker, Merge/Concat
  - Live progress bar, expandable FFmpeg log viewer, cancel button, and Open Output Folder
- **Queue & History**
  - Real-time job progress, speed/ETA badges, cancellation, and cleanup
  - Persistent history saved locally in `.data/` (gitignored)
- **Setup / Tools**
  - Auto-detection of `yt-dlp`, `ffmpeg`, and `ffprobe` versions and paths
  - Clear status badges, custom binary path overrides, and install guidance

## Prerequisites

- **Python 3.10+** (no `pip install` needed — uses Python standard library only)
- **[yt-dlp](https://github.com/yt-dlp/yt-dlp)** (optional to install via `winget install yt-dlp.yt-dlp`)
- **[FFmpeg](https://github.com/ffmpeg/ffmpeg)** (includes `ffprobe`; recommended for merging video/audio and required for FFmpeg Studio)

### Installing FFmpeg on Windows

```powershell
winget install Gyan.FFmpeg
```

Restart your terminal/app after installation so `ffmpeg` and `ffprobe` are picked up on `PATH` (or set custom paths in the **Setup / Tools** tab).

## Quick Start

Double-click **`start.bat`**, or run from a terminal:

```powershell
python app.py
```

This starts the local server on `http://127.0.0.1:8765` and opens your default browser automatically.

### CLI Options

```powershell
python app.py [--host 127.0.0.1] [--port 8765] [--no-browser]
```

## Project Layout

```text
├── app.py              # CLI entrypoint & server launcher
├── start.bat           # Windows double-click launcher
├── ARCHITECTURE.md     # Full architecture & REST/SSE API contract
├── requirements.txt    # Documents zero third-party Python dependencies
├── backend/            # Python stdlib REST API, SSE hub, yt-dlp/ffmpeg runners
└── web/                # Zero-build HTML/CSS/ES6 JS frontend
```

Runtime files (`.data/config.json`, `.data/history.json`, `.data/uploads/`) are created locally and ignored by Git.
