"""yt-dlp metadata probing and download execution service."""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
from pathlib import Path
from typing import Any

from .config import ConfigStore
from .jobs import JobCancelledError, JobContext
from .tooling import resolve_executable, tool_missing_error

CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_PROGRESS_RE = re.compile(
    r"\[download\]\s+(?P<pct>\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*[\d\.]+\w+)?(?:\s+at\s+(?P<speed>\S+))?(?:\s+ETA\s+(?P<eta>\S+))?"
)
_DEST_RE = re.compile(r"\[download\]\s+Destination:\s+(?P<path>.+)")
_ALREADY_RE = re.compile(r"\[download\]\s+(?P<path>.+?)\s+has already been downloaded")
_MERGER_RE = re.compile(r'\[Merger\]\s+Merging formats into\s+"(?P<path>.+)"')
_EXTRACT_RE = re.compile(r"\[ExtractAudio\]\s+Destination:\s+(?P<path>.+)")

ALLOWED_PRESETS = {"best_mp4", "1080p", "720p", "480p", "audio_mp3", "audio_m4a", "audio_flac", "custom"}
_HEIGHT_PRESETS = {"1080p": 1080, "720p": 720, "480p": 480}


class ToolMissingError(RuntimeError):
    def __init__(self, payload: dict[str, str]) -> None:
        super().__init__(payload["error"])
        self.payload = payload


def _format_duration(seconds: float | int | None) -> str:
    if seconds is None:
        return ""
    try:
        total = int(round(float(seconds)))
    except (TypeError, ValueError):
        return ""
    if total < 0:
        return ""
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def _clean_formats(raw_formats: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    if not raw_formats:
        return []
    cleaned: list[dict[str, Any]] = []
    for fmt in raw_formats:
        if not isinstance(fmt, dict):
            continue
        fmt_id = str(fmt.get("format_id") or "")
        if not fmt_id:
            continue
        vcodec = fmt.get("vcodec") or "none"
        acodec = fmt.get("acodec") or "none"
        if vcodec == "none" and acodec == "none":
            continue
        height = fmt.get("height")
        width = fmt.get("width")
        resolution = fmt.get("resolution") or ""
        if not resolution and width and height:
            resolution = f"{width}x{height}"
        elif not resolution and vcodec == "none":
            resolution = "audio only"
        filesize = fmt.get("filesize") or fmt.get("filesize_approx")
        note = fmt.get("format_note") or (f"{height}p" if height else "")
        cleaned.append(
            {
                "format_id": fmt_id,
                "ext": fmt.get("ext") or "",
                "resolution": resolution,
                "height": int(height) if isinstance(height, (int, float)) else None,
                "fps": int(round(fmt["fps"])) if isinstance(fmt.get("fps"), (int, float)) else None,
                "vcodec": vcodec,
                "acodec": acodec,
                "filesize": int(filesize) if isinstance(filesize, (int, float)) else None,
                "note": str(note),
            }
        )
    # Sort: video formats by height desc, then audio-only
    cleaned.sort(
        key=lambda f: (
            0 if f["vcodec"] != "none" else 1,
            -(f["height"] or 0),
            -(f["fps"] or 0),
            -(f["filesize"] or 0),
        )
    )
    return cleaned


def probe_url(url: str, config_store: ConfigStore, allow_playlist: bool = False) -> dict[str, Any]:
    clean_url = (url or "").strip()
    if not clean_url:
        raise ValueError("URL is required.")
    if not re.match(r"^https?://", clean_url, re.IGNORECASE):
        raise ValueError("URL must start with http:// or https://")

    ytdlp = resolve_executable("ytdlp", config_store)
    if not ytdlp:
        raise ToolMissingError(tool_missing_error("ytdlp"))

    cmd = [ytdlp, "--dump-single-json", "--no-warnings"]
    if allow_playlist:
        cmd.append("--flat-playlist")
    else:
        cmd.append("--no-playlist")
    cmd.append(clean_url)

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=45,
            shell=False,
            creationflags=CREATION_FLAGS,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("Timed out fetching video info from yt-dlp.") from exc

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "yt-dlp failed to fetch info.").strip()
        raise RuntimeError(err.splitlines()[-1][:500] if err else "yt-dlp probe failed.")

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Could not parse JSON output from yt-dlp.") from exc

    is_playlist = data.get("_type") == "playlist" or isinstance(data.get("entries"), list)
    entries = data.get("entries") if is_playlist else None
    entry_count = len(entries) if isinstance(entries, list) else 1

    # Extract thumbnail safely
    thumbnail = data.get("thumbnail") or ""
    if not thumbnail and isinstance(entries, list) and entries:
        thumbnail = _extract_entry_thumbnail(entries[0] or {})

    subs_dict = data.get("subtitles") or {}
    sub_langs = sorted([str(k) for k in subs_dict.keys()]) if isinstance(subs_dict, dict) else []

    duration = data.get("duration")
    result: dict[str, Any] = {
        "url": clean_url,
        "id": str(data.get("id") or ""),
        "title": str(data.get("title") or clean_url),
        "uploader": str(data.get("uploader") or data.get("channel") or ""),
        "duration": duration,
        "duration_string": str(data.get("duration_string") or _format_duration(duration)),
        "thumbnail": str(thumbnail),
        "is_playlist": bool(is_playlist),
        "entry_count": int(entry_count),
        "formats": _clean_formats(data.get("formats")),
        "subtitles": sub_langs,
    }
    if is_playlist and isinstance(entries, list):
        result["entries"] = _clean_playlist_entries(entries, clean_url)
    return result


def _extract_entry_thumbnail(entry: dict[str, Any]) -> str:
    thumbs = entry.get("thumbnails")
    if isinstance(thumbs, list) and thumbs:
        for item in reversed(thumbs):
            if isinstance(item, dict) and item.get("url"):
                return str(item["url"])
    return str(entry.get("thumbnail") or "")


def _clean_playlist_entries(entries: list[Any], parent_url: str) -> list[dict[str, Any]]:
    is_yt = bool(re.search(r"(youtube\.com|youtu\.be)", parent_url, re.IGNORECASE))
    cleaned: list[dict[str, Any]] = []
    for idx, raw in enumerate(entries, start=1):
        if not isinstance(raw, dict):
            continue
        entry_id = str(raw.get("id") or "")
        raw_url = str(raw.get("url") or raw.get("webpage_url") or "").strip()
        if raw_url and re.match(r"^https?://", raw_url, re.IGNORECASE):
            entry_url = raw_url
        elif entry_id and is_yt:
            entry_url = f"https://www.youtube.com/watch?v={entry_id}"
        else:
            entry_url = str(raw.get("webpage_url") or "")
        cleaned.append(
            {
                "index": idx,
                "id": entry_id,
                "title": str(raw.get("title") or entry_url or f"Track {idx}"),
                "url": entry_url,
                "duration": raw.get("duration"),
                "uploader": str(raw.get("uploader") or raw.get("channel") or ""),
                "thumbnail": _extract_entry_thumbnail(raw),
            }
        )
    return cleaned


def normalize_playlist_items(playlist_items: str | list[int] | None) -> str:
    """Validate and normalize playlist item indices into a sorted, deduped '1,3,5' string."""
    if playlist_items is None:
        return ""
    tokens: list[Any]
    if isinstance(playlist_items, str):
        stripped = playlist_items.strip()
        if not stripped:
            return ""
        tokens = [t.strip() for t in stripped.split(",") if t.strip()]
    elif isinstance(playlist_items, list):
        tokens = playlist_items
    else:
        raise ValueError("playlist_items must be a list of positive integers or a comma-separated string.")

    indices: set[int] = set()
    for tok in tokens:
        if isinstance(tok, bool):
            raise ValueError(f"Invalid playlist item index: {tok}")
        try:
            val = int(tok)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Invalid playlist item index: {tok}") from exc
        if val < 1:
            raise ValueError(f"Playlist item index must be >= 1: {val}")
        indices.add(val)
    return ",".join(str(i) for i in sorted(indices))


def _build_download_args(
    *,
    ytdlp: str,
    ffmpeg: str | None,
    url: str,
    preset: str,
    format_id: str,
    custom_format: str,
    subtitles: bool,
    subtitle_langs: str,
    embed_subs: bool,
    allow_playlist: bool,
    playlist_items: str | list[int] | None = None,
    output_dir: Path,
) -> tuple[list[str], str | None]:
    warning: str | None = None
    cmd = [
        ytdlp,
        "--newline",
        "--no-warnings",
        "--progress",
        "--windows-filenames",
        "-P",
        str(output_dir),
    ]

    if allow_playlist:
        cmd.extend(["-o", "%(playlist_index)02d - %(title)s [%(id)s].%(ext)s"])
        cmd.append("--yes-playlist")
        items_expr = normalize_playlist_items(playlist_items)
        if items_expr:
            cmd.extend(["--playlist-items", items_expr])
    else:
        cmd.extend(["-o", "%(title)s [%(id)s].%(ext)s"])
        cmd.append("--no-playlist")

    if ffmpeg:
        cmd.extend(["--ffmpeg-location", str(Path(ffmpeg).parent)])

    if preset == "best_mp4":
        if ffmpeg:
            cmd.extend(
                [
                    "-f",
                    "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b",
                    "--merge-output-format",
                    "mp4",
                ]
            )
        else:
            warning = "FFmpeg not found: falling back to best single-file MP4 (no stream merging)."
            cmd.extend(["-f", "b[ext=mp4]/b"])
    elif preset in _HEIGHT_PRESETS:
        max_h = _HEIGHT_PRESETS[preset]
        if ffmpeg:
            cmd.extend(
                [
                    "-f",
                    f"bv*[height<={max_h}][ext=mp4]+ba[ext=m4a]/b[height<={max_h}][ext=mp4]/bv*[height<={max_h}]+ba/b[height<={max_h}]/b",
                    "--merge-output-format",
                    "mp4",
                ]
            )
        else:
            warning = f"FFmpeg not found: selecting best single-file video up to {max_h}p."
            cmd.extend(["-f", f"b[height<={max_h}][ext=mp4]/b[height<={max_h}]/b"])
    elif preset in {"audio_mp3", "audio_m4a", "audio_flac"}:
        if not ffmpeg:
            raise ToolMissingError(tool_missing_error("ffmpeg"))
        audio_ext = preset.split("_", 1)[1]
        cmd.extend(["-f", "bestaudio/best", "-x", "--audio-format", audio_ext])
        if audio_ext == "mp3":
            cmd.extend(["--audio-quality", "0"])
    elif preset == "custom":
        fmt_expr = (custom_format or format_id or "").strip()
        if fmt_expr:
            cmd.extend(["-f", fmt_expr])
        else:
            cmd.extend(["-f", "b[ext=mp4]/b" if not ffmpeg else "bv*+ba/b"])
    else:
        raise ValueError(f"Unsupported preset: {preset}")

    # Always embed the video's thumbnail as cover art (converted to JPG so every container accepts it).
    if ffmpeg:
        cmd.extend(["--embed-thumbnail", "--convert-thumbnails", "jpg"])
    else:
        warning = (warning + " " if warning else "") + "FFmpeg not found: thumbnail cannot be embedded."

    if subtitles:
        langs = (subtitle_langs or "en").strip()
        cmd.extend(["--write-subs", "--write-auto-subs", "--sub-langs", langs])
        if embed_subs and ffmpeg:
            cmd.append("--embed-subs")
        elif embed_subs and not ffmpeg:
            warning = (warning + " " if warning else "") + "FFmpeg not found: subtitles will be saved as separate files."

    cmd.append(url)
    return cmd, warning


def run_download_job(
    ctx: JobContext,
    config_store: ConfigStore,
    *,
    url: str,
    preset: str = "best_mp4",
    format_id: str = "",
    custom_format: str = "",
    subtitles: bool = False,
    subtitle_langs: str = "en",
    embed_subs: bool = False,
    allow_playlist: bool = False,
    playlist_items: str | list[int] | None = None,
    output_dir: Path,
    hints: dict[str, str] | None = None,
) -> str | None:
    ctx.raise_if_cancelled()

    ytdlp = resolve_executable("ytdlp", config_store)
    if not ytdlp:
        raise ToolMissingError(tool_missing_error("ytdlp"))
    ffmpeg = resolve_executable("ffmpeg", config_store)

    cmd, warning = _build_download_args(
        ytdlp=ytdlp,
        ffmpeg=ffmpeg,
        url=url,
        preset=preset,
        format_id=format_id,
        custom_format=custom_format,
        subtitles=subtitles,
        subtitle_langs=subtitle_langs,
        embed_subs=embed_subs,
        allow_playlist=allow_playlist,
        playlist_items=playlist_items,
        output_dir=output_dir,
    )

    if warning:
        ctx.log(f"[warning] {warning}")
    ctx.log(f"Starting yt-dlp download: {url}")

    # Thumbnail + real title for the UI (queue page and downloads tray).
    hints = hints or {}
    if hints.get("thumbnail") or hints.get("title"):
        ctx.update(
            title=hints.get("title") or None,
            meta_patch={"thumbnail": hints.get("thumbnail", "")},
            force_emit=True,
        )
    else:
        def _fetch_hints() -> None:
            try:
                info = probe_url(url, config_store, allow_playlist=allow_playlist)
                ctx.update(
                    title=info.get("title") or None,
                    meta_patch={"thumbnail": info.get("thumbnail") or ""},
                    force_emit=True,
                )
            except Exception:
                pass

        threading.Thread(target=_fetch_hints, name="ytdlp-hints", daemon=True).start()

    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        shell=False,
        env=env,
        creationflags=CREATION_FLAGS,
    )
    ctx.set_process(proc)

    output_path = ""
    last_error_line = ""

    assert proc.stdout is not None
    for raw_line in proc.stdout:
        if ctx.cancelled:
            break
        line = raw_line.strip()
        if not line:
            continue
        ctx.log(line)

        if line.startswith("ERROR:"):
            last_error_line = line

        m = _PROGRESS_RE.search(line)
        if m:
            try:
                pct = float(m.group("pct"))
            except ValueError:
                pct = None
            ctx.update(
                progress=pct,
                speed=m.group("speed") or "",
                eta=m.group("eta") or "",
            )
            continue

        m = _MERGER_RE.search(line) or _EXTRACT_RE.search(line) or _DEST_RE.search(line) or _ALREADY_RE.search(line)
        if m:
            candidate = m.group("path").strip().strip('"')
            if candidate:
                output_path = candidate
                ctx.update(output_path=output_path, force_emit=False)

    rc = proc.wait()
    ctx.set_process(None)
    if ctx.cancelled:
        raise JobCancelledError("Download cancelled.")
    if rc != 0:
        raise RuntimeError(last_error_line or f"yt-dlp exited with code {rc}.")

    return output_path or None
