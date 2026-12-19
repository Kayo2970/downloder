"""ThreadingHTTPServer REST API, SSE event stream, and static file server."""

from __future__ import annotations

import json
import mimetypes
import queue
import re
import urllib.parse
from email.parser import BytesParser
from email.policy import default as default_email_policy
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from . import __version__
from .config import ConfigStore, HistoryStore, WEB_DIR
from .dialogs import open_folder, pick_files, pick_folder
from .ffmpeg_service import (
    ALLOWED_PRESETS as FFMPEG_PRESETS,
    media_thumbnails,
    media_waveform,
    probe_media,
    register_media_path,
    resolve_registered_media,
    run_ffmpeg_job,
    save_upload_bytes,
)
from .jobs import EventBus, JobManager
from .tooling import (
    WINGET_PACKAGES,
    detect_all_tools,
    is_winget_available,
    resolve_executable,
    run_tool_install_job,
    tool_missing_error,
)
from .updates_service import UpdatesService
from .ytdlp_service import (
    ALLOWED_PRESETS as YTDLP_PRESETS,
    ToolMissingError,
    normalize_playlist_items,
    probe_url,
    run_download_job,
)

MAX_JSON_BODY = 2 * 1024 * 1024  # 2 MB
MAX_UPLOAD_BODY = 1024 * 1024 * 1024  # 1 GB

MIME_OVERRIDES = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
}

_JOB_ID_RE = re.compile(r"^/api/jobs/([^/]+)$")
_JOB_CANCEL_RE = re.compile(r"^/api/jobs/([^/]+)/cancel$")
_HISTORY_ID_RE = re.compile(r"^/api/history/([^/]+)$")


class AppContext:
    """Shared runtime state wired into the HTTP server."""

    def __init__(self) -> None:
        self.config = ConfigStore()
        self.history = HistoryStore()
        self.events = EventBus()
        self.jobs = JobManager(self.events, self.history, max_workers=3)
        self.updates = UpdatesService(self.config, self.events, self.jobs)

    def shutdown(self) -> None:
        self.jobs.shutdown()


def _parse_multipart_file(content_type: str, body: bytes) -> tuple[str, bytes]:
    raw_headers = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    msg = BytesParser(policy=default_email_policy).parsebytes(raw_headers + body)
    if not msg.is_multipart():
        raise ValueError("Invalid multipart/form-data payload.")
    for part in msg.iter_parts():
        disp = part.get("Content-Disposition", "")
        if "form-data" not in disp:
            continue
        name = part.get_param("name", header="Content-Disposition")
        filename = part.get_filename()
        if name == "file" or filename:
            payload = part.get_payload(decode=True)
            if payload is None:
                payload = b""
            return filename or "upload.bin", payload
    raise ValueError("No file field found in multipart upload.")


class MediaStudioHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"MediaStudio/{__version__}"

    @property
    def ctx(self) -> AppContext:
        return self.server.app_ctx  # type: ignore[attr-defined]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep console output clean; only log errors if needed
        return

    def _send_json(self, status: int, payload: Any) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _send_error_json(self, status: int, message: str, code: str | None = None, extra: dict[str, Any] | None = None) -> None:
        body: dict[str, Any] = {"error": message}
        if code:
            body["code"] = code
        if extra:
            body.update(extra)
        self._send_json(status, body)

    def _read_json(self) -> dict[str, Any]:
        length_hdr = self.headers.get("Content-Length")
        if not length_hdr:
            return {}
        try:
            length = int(length_hdr)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header.") from exc
        if length < 0 or length > MAX_JSON_BODY:
            raise ValueError("Request body is too large.")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("Request body must be valid JSON.") from exc
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object.")
        return data

    def _parsed_path(self) -> str:
        raw = urllib.parse.urlsplit(self.path).path
        return urllib.parse.unquote(raw)

    # ------------------------------------------------------------------
    # HTTP method dispatch
    # ------------------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802
        path = self._parsed_path()
        try:
            if path == "/api/health":
                self._send_json(HTTPStatus.OK, {"ok": True, "app": "media-studio", "version": __version__})
                return
            if path == "/api/config":
                self._send_json(HTTPStatus.OK, self.ctx.config.get())
                return
            if path == "/api/tools/status":
                self._send_json(HTTPStatus.OK, detect_all_tools(self.ctx.config))
                return
            if path == "/api/updates/check":
                qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                force_raw = (qs.get("force") or ["0"])[0].lower()
                force = force_raw in {"1", "true", "yes"}
                self._send_json(HTTPStatus.OK, self.ctx.updates.check_updates(force=force))
                return
            if path == "/api/jobs":
                self._send_json(HTTPStatus.OK, {"jobs": self.ctx.jobs.list_jobs()})
                return
            if path == "/api/history":
                self._send_json(HTTPStatus.OK, {"items": self.ctx.history.list()})
                return
            if path == "/api/events":
                self._handle_sse()
                return
            if path == "/api/ffmpeg/stream":
                self._handle_media_stream()
                return

            m_job = _JOB_ID_RE.match(path)
            if m_job:
                job = self.ctx.jobs.get_job(m_job.group(1))
                if not job:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "Job not found.", "NOT_FOUND")
                    return
                self._send_json(HTTPStatus.OK, {"job": job})
                return

            if path.startswith("/api/"):
                self._send_error_json(HTTPStatus.NOT_FOUND, f"Unknown API endpoint: {path}", "NOT_FOUND")
                return

            self._serve_static(path)
        except Exception as exc:
            self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(exc) or "Internal server error.")

    def do_PUT(self) -> None:  # noqa: N802
        path = self._parsed_path()
        try:
            if path == "/api/config":
                body = self._read_json()
                updated = self.ctx.config.update(body)
                self._send_json(HTTPStatus.OK, updated)
                return
            self._send_error_json(HTTPStatus.NOT_FOUND, f"Unknown API endpoint: {path}", "NOT_FOUND")
        except ValueError as exc:
            self._send_error_json(HTTPStatus.BAD_REQUEST, str(exc), "BAD_REQUEST")
        except Exception as exc:
            self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(exc) or "Internal server error.")

    def do_POST(self) -> None:  # noqa: N802
        path = self._parsed_path()
        try:
            if path == "/api/tools/refresh":
                self._send_json(HTTPStatus.OK, detect_all_tools(self.ctx.config))
                return

            if path == "/api/tools/install":
                self._handle_tools_install()
                return

            if path == "/api/updates/apply":
                body = self._read_json()
                raw_tools = body.get("tools")
                requested: list[str] | None
                if raw_tools is None:
                    requested = None
                elif isinstance(raw_tools, list):
                    requested = [str(t) for t in raw_tools]
                else:
                    raise ValueError("Field 'tools' must be a list of tool names.")
                status_code, payload = self.ctx.updates.apply_updates(requested)
                self._send_json(status_code, payload)
                return

            if path == "/api/updates/acknowledge":
                self._send_json(HTTPStatus.OK, self.ctx.updates.acknowledge())
                return

            if path == "/api/dialogs/folder":
                body = self._read_json()
                chosen = pick_folder(body.get("initial_dir") or self.ctx.config.get().get("output_dir"))
                self._send_json(HTTPStatus.OK, {"path": chosen})
                return

            if path == "/api/dialogs/files":
                body = self._read_json()
                multiple = bool(body.get("multiple", True))
                title = str(body.get("title") or "Select media file(s)")
                paths = pick_files(multiple=multiple, title=title)
                for picked in paths or []:
                    register_media_path(picked)
                self._send_json(HTTPStatus.OK, {"paths": paths})
                return

            if path == "/api/system/open-folder":
                body = self._read_json()
                target = str(body.get("path") or "").strip()
                if not target:
                    self._send_error_json(HTTPStatus.BAD_REQUEST, "Path is required.", "BAD_REQUEST")
                    return
                open_folder(target)
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            if path == "/api/ytdlp/probe":
                body = self._read_json()
                url = str(body.get("url") or "")
                allow_playlist = bool(body.get("allow_playlist", False))
                info = probe_url(url, self.ctx.config, allow_playlist=allow_playlist)
                self._send_json(HTTPStatus.OK, info)
                return

            if path == "/api/ytdlp/download":
                self._handle_ytdlp_download()
                return

            if path == "/api/ffmpeg/upload":
                self._handle_ffmpeg_upload()
                return

            if path == "/api/ffmpeg/probe":
                body = self._read_json()
                info = probe_media(str(body.get("path") or ""), self.ctx.config)
                self._send_json(HTTPStatus.OK, info)
                return

            if path == "/api/ffmpeg/waveform":
                body = self._read_json()
                result = media_waveform(str(body.get("path") or ""), self.ctx.config, int(body.get("bars") or 160))
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/api/ffmpeg/thumbnails":
                body = self._read_json()
                result = media_thumbnails(
                    str(body.get("path") or ""),
                    self.ctx.config,
                    int(body.get("count") or 12),
                    int(body.get("width") or 160),
                )
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/api/ffmpeg/run":
                self._handle_ffmpeg_run()
                return

            if path == "/api/jobs/clear-finished":
                self.ctx.jobs.clear_finished()
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            if path == "/api/jobs/start-queue":
                started = self.ctx.jobs.start_queue()
                self._send_json(HTTPStatus.OK, {"started": started, "count": len(started)})
                return

            m_cancel = _JOB_CANCEL_RE.match(path)
            if m_cancel:
                job = self.ctx.jobs.cancel_job(m_cancel.group(1))
                if not job:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "Job not found.", "NOT_FOUND")
                    return
                self._send_json(HTTPStatus.OK, {"job": job})
                return

            self._send_error_json(HTTPStatus.NOT_FOUND, f"Unknown API endpoint: {path}", "NOT_FOUND")
        except ToolMissingError as exc:
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, exc.payload)
        except FileNotFoundError as exc:
            self._send_error_json(HTTPStatus.NOT_FOUND, str(exc), "NOT_FOUND")
        except ValueError as exc:
            self._send_error_json(HTTPStatus.BAD_REQUEST, str(exc), "BAD_REQUEST")
        except Exception as exc:
            self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(exc) or "Internal server error.")

    def do_DELETE(self) -> None:  # noqa: N802
        path = self._parsed_path()
        try:
            if path == "/api/history":
                self.ctx.history.clear()
                self.ctx.events.publish("history_update", {"count": 0})
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            m_hist = _HISTORY_ID_RE.match(path)
            if m_hist:
                deleted = self.ctx.history.delete(m_hist.group(1))
                if not deleted:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "History item not found.", "NOT_FOUND")
                    return
                self.ctx.events.publish("history_update", {"count": self.ctx.history.count()})
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            m_job = _JOB_ID_RE.match(path)
            if m_job:
                ok, reason = self.ctx.jobs.delete_job(m_job.group(1))
                if not ok:
                    if reason == "ACTIVE":
                        self._send_error_json(
                            HTTPStatus.CONFLICT,
                            "Cannot delete an active job. Cancel it first.",
                            "JOB_ACTIVE",
                        )
                    else:
                        self._send_error_json(HTTPStatus.NOT_FOUND, "Job not found.", "NOT_FOUND")
                    return
                self._send_json(HTTPStatus.OK, {"ok": True})
                return

            self._send_error_json(HTTPStatus.NOT_FOUND, f"Unknown API endpoint: {path}", "NOT_FOUND")
        except Exception as exc:
            self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, str(exc) or "Internal server error.")

    # ------------------------------------------------------------------
    # Specialized handlers
    # ------------------------------------------------------------------

    def _handle_tools_install(self) -> None:
        body = self._read_json()
        raw_tool = str(body.get("tool") or "").strip().lower()
        if raw_tool == "ytdlp":
            raw_tool = "yt-dlp"
        if raw_tool not in WINGET_PACKAGES:
            raise ValueError("Invalid tool name. Supported values: 'ffmpeg', 'yt-dlp'.")

        pkg = WINGET_PACKAGES[raw_tool]
        if not is_winget_available():
            self._send_error_json(
                HTTPStatus.SERVICE_UNAVAILABLE,
                f"winget is not available on this system. Download {pkg['label']} manually from {pkg['download_url']}",
                "WINGET_MISSING",
                {"download_url": pkg["download_url"], "tool": raw_tool},
            )
            return

        job = self.ctx.jobs.submit(
            tool="system",
            kind="install",
            title=f"Install {pkg['label']}",
            output_dir="",
            meta={"tool": raw_tool, "package_id": pkg["id"]},
            runner=lambda ctx, t=raw_tool: run_tool_install_job(ctx, t, self.ctx.config, self.ctx.events),
        )
        self._send_json(HTTPStatus.ACCEPTED, {"job": job})

    def _handle_ytdlp_download(self) -> None:
        if not resolve_executable("ytdlp", self.ctx.config):
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, tool_missing_error("ytdlp"))
            return

        body = self._read_json()
        raw_urls = body.get("urls")
        if isinstance(raw_urls, str):
            urls = [u.strip() for u in raw_urls.splitlines() if u.strip()]
        elif isinstance(raw_urls, list):
            urls = [str(u).strip() for u in raw_urls if str(u).strip()]
        else:
            single = str(body.get("url") or "").strip()
            urls = [single] if single else []

        if not urls:
            raise ValueError("Provide at least one URL to download.")

        preset = str(body.get("preset") or "best_mp4").strip()
        if preset not in YTDLP_PRESETS:
            raise ValueError(f"Unsupported preset: {preset}")

        if preset in {"audio_mp3", "audio_m4a", "audio_flac"} and not resolve_executable("ffmpeg", self.ctx.config):
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, tool_missing_error("ffmpeg"))
            return

        format_id = str(body.get("format_id") or "").strip()
        custom_format = str(body.get("custom_format") or "").strip()
        subtitles = bool(body.get("subtitles", False))
        subtitle_langs = str(body.get("subtitle_langs") or "en").strip()
        embed_subs = bool(body.get("embed_subs", False))
        allow_playlist = bool(body.get("allow_playlist", False))
        playlist_items = normalize_playlist_items(body.get("playlist_items"))
        start_immediately = bool(body.get("start_immediately", True))
        output_dir = self.ctx.config.resolve_output_dir(body.get("output_dir"))

        raw_post = body.get("post_convert")
        pc_preset = ""
        pc_options: dict[str, Any] = {}
        if isinstance(raw_post, dict):
            cand = str(raw_post.get("preset") or "").strip().lower()
            if cand and cand != "none":
                if cand not in FFMPEG_PRESETS or cand == "merge":
                    raise ValueError(f"Unsupported post-download edit preset: {cand}")
                if not resolve_executable("ffmpeg", self.ctx.config):
                    self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, tool_missing_error("ffmpeg"))
                    return
                pc_preset = cand
                raw_opts = raw_post.get("options")
                pc_options = dict(raw_opts) if isinstance(raw_opts, dict) else {}

        raw_hints = body.get("hints") if isinstance(body.get("hints"), dict) else {}

        def _hints_for(u: str) -> dict[str, str]:
            h = raw_hints.get(u)
            if not isinstance(h, dict):
                return {}
            thumb = str(h.get("thumbnail") or "")
            return {
                "thumbnail": thumb if re.match(r"^https?://", thumb, re.IGNORECASE) else "",
                "title": str(h.get("title") or "")[:300],
            }

        def _make_runner(u: str, hn: dict[str, str]):
            def _runner(ctx) -> str:
                downloaded = run_download_job(
                    ctx,
                    self.ctx.config,
                    url=u,
                    preset=preset,
                    format_id=format_id,
                    custom_format=custom_format,
                    subtitles=subtitles,
                    subtitle_langs=subtitle_langs,
                    embed_subs=embed_subs,
                    allow_playlist=allow_playlist,
                    playlist_items=playlist_items or None,
                    output_dir=output_dir,
                    hints=hn,
                )
                if not pc_preset or ctx.is_cancelled():
                    return downloaded
                dl_path = Path(downloaded) if downloaded else None
                if not dl_path or not dl_path.is_file():
                    ctx.log(f"Skipping post-download edit ({pc_preset}): downloaded item is not a single file.")
                    return downloaded
                ctx.log(f"Starting post-download edit ({pc_preset}) on {dl_path.name}...")
                ctx.update(progress=0.0, speed="", eta="", meta_patch={"stage": "converting"})
                return run_ffmpeg_job(
                    ctx,
                    self.ctx.config,
                    preset=pc_preset,
                    inputs=[str(dl_path)],
                    output_dir=output_dir,
                    output_name="",
                    options=pc_options,
                )

            return _runner

        created: list[dict[str, Any]] = []
        for url in urls:
            if not re.match(r"^https?://", url, re.IGNORECASE):
                raise ValueError(f"Invalid URL (must start with http:// or https://): {url}")
            job_meta: dict[str, Any] = {"url": url, "preset": preset}
            if pc_preset:
                job_meta["post_convert"] = pc_preset
            job = self.ctx.jobs.submit(
                tool="ytdlp",
                kind="download",
                title=url,
                output_dir=str(output_dir),
                meta=job_meta,
                start_immediately=start_immediately,
                runner=_make_runner(url, _hints_for(url)),
            )
            created.append(job)

        self._send_json(HTTPStatus.CREATED, {"jobs": created})

    def _handle_media_stream(self) -> None:
        """Serve a picked/uploaded media file with HTTP Range support for the trim preview player."""
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        target = resolve_registered_media((query.get("path") or [""])[0])
        if target is None:
            self._send_error_json(HTTPStatus.NOT_FOUND, "Media file not available for preview.", "NOT_FOUND")
            return

        size = target.stat().st_size
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        start, end = 0, size - 1
        status = HTTPStatus.OK
        range_hdr = self.headers.get("Range", "")
        m_range = re.match(r"^bytes=(\d*)-(\d*)$", range_hdr.strip())
        if m_range and size > 0:
            g_start, g_end = m_range.groups()
            if g_start == "" and g_end == "":
                m_range = None
            else:
                if g_start == "":  # suffix range: last N bytes
                    start = max(0, size - int(g_end))
                else:
                    start = int(g_start)
                    if g_end:
                        end = min(int(g_end), size - 1)
                if start > end or start >= size:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = HTTPStatus.PARTIAL_CONTENT

        length = end - start + 1 if size > 0 else 0
        try:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", "no-store")
            if status == HTTPStatus.PARTIAL_CONTENT:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            with target.open("rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(256 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # Browsers routinely abort range requests while seeking.
            self.close_connection = True

    def _handle_ffmpeg_upload(self) -> None:
        length_hdr = self.headers.get("Content-Length")
        if not length_hdr:
            raise ValueError("Missing Content-Length header.")
        length = int(length_hdr)
        if length <= 0:
            raise ValueError("Uploaded file is empty.")
        if length > MAX_UPLOAD_BODY:
            raise ValueError("Uploaded file exceeds the 1 GB limit.")

        content_type = self.headers.get("Content-Type", "")
        raw_body = self.rfile.read(length)
        if "multipart/form-data" in content_type.lower():
            filename, data = _parse_multipart_file(content_type, raw_body)
        else:
            x_name = self.headers.get("X-Filename") or "upload.bin"
            filename = urllib.parse.unquote(x_name)
            data = raw_body

        if not data:
            raise ValueError("Uploaded file is empty.")
        saved = save_upload_bytes(filename, data)
        self._send_json(HTTPStatus.CREATED, saved)

    def _handle_ffmpeg_run(self) -> None:
        if not resolve_executable("ffmpeg", self.ctx.config):
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, tool_missing_error("ffmpeg"))
            return

        body = self._read_json()
        preset = str(body.get("preset") or "").strip()
        if preset not in FFMPEG_PRESETS:
            raise ValueError(f"Unsupported FFmpeg preset: {preset}")

        raw_inputs = body.get("inputs")
        if not isinstance(raw_inputs, list) or not raw_inputs:
            raise ValueError("At least one input file is required.")
        inputs = [str(p).strip() for p in raw_inputs if str(p).strip()]
        if not inputs:
            raise ValueError("At least one input file is required.")
        if preset == "merge" and len(inputs) < 2:
            raise ValueError("Merge requires at least 2 input files.")
        for inp in inputs:
            if not Path(inp).expanduser().is_file():
                raise FileNotFoundError(f"Input file not found: {inp}")

        output_dir = self.ctx.config.resolve_output_dir(body.get("output_dir"))
        output_name = str(body.get("output_name") or "").strip()
        options = body.get("options") if isinstance(body.get("options"), dict) else {}

        start_immediately = bool(body.get("start_immediately", True))
        primary_name = Path(inputs[0]).name
        title = f"{preset}: {primary_name}" if preset != "merge" else f"merge: {len(inputs)} files"

        job = self.ctx.jobs.submit(
            tool="ffmpeg",
            kind=preset,
            title=title,
            output_dir=str(output_dir),
            meta={"preset": preset, "inputs": inputs},
            start_immediately=start_immediately,
            runner=lambda ctx: run_ffmpeg_job(
                ctx,
                self.ctx.config,
                preset=preset,
                inputs=inputs,
                output_dir=output_dir,
                output_name=output_name,
                options=options,
            ),
        )
        self._send_json(HTTPStatus.CREATED, {"job": job})

    def _handle_sse(self) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        self.close_connection = True

        sub = self.ctx.events.subscribe()
        try:
            self.wfile.write(b": connected\n\n")
            self.wfile.flush()
            while True:
                try:
                    event_type, payload = sub.get(timeout=15.0)
                    data = json.dumps(payload, ensure_ascii=False)
                    chunk = f"event: {event_type}\ndata: {data}\n\n".encode("utf-8")
                except queue.Empty:
                    chunk = b": keepalive\n\n"
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            self.ctx.events.unsubscribe(sub)

    def _serve_static(self, req_path: str) -> None:
        web_root = WEB_DIR.resolve()
        if not web_root.is_dir():
            self._send_error_json(HTTPStatus.NOT_FOUND, "Frontend directory web/ not found.", "NOT_FOUND")
            return

        rel = req_path.lstrip("/")
        if not rel:
            rel = "index.html"

        # Normalize and strictly prevent path traversal
        candidate = (web_root / rel).resolve()
        if candidate != web_root and web_root not in candidate.parents:
            self._send_error_json(HTTPStatus.FORBIDDEN, "Forbidden path.", "FORBIDDEN")
            return
        if candidate.is_dir():
            candidate = (candidate / "index.html").resolve()
            if web_root not in candidate.parents:
                self._send_error_json(HTTPStatus.FORBIDDEN, "Forbidden path.", "FORBIDDEN")
                return

        if not candidate.is_file():
            self._send_error_json(HTTPStatus.NOT_FOUND, "File not found.", "NOT_FOUND")
            return

        ext = candidate.suffix.lower()
        content_type = MIME_OVERRIDES.get(ext)
        if not content_type:
            guessed, _ = mimetypes.guess_type(str(candidate))
            content_type = guessed or "application/octet-stream"

        data = candidate.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


class MediaStudioServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], app_ctx: AppContext) -> None:
        self.app_ctx = app_ctx
        super().__init__(server_address, MediaStudioHandler)
