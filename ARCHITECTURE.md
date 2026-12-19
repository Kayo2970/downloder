# Architecture — Media Studio (yt-dlp + FFmpeg GUI)

A lightweight, zero-dependency local web GUI for **yt-dlp** and **FFmpeg** tailored for Windows.

## 1. Environment Findings (2026-12-19)

| Component | Status | Notes |
| --- | --- | --- |
| OS | Windows | PowerShell 5.1 |
| Python | `3.12.10` | Installed; `tkinter 8.6` available for native file/folder dialogs |
| Third-party web/GUI packages | None | No `fastapi`, `flask`, `uvicorn`, `PySide6`, or `customtkinter` installed |
| Node.js | `v26.15.0` | `npm.ps1` is blocked by PowerShell execution policy |
| `yt-dlp` | Found (`2026.11.23`) | WinGet package at `...\yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe\yt-dlp.exe` |
| `ffmpeg` / `ffprobe` | **Missing** | Not on `PATH`; app must handle missing gracefully and guide install (`winget install Gyan.FFmpeg`) |

## 2. Chosen Stack

- **Backend**: Python 3.12 standard library only (`http.server.ThreadingHTTPServer`, `subprocess`, `threading`, `queue`, `json`, `urllib`, `tkinter.filedialog` via isolated helper subprocess).
- **Frontend**: Vanilla HTML5 + modern CSS (dark slate design system, CSS custom properties, responsive layout) + modular ES6 JavaScript in `web/`.
- **Real-time updates**: Server-Sent Events (`GET /api/events`) streaming job progress, status transitions, queue updates, and FFmpeg/yt-dlp log lines.
- **Persistence**: Local JSON files under `.data/` (gitignored):
  - `.data/config.json` — custom binary paths, default output directory, UI preferences.
  - `.data/history.json` — completed/failed/cancelled yt-dlp & FFmpeg job history.
  - `.data/uploads/` — temporary destination for browser drag-and-drop FFmpeg uploads.

**Why this stack?**
- Zero `pip install` or `npm` build step required — runs immediately with `python app.py`.
- Avoids PowerShell `npm.ps1` script execution policy issues completely.
- Crisp, modern UI with real-time streaming and clean separation between backend and frontend.
- Native Windows file/folder pickers via `tkinter` ensure instant `ffprobe` inspection of large media files without browser copying, while drag-and-drop upload also works as a fallback.

## 3. Directory Layout & File Ownership Split

Two builders work strictly in separate directories so there are **zero merge conflicts**:

```text
c:\Users\kayo2\OneDrive\Desktop\YT dp\
├── .gitignore                 # architect (shared)
├── ARCHITECTURE.md            # architect (shared)
├── requirements.txt           # architect (shared)
├── app.py                     # backend builder
├── backend/                   # backend builder
│   ├── __init__.py
│   ├── config.py              # .data/config.json & .data/history.json store
│   ├── tooling.py             # detect yt-dlp/ffmpeg/ffprobe, versions, custom paths, install guidance
│   ├── dialogs.py             # native Windows folder/file picker subprocess + open-folder helper
│   ├── jobs.py                # thread-safe JobManager, EventBus (SSE pub/sub), queue & cancellation
│   ├── ytdlp_service.py       # metadata fetch (--dump-single-json) & download runner
│   ├── ffmpeg_service.py      # ffprobe inspection & ffmpeg preset command builder + progress parser
│   └── server.py              # ThreadingHTTPServer REST API + SSE + static file serving for web/
└── web/                       # frontend builder
    ├── index.html             # app shell, 3 tabs (yt-dlp, FFmpeg, Tooling), toast/modal containers
    ├── styles.css             # modern dark theme, layout, progress bars, badges, dropzone, logs
    ├── api.js                 # fetch wrapper + EventSource (SSE) client with reconnect
    ├── app.js                 # tab routing, toast notifications, shared helpers, bootstrap
    ├── ytdlp.js               # yt-dlp tab UI, format picker, queue, progress, history
    ├── ffmpeg.js              # FFmpeg tab UI, dropzone/picker, probe card, presets, logs, progress
    └── tooling.js             # Tooling/Setup tab UI, status badges, custom paths, install guide
```

**Ownership Rules**
- `backend` owns: `app.py`, `backend/*`. Must NOT edit `web/*`.
- `frontend` owns: `web/*`. Must NOT edit `app.py` or `backend/*`.
- Neither builder modifies `ARCHITECTURE.md`, `.gitignore`, or `requirements.txt` unless coordinated.

## 4. CLI Entrypoint (`app.py`)

```text
python app.py [--host 127.0.0.1] [--port 8765] [--no-browser]
```

- Default host: `127.0.0.1`
- Default port: `8765` (if busy, fall back cleanly or log clear error; printing `http://127.0.0.1:<port>` on startup so scripts/tests can detect it).
- Unless `--no-browser` is passed, opens the URL in the user's default browser after binding.
- Handles `Ctrl+C` (`KeyboardInterrupt`) cleanly and shuts down server & active child processes.

## 5. REST API Contract

All JSON endpoints accept/return `application/json; charset=utf-8`. Errors return HTTP `4xx`/`5xx` with:

```json
{ "error": "Human-readable error message", "code": "OPTIONAL_CODE" }
```

### 5.1 Health & Config

- `GET /api/health`
  - Response `200`: `{ "ok": true, "app": "media-studio", "version": "1.0.0" }`

- `GET /api/config`
  - Response `200`:
    ```json
    {
      "output_dir": "C:\\Users\\kayo2\\Downloads",
      "ytdlp_path": "",
      "ffmpeg_path": "",
      "ffprobe_path": ""
    }
    ```
    (Empty string means "auto-detect on PATH / common WinGet dirs".)

- `PUT /api/config`
  - Body: partial or full subset of `{ "output_dir", "ytdlp_path", "ffmpeg_path", "ffprobe_path" }`
  - Response `200`: updated config object.

### 5.2 Tooling / Setup

- `GET /api/tools/status`
  - Runs fresh detection for `yt-dlp`, `ffmpeg`, `ffprobe` (checking configured custom path first, then `shutil.which`, then common Windows WinGet/Scoop/Choco locations).
  - Response `200`:
    ```json
    {
      "ytdlp": {
        "name": "yt-dlp",
        "found": true,
        "path": "C:\\...\\yt-dlp.exe",
        "version": "2026.11.23",
        "source": "path",
        "error": null,
        "install_cmd": "winget install yt-dlp.yt-dlp",
        "download_url": "https://github.com/yt-dlp/yt-dlp/releases"
      },
      "ffmpeg": {
        "name": "ffmpeg",
        "found": false,
        "path": null,
        "version": null,
        "source": "missing",
        "error": "Executable not found",
        "install_cmd": "winget install Gyan.FFmpeg",
        "download_url": "https://github.com/ffmpeg/ffmpeg"
      },
      "ffprobe": {
        "name": "ffprobe",
        "found": false,
        "path": null,
        "version": null,
        "source": "missing",
        "error": "Executable not found",
        "install_cmd": "winget install Gyan.FFmpeg",
        "download_url": "https://ffmpeg.org/download.html"
      }
    }
    ```
    `source` is one of `"custom"`, `"path"`, `"winget"`, `"missing"`.

- `POST /api/tools/refresh`
  - Same response as `GET /api/tools/status` (forces fresh probe).

### 5.3 Native Windows Dialogs & Explorer Integration

- `POST /api/dialogs/folder`
  - Body: `{ "initial_dir": "..." }` (optional)
  - Response `200`: `{ "path": "C:\\...\\folder" }` (or `null` if user cancelled).
- `POST /api/dialogs/files`
  - Body: `{ "multiple": true, "title": "Select media file(s)" }` (optional)
  - Response `200`: `{ "paths": ["C:\\...\\video.mp4"] }` (empty array if cancelled).
- `POST /api/system/open-folder`
  - Body: `{ "path": "C:\\...\\file_or_dir" }`
  - Opens the folder in Windows Explorer (`explorer /select,<file>` if a file, or `os.startfile(<dir>)` if a directory).
  - Response `200`: `{ "ok": true }`.

### 5.4 yt-dlp

- `POST /api/ytdlp/probe`
  - Body: `{ "url": "https://...", "allow_playlist": false }`
  - Runs `yt-dlp --dump-single-json --no-warnings` (with `--no-playlist` when `allow_playlist` is false; `--flat-playlist` when true to keep playlist fetches fast).
  - Response `200`:
    ```json
    {
      "url": "https://...",
      "id": "...",
      "title": "Video Title",
      "uploader": "Channel Name",
      "duration": 245,
      "duration_string": "4:05",
      "thumbnail": "https://...",
      "is_playlist": false,
      "entry_count": 1,
      "formats": [
        {
          "format_id": "137",
          "ext": "mp4",
          "resolution": "1920x1080",
          "height": 1080,
          "fps": 30,
          "vcodec": "avc1",
          "acodec": "none",
          "filesize": 12345678,
          "note": "1080p"
        }
      ],
      "subtitles": ["en", "es"]
    }
    ```

- `POST /api/ytdlp/download`
  - Body:
    ```json
    {
      "urls": ["https://..."],
      "preset": "best_mp4",
      "format_id": "",
      "custom_format": "",
      "subtitles": false,
      "subtitle_langs": "en",
      "embed_subs": false,
      "allow_playlist": false,
      "output_dir": "C:\\Users\\kayo2\\Downloads"
    }
    ```
    Allowed `preset` values:
    - `"best_mp4"` — Best video+audio merged to MP4 (falls back cleanly if ffmpeg is missing to best single mp4).
    - `"audio_mp3"` — Audio only extracted as MP3.
    - `"audio_m4a"` — Audio only extracted as M4A.
    - `"audio_flac"` — Audio only extracted as FLAC.
    - `"custom"` — Uses `custom_format` or `format_id`.
  - Response `201`: `{ "jobs": [ <Job> ] }` (one job per URL).

### 5.5 FFmpeg

- `POST /api/ffmpeg/upload`
  - Accepts `multipart/form-data` (field name `file`) OR raw binary stream with `X-Filename` header.
  - Saves file safely into `.data/uploads/<uuid>_<sanitized_name>`.
  - Response `201`: `{ "path": "C:\\...\\.data\\uploads\\...", "name": "video.mp4", "size": 123456 }`.

- `POST /api/ffmpeg/probe`
  - Body: `{ "path": "C:\\...\\video.mp4" }`
  - Runs `ffprobe -v quiet -print_format json -show_format -show_streams <path>`.
  - Response `200`:
    ```json
    {
      "path": "C:\\...\\video.mp4",
      "filename": "video.mp4",
      "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
      "duration": 123.45,
      "duration_string": "02:03.45",
      "size": 10485760,
      "bit_rate": 679000,
      "streams": [
        {
          "index": 0,
          "codec_type": "video",
          "codec_name": "h264",
          "width": 1920,
          "height": 1080,
          "fps": "30",
          "sample_rate": null,
          "channels": null,
          "bit_rate": 550000
        }
      ]
    }
    ```

- `POST /api/ffmpeg/run`
  - Body:
    ```json
    {
      "preset": "convert",
      "inputs": ["C:\\...\\input.mp4"],
      "output_dir": "C:\\Users\\kayo2\\Downloads",
      "output_name": "optional_custom_name",
      "options": {
        "format": "mp4",
        "start": "00:00:05",
        "end": "00:00:25",
        "crf": 23,
        "resolution": "keep",
        "audio_format": "mp3",
        "gif_fps": 12,
        "gif_width": 480
      }
    }
    ```
    Allowed `preset` values:
    - `"convert"` — `options.format` in `["mp4", "mkv", "webm", "mov", "mp3", "wav", "aac", "flac"]`
    - `"trim"` — `options.start`, `options.end` (`HH:MM:SS` or seconds)
    - `"compress"` — `options.crf` (default `26`), `options.resolution` (`"keep"`, `"1080"`, `"720"`, `"480"`, `"360"`)
    - `"extract_audio"` — `options.audio_format` in `["mp3", "m4a", "wav", "flac", "aac"]`
    - `"mute"` — strips audio track (`-an -c:v copy`)
    - `"gif"` — `options.start`, `options.end` (optional), `options.gif_fps` (default `12`), `options.gif_width` (default `480`)
    - `"merge"` — concatenates `inputs` (must have >= 2 files)
  - Response `201`: `{ "job": <Job> }`.

### 5.6 Jobs, Queue & History

Job object shape:
```json
{
  "id": "uuid",
  "tool": "ytdlp",
  "kind": "download",
  "title": "Video Title or input filename",
  "status": "queued",
  "progress": 0.0,
  "speed": "",
  "eta": "",
  "output_path": "",
  "output_dir": "C:\\...",
  "error": null,
  "logs": [],
  "created_at": "2026-12-19T17:35:00Z",
  "started_at": null,
  "finished_at": null,
  "meta": {}
}
```
Allowed `status` values: `"queued"`, `"running"`, `"completed"`, `"failed"`, `"cancelled"`.

- `GET /api/jobs`
  - Response `200`: `{ "jobs": [ <Job>, ... ] }` (active + queued jobs, most recent first).
- `GET /api/jobs/<id>`
  - Response `200`: `{ "job": <Job> }` (includes recent `logs` array).
- `POST /api/jobs/<id>/cancel`
  - Terminates running subprocess (or marks queued job cancelled).
  - Response `200`: `{ "job": <Job> }`.
- `DELETE /api/jobs/<id>`
  - Removes a finished/failed/cancelled job from the active list.
  - Response `200`: `{ "ok": true }`.
- `POST /api/jobs/clear-finished`
  - Clears completed/failed/cancelled jobs from the active list.
  - Response `200`: `{ "ok": true }`.
- `GET /api/history`
  - Response `200`: `{ "items": [ <Job>, ... ] }`.
- `DELETE /api/history/<id>`
  - Response `200`: `{ "ok": true }`.
- `DELETE /api/history`
  - Clears all history.
  - Response `200`: `{ "ok": true }`.

### 5.7 Server-Sent Events (`GET /api/events`)

- Content-Type: `text/event-stream`
- Sends keepalive comment (`: keepalive\n\n`) every 15s.
- Event types:
  - `event: job_update` — `data: <Job JSON>` (sent on creation, status change, throttled progress updates ~4/sec, completion/failure/cancellation).
  - `event: job_log` — `data: { "id": "<job_id>", "line": "..." }` (streamed ffmpeg stderr / yt-dlp log lines).
  - `event: job_removed` — `data: { "id": "<job_id>" }`.
  - `event: history_update` — `data: { "count": 12 }`.

## 6. Security & Reliability Notes

- Server binds to `127.0.0.1` only (local machine).
- Static file handler strictly resolves paths inside `web/` (prevents path traversal).
- Upload handler sanitizes filenames and writes strictly inside `.data/uploads/`.
- All subprocess calls use argument lists (`shell=False`) — never shell interpolation.
- Missing `ffmpeg` / `ffprobe` returns a clear `400`/`503` JSON error with `code: "TOOL_MISSING"` and install command rather than crashing.
- Child processes are terminated cleanly on cancel and on server shutdown.

## 7. Run & Verify Commands

Start server (browser mode):
```powershell
python app.py
```

Start server (headless for automated checks):
```powershell
python app.py --no-browser --port 8765
```

Basic verification checks:
```powershell
curl.exe -s http://127.0.0.1:8765/api/health
curl.exe -s http://127.0.0.1:8765/api/tools/status
curl.exe -s http://127.0.0.1:8765/api/jobs
```
