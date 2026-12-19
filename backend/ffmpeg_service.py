"""FFmpeg & ffprobe inspection, preset command builder, and progress runner."""

from __future__ import annotations

import base64
import math
import os
import re
import subprocess
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from .config import ConfigStore, UPLOADS_DIR
from .jobs import JobCancelledError, JobContext
from .tooling import resolve_executable, tool_missing_error
from .ytdlp_service import ToolMissingError

CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)

CONVERT_FORMATS = {"mp4", "mkv", "webm", "mov", "mp3", "wav", "aac", "flac"}
AUDIO_FORMATS = {"mp3", "m4a", "wav", "flac", "aac"}
ALLOWED_PRESETS = {"convert", "trim", "compress", "extract_audio", "mute", "gif", "merge"}
ALLOWED_RESOLUTIONS = {"keep", "1080", "720", "480", "360"}

_TIME_RE = re.compile(r"out_time_us=(?P<us>\d+)")
_TIME_STR_RE = re.compile(r"time=(?P<h>\d+):(?P<m>\d+):(?P<s>\d+(?:\.\d+)?)")
_SPEED_RE = re.compile(r"speed=\s*(?P<speed>\S+)")


def sanitize_filename(name: str) -> str:
    base = Path(name or "upload.bin").name
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", base).strip(" .")
    if not cleaned:
        cleaned = "upload.bin"
    # Keep filename reasonable length while preserving extension
    if len(cleaned) > 120:
        stem = Path(cleaned).stem[:100]
        suffix = Path(cleaned).suffix[:16]
        cleaned = f"{stem}{suffix}"
    return cleaned


# Files the user explicitly picked/uploaded; only these may be streamed to the in-app trim preview.
_MEDIA_LOCK = threading.Lock()
_REGISTERED_MEDIA: set[str] = set()


def register_media_path(path_str: str) -> None:
    try:
        resolved = str(Path(path_str).expanduser().resolve())
    except (OSError, ValueError):
        return
    with _MEDIA_LOCK:
        _REGISTERED_MEDIA.add(resolved)


def resolve_registered_media(path_str: str) -> Path | None:
    """Return the resolved path only if it was picked/uploaded in this session and still exists."""
    try:
        resolved = Path(path_str).expanduser().resolve()
    except (OSError, ValueError):
        return None
    with _MEDIA_LOCK:
        known = str(resolved) in _REGISTERED_MEDIA
    return resolved if known and resolved.is_file() else None


def save_upload_bytes(filename: str, content: bytes) -> dict[str, Any]:
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    safe_name = sanitize_filename(filename)
    target = (UPLOADS_DIR / f"{uuid.uuid4().hex[:10]}_{safe_name}").resolve()
    uploads_root = UPLOADS_DIR.resolve()
    if uploads_root not in target.parents:
        raise ValueError("Invalid upload filename.")
    target.write_bytes(content)
    register_media_path(str(target))
    return {"path": str(target), "name": safe_name, "size": len(content)}


def _parse_fps(rate: str | None) -> str | None:
    if not rate or rate in {"0/0", "N/A"}:
        return None
    if "/" in rate:
        num_s, den_s = rate.split("/", 1)
        try:
            num, den = float(num_s), float(den_s)
            if den > 0:
                val = num / den
                return f"{val:.2f}".rstrip("0").rstrip(".")
        except ValueError:
            return None
    return rate


def _format_duration_precise(seconds: float | None) -> str:
    if seconds is None or seconds < 0:
        return ""
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h >= 1:
        return f"{int(h):02d}:{int(m):02d}:{s:05.2f}"
    return f"{int(m):02d}:{s:05.2f}"


def _parse_time_seconds(value: Any) -> float | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    if re.fullmatch(r"\d+(?:\.\d+)?", text):
        return float(text)
    parts = text.split(":")
    if len(parts) not in (2, 3):
        raise ValueError(f"Invalid time value '{text}'. Use HH:MM:SS or seconds.")
    try:
        nums = [float(p) for p in parts]
    except ValueError as exc:
        raise ValueError(f"Invalid time value '{text}'.") from exc
    if len(nums) == 2:
        return nums[0] * 60 + nums[1]
    return nums[0] * 3600 + nums[1] * 60 + nums[2]


def probe_media(path_str: str, config_store: ConfigStore) -> dict[str, Any]:
    if not path_str or not isinstance(path_str, str):
        raise ValueError("File path is required.")
    path = Path(path_str).expanduser()
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path_str}")

    ffprobe = resolve_executable("ffprobe", config_store)
    if not ffprobe:
        raise ToolMissingError(tool_missing_error("ffprobe"))

    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            shell=False,
            creationflags=CREATION_FLAGS,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("ffprobe timed out inspecting media file.") from exc

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "ffprobe failed.").strip()
        raise RuntimeError(err[:400])

    import json

    try:
        raw = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Could not parse ffprobe JSON output.") from exc

    fmt = raw.get("format") or {}
    duration_val: float | None = None
    if fmt.get("duration") not in (None, "N/A"):
        try:
            duration_val = float(fmt["duration"])
        except (TypeError, ValueError):
            duration_val = None

    size_val: int | None = None
    if fmt.get("size") not in (None, "N/A"):
        try:
            size_val = int(fmt["size"])
        except (TypeError, ValueError):
            size_val = None
    if size_val is None:
        try:
            size_val = path.stat().st_size
        except OSError:
            pass

    bit_rate_val: int | None = None
    if fmt.get("bit_rate") not in (None, "N/A"):
        try:
            bit_rate_val = int(fmt["bit_rate"])
        except (TypeError, ValueError):
            bit_rate_val = None

    streams: list[dict[str, Any]] = []
    for st in raw.get("streams") or []:
        if not isinstance(st, dict):
            continue
        br: int | None = None
        if st.get("bit_rate") not in (None, "N/A"):
            try:
                br = int(st["bit_rate"])
            except (TypeError, ValueError):
                br = None
        streams.append(
            {
                "index": st.get("index"),
                "codec_type": st.get("codec_type"),
                "codec_name": st.get("codec_name"),
                "width": st.get("width"),
                "height": st.get("height"),
                "fps": _parse_fps(st.get("avg_frame_rate") or st.get("r_frame_rate")),
                "sample_rate": st.get("sample_rate"),
                "channels": st.get("channels"),
                "bit_rate": br,
                "attached_pic": bool((st.get("disposition") or {}).get("attached_pic")),
            }
        )

    return {
        "path": str(path),
        "filename": path.name,
        "format_name": str(fmt.get("format_name") or ""),
        "duration": duration_val,
        "duration_string": _format_duration_precise(duration_val),
        "size": size_val,
        "bit_rate": bit_rate_val,
        "streams": streams,
    }


def media_waveform(path_str: str, config_store: ConfigStore, bars: int = 160) -> dict[str, Any]:
    """Peak amplitude (0..1) per bar for the first audio stream, computed by ffmpeg itself."""
    path = Path(path_str).expanduser()
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path_str}")
    ffmpeg = resolve_executable("ffmpeg", config_store)
    if not ffmpeg:
        raise ToolMissingError(tool_missing_error("ffmpeg"))

    bars = max(16, min(400, int(bars)))
    duration = _probe_duration_quiet(str(path), config_store)
    if not duration or duration <= 0:
        return {"peaks": [], "duration": None}

    rate = 8000
    per_bar = max(1, int(math.ceil(duration * rate / bars)))
    cmd = [
        ffmpeg, "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0",
        "-af",
        f"aresample={rate},asetnsamples=n={per_bar}:p=0,astats=metadata=1:reset=1,"
        "ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-",
        "-f", "null", "-",
    ]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=180, shell=False, creationflags=CREATION_FLAGS,
        )
    except subprocess.TimeoutExpired:
        return {"peaks": [], "duration": duration}

    levels: list[float] = []
    for line in proc.stdout.splitlines():
        if "Peak_level=" not in line:
            continue
        raw = line.split("=", 1)[1].strip()
        try:
            db = float(raw)
        except ValueError:
            db = float("-inf")
        levels.append(0.0 if math.isinf(db) or math.isnan(db) else min(1.0, 10 ** (db / 20.0)))

    if not levels:  # no audio stream (or decode failure)
        return {"peaks": [], "duration": duration}

    # Fold to exactly `bars` entries (ffmpeg may emit one extra short tail frame).
    folded = [0.0] * bars
    for i, v in enumerate(levels):
        idx = min(bars - 1, int(i * bars / len(levels)))
        folded[idx] = max(folded[idx], v)
    # Normalise against the 98th percentile so one encoder-start spike doesn't flatten the rest.
    top = sorted(folded)[min(bars - 1, int(bars * 0.98))] or max(folded) or 1.0
    return {"peaks": [round(min(1.0, v / top), 4) for v in folded], "duration": duration}


def _grab_frame(ffmpeg: str, path: Path, at: float, width: int) -> str | None:
    cmd = [
        ffmpeg, "-v", "error", "-nostdin", "-ss", f"{at:.3f}", "-i", str(path),
        "-frames:v", "1", "-an", "-vf", f"scale={width}:-2",
        "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "6", "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=30, shell=False, creationflags=CREATION_FLAGS)
    except subprocess.TimeoutExpired:
        return None
    if proc.returncode != 0 or not proc.stdout:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(proc.stdout).decode("ascii")


def media_thumbnails(path_str: str, config_store: ConfigStore, count: int = 12, width: int = 160) -> dict[str, Any]:
    """Evenly spaced JPEG frames (as data URIs) for the trim filmstrip."""
    path = Path(path_str).expanduser()
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path_str}")
    ffmpeg = resolve_executable("ffmpeg", config_store)
    if not ffmpeg:
        raise ToolMissingError(tool_missing_error("ffmpeg"))

    count = max(1, min(30, int(count)))
    width = max(48, min(480, int(width)))
    duration = _probe_duration_quiet(str(path), config_store)
    if not duration or duration <= 0:
        return {"frames": [], "duration": None}

    times = [duration * (i + 0.5) / count for i in range(count)]
    with ThreadPoolExecutor(max_workers=4) as pool:
        frames = list(pool.map(lambda t: _grab_frame(ffmpeg, path, t, width), times))
    # Fill failed grabs with the nearest good neighbour so the strip has no holes.
    good = [i for i, f in enumerate(frames) if f]
    if not good:
        return {"frames": [], "duration": duration}
    filled = [frames[min(good, key=lambda g: abs(g - i))] for i in range(count)]
    return {"frames": filled, "duration": duration}


def _unique_output_path(output_dir: Path, base_name: str, ext: str) -> Path:
    stem = sanitize_filename(Path(base_name).stem)
    suffix = ext if ext.startswith(".") else f".{ext}"
    candidate = output_dir / f"{stem}{suffix}"
    counter = 1
    while candidate.exists():
        candidate = output_dir / f"{stem}_{counter}{suffix}"
        counter += 1
    return candidate


def _audio_codec_args(fmt: str) -> list[str]:
    if fmt == "mp3":
        return ["-c:a", "libmp3lame", "-q:a", "2"]
    if fmt in {"m4a", "aac"}:
        return ["-c:a", "aac", "-b:a", "192k"]
    if fmt == "wav":
        return ["-c:a", "pcm_s16le"]
    if fmt == "flac":
        return ["-c:a", "flac"]
    return ["-c:a", "aac", "-b:a", "192k"]


_AUDIO_ONLY_CODECS: dict[str, list[str]] = {
    ".mp3": _audio_codec_args("mp3"),
    ".m4a": _audio_codec_args("m4a"),
    ".aac": _audio_codec_args("aac"),
    ".wav": _audio_codec_args("wav"),
    ".flac": _audio_codec_args("flac"),
    ".ogg": ["-c:a", "libvorbis", "-q:a", "5"],
    ".opus": ["-c:a", "libopus", "-b:a", "128k"],
}


def _time_args(start_s: float | None, end_s: float | None, *, before_input: bool = False) -> list[str]:
    """-ss goes before -i (fast, accurate when re-encoding); -t/-to go after it."""
    if before_input:
        return ["-ss", str(start_s)] if start_s is not None else []
    if end_s is None:
        return []
    if start_s is not None:
        return ["-t", str(round(end_s - start_s, 3))]
    return ["-to", str(end_s)]


def _probe_duration_quiet(path_str: str, config_store: ConfigStore) -> float | None:
    try:
        info = probe_media(path_str, config_store)
        return info.get("duration")
    except Exception:
        return None


def _build_command(
    *,
    ffmpeg: str,
    preset: str,
    inputs: list[Path],
    output_dir: Path,
    output_name: str,
    options: dict[str, Any],
) -> tuple[list[str], Path, Path | None]:
    """Return (ffmpeg_cmd, output_path, temp_concat_file_or_None)."""
    if preset not in ALLOWED_PRESETS:
        raise ValueError(f"Unsupported FFmpeg preset: {preset}")
    if not inputs:
        raise ValueError("At least one input file is required.")
    for inp in inputs:
        if not inp.is_file():
            raise FileNotFoundError(f"Input file not found: {inp}")

    primary = inputs[0]
    custom_stem = (output_name or "").strip()
    temp_concat: Path | None = None

    common = [ffmpeg, "-y", "-hide_banner", "-progress", "pipe:2", "-nostats"]

    if preset == "convert":
        fmt = str(options.get("format") or "mp4").lower().lstrip(".")
        if fmt not in CONVERT_FORMATS:
            raise ValueError(f"Unsupported target format: {fmt}")
        out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}_converted", fmt)
        cmd = [*common, "-i", str(primary)]
        if fmt in AUDIO_FORMATS or fmt == "wav":
            cmd.extend(["-vn", *_audio_codec_args(fmt)])
        elif fmt == "webm":
            cmd.extend(["-c:v", "libvpx-vp9", "-crf", "30", "-b:v", "0", "-c:a", "libopus"])
        else:
            cmd.extend(["-c:v", "libx264", "-preset", "medium", "-crf", "22", "-c:a", "aac", "-b:a", "192k"])
        cmd.append(str(out_path))
        return cmd, out_path, None

    if preset == "trim":
        start_s = _parse_time_seconds(options.get("start"))
        end_s = _parse_time_seconds(options.get("end"))
        if start_s is not None and end_s is not None and end_s <= start_s:
            raise ValueError("End time must be greater than start time.")
        ext = primary.suffix or ".mp4"
        audio_only = bool(options.get("_audio_only"))
        if audio_only and ext.lower() not in _AUDIO_ONLY_CODECS:
            ext = ".m4a"
        out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}_trimmed", ext)
        cmd = [*common, *_time_args(start_s, end_s, before_input=True), "-i", str(primary), *_time_args(start_s, end_s)]
        if audio_only:
            cmd.extend(["-vn", *_AUDIO_ONLY_CODECS[ext.lower()], str(out_path)])
        else:
            cmd.extend(["-c:v", "libx264", "-preset", "fast", "-crf", "20", "-c:a", "aac", "-b:a", "192k", str(out_path)])
        return cmd, out_path, None

    if preset == "compress":
        try:
            crf = int(options.get("crf", 26))
        except (TypeError, ValueError):
            crf = 26
        crf = max(14, min(40, crf))
        resolution = str(options.get("resolution") or "keep")
        if resolution not in ALLOWED_RESOLUTIONS:
            resolution = "keep"
        out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}_compressed", ".mp4")
        cmd = [*common, "-i", str(primary)]
        if resolution != "keep":
            cmd.extend(["-vf", f"scale=-2:{resolution}"])
        cmd.extend(
            [
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
                str(crf),
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                str(out_path),
            ]
        )
        return cmd, out_path, None

    if preset == "extract_audio":
        audio_fmt = str(options.get("audio_format") or "mp3").lower().lstrip(".")
        if audio_fmt not in AUDIO_FORMATS:
            raise ValueError(f"Unsupported audio format: {audio_fmt}")
        start_s = _parse_time_seconds(options.get("start"))
        end_s = _parse_time_seconds(options.get("end"))
        if start_s is not None and end_s is not None and end_s <= start_s:
            raise ValueError("End time must be greater than start time.")
        out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}_audio", audio_fmt)
        cmd = [
            *common, *_time_args(start_s, end_s, before_input=True), "-i", str(primary),
            *_time_args(start_s, end_s), "-vn", *_audio_codec_args(audio_fmt), str(out_path),
        ]
        return cmd, out_path, None

    if preset == "mute":
        ext = primary.suffix or ".mp4"
        out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}_muted", ext)
        cmd = [*common, "-i", str(primary), "-c:v", "copy", "-an", str(out_path)]
        return cmd, out_path, None

    if preset == "gif":
        try:
            gif_fps = int(options.get("gif_fps", 12))
        except (TypeError, ValueError):
            gif_fps = 12
        gif_fps = max(1, min(30, gif_fps))
        try:
            gif_width = int(options.get("gif_width", 480))
        except (TypeError, ValueError):
            gif_width = 480
        gif_width = max(120, min(1920, gif_width))
        start_s = _parse_time_seconds(options.get("start"))
        end_s = _parse_time_seconds(options.get("end"))
        if start_s is not None and end_s is not None and end_s <= start_s:
            raise ValueError("End time must be greater than start time.")
        out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}", ".gif")
        cmd = [*common]
        if start_s is not None:
            cmd.extend(["-ss", str(start_s)])
        cmd.extend(["-i", str(primary)])
        if end_s is not None:
            if start_s is not None:
                cmd.extend(["-t", str(round(end_s - start_s, 3))])
            else:
                cmd.extend(["-to", str(end_s)])
        vf = (
            f"fps={gif_fps},scale={gif_width}:-1:flags=lanczos,"
            "split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse"
        )
        cmd.extend(["-vf", vf, "-loop", "0", str(out_path)])
        return cmd, out_path, None

    # merge
    if len(inputs) < 2:
        raise ValueError("Merge requires at least 2 input files.")
    ext = primary.suffix or ".mp4"
    out_path = _unique_output_path(output_dir, custom_stem or f"{primary.stem}_merged", ext)
    fd, tmp_name = tempfile.mkstemp(prefix="media_concat_", suffix=".txt")
    temp_concat = Path(tmp_name)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        for inp in inputs:
            escaped = str(inp.resolve()).replace("'", r"'\''")
            fh.write(f"file '{escaped}'\n")
    cmd = [*common, "-f", "concat", "-safe", "0", "-i", str(temp_concat), "-c", "copy", str(out_path)]
    return cmd, out_path, temp_concat


def run_ffmpeg_job(
    ctx: JobContext,
    config_store: ConfigStore,
    *,
    preset: str,
    inputs: list[str],
    output_dir: Path,
    output_name: str = "",
    options: dict[str, Any] | None = None,
) -> str:
    ctx.raise_if_cancelled()

    ffmpeg = resolve_executable("ffmpeg", config_store)
    if not ffmpeg:
        raise ToolMissingError(tool_missing_error("ffmpeg"))

    opts = dict(options or {})
    input_paths = [Path(p).expanduser() for p in inputs]

    # Estimate duration for progress bar
    total_duration: float | None = None
    if preset == "merge":
        durations = [_probe_duration_quiet(str(p), config_store) for p in input_paths]
        if all(d is not None for d in durations):
            total_duration = sum(d for d in durations if d is not None)
    else:
        total_duration = _probe_duration_quiet(str(input_paths[0]), config_store)
        if preset in {"trim", "gif", "extract_audio"}:
            s_opt = _parse_time_seconds(opts.get("start")) or 0.0
            e_opt = _parse_time_seconds(opts.get("end"))
            if e_opt is not None and e_opt > s_opt:
                total_duration = e_opt - s_opt
            elif total_duration is not None and s_opt > 0:
                total_duration = max(0.1, total_duration - s_opt)

    if preset == "trim":
        try:
            info = probe_media(str(input_paths[0]), config_store)
            opts["_audio_only"] = not any(
                st.get("codec_type") == "video" and not st.get("attached_pic") for st in info["streams"]
            )
        except Exception:
            pass

    cmd, out_path, temp_concat = _build_command(
        ffmpeg=ffmpeg,
        preset=preset,
        inputs=input_paths,
        output_dir=output_dir,
        output_name=output_name,
        options=opts,
    )

    ctx.log(f"Running FFmpeg preset '{preset}' -> {out_path.name}")
    ctx.update(output_path=str(out_path), force_emit=True)

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            shell=False,
            creationflags=CREATION_FLAGS,
        )
        ctx.set_process(proc)

        assert proc.stderr is not None
        last_line = ""
        current_speed = ""

        for raw_line in proc.stderr:
            if ctx.cancelled:
                break
            line = raw_line.strip()
            if not line:
                continue

            # Progress key=value lines from -progress pipe:2
            m_us = _TIME_RE.match(line)
            if m_us:
                if total_duration and total_duration > 0:
                    elapsed = int(m_us.group("us")) / 1_000_000.0
                    pct = min(99.5, (elapsed / total_duration) * 100.0)
                    ctx.update(progress=pct, speed=current_speed)
                continue
            if line.startswith("speed="):
                current_speed = line.split("=", 1)[1].strip()
                continue
            if line in {"progress=continue", "progress=end"}:
                if line == "progress=end":
                    ctx.update(progress=100.0, speed="")
                continue
            if re.match(
                r"^(frame|fps|stream_\d+_\d+_q|bitrate|total_size|out_time_ms|out_time|dup_frames|drop_frames)=",
                line,
            ):
                continue

            last_line = line
            ctx.log(line)

            m_ts = _TIME_STR_RE.search(line)
            if m_ts and total_duration and total_duration > 0:
                elapsed = int(m_ts.group("h")) * 3600 + int(m_ts.group("m")) * 60 + float(m_ts.group("s"))
                pct = min(99.5, (elapsed / total_duration) * 100.0)
                m_sp = _SPEED_RE.search(line)
                sp = m_sp.group("speed") if m_sp else current_speed
                ctx.update(progress=pct, speed=sp)

        rc = proc.wait()
        ctx.set_process(None)
        if ctx.cancelled:
            raise JobCancelledError("FFmpeg job cancelled.")
        if rc != 0:
            raise RuntimeError(last_line or f"FFmpeg exited with code {rc}.")
        return str(out_path)
    finally:
        if temp_concat is not None:
            try:
                temp_concat.unlink(missing_ok=True)
            except OSError:
                pass
