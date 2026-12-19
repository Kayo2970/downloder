"""Detection and version probing for yt-dlp, ffmpeg, and ffprobe."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from .config import ConfigStore
from .jobs import EventBus, JobCancelledError, JobContext

CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)

WINGET_PACKAGES: dict[str, dict[str, str]] = {
    "ffmpeg": {
        "id": "Gyan.FFmpeg",
        "label": "FFmpeg",
        "download_url": "https://www.gyan.dev/ffmpeg/builds/",
    },
    "yt-dlp": {
        "id": "yt-dlp.yt-dlp",
        "label": "yt-dlp",
        "download_url": "https://github.com/yt-dlp/yt-dlp/releases",
    },
}

TOOL_META: dict[str, dict[str, Any]] = {
    "ytdlp": {
        "name": "yt-dlp",
        "exe": "yt-dlp.exe" if os.name == "nt" else "yt-dlp",
        "alt_exe": "yt-dlp",
        "config_key": "ytdlp_path",
        "version_args": ["--version"],
        "install_cmd": "winget install yt-dlp.yt-dlp",
        "download_url": "https://github.com/yt-dlp/yt-dlp/releases",
        "winget_globs": [
            "Microsoft/WinGet/Links/yt-dlp.exe",
            "Microsoft/WinGet/Packages/yt-dlp.yt-dlp*/yt-dlp.exe",
            "Microsoft/WinGet/Packages/yt-dlp.yt-dlp*/**/yt-dlp.exe",
        ],
    },
    "ffmpeg": {
        "name": "ffmpeg",
        "exe": "ffmpeg.exe" if os.name == "nt" else "ffmpeg",
        "alt_exe": "ffmpeg",
        "config_key": "ffmpeg_path",
        "version_args": ["-version"],
        "install_cmd": "winget install Gyan.FFmpeg",
        "download_url": "https://www.gyan.dev/ffmpeg/builds/",
        "winget_globs": [
            "Microsoft/WinGet/Links/ffmpeg.exe",
            "Microsoft/WinGet/Packages/Gyan.FFmpeg*/**/bin/ffmpeg.exe",
            "Microsoft/WinGet/Packages/*FFmpeg*/**/bin/ffmpeg.exe",
            "Microsoft/WinGet/Packages/*FFmpeg*/**/ffmpeg.exe",
            "Microsoft/WinGet/Packages/*ffmpeg*/**/ffmpeg.exe",
        ],
    },
    "ffprobe": {
        "name": "ffprobe",
        "exe": "ffprobe.exe" if os.name == "nt" else "ffprobe",
        "alt_exe": "ffprobe",
        "config_key": "ffprobe_path",
        "version_args": ["-version"],
        "install_cmd": "winget install Gyan.FFmpeg",
        "download_url": "https://www.gyan.dev/ffmpeg/builds/",
        "winget_globs": [
            "Microsoft/WinGet/Links/ffprobe.exe",
            "Microsoft/WinGet/Packages/Gyan.FFmpeg*/**/bin/ffprobe.exe",
            "Microsoft/WinGet/Packages/*FFmpeg*/**/bin/ffprobe.exe",
            "Microsoft/WinGet/Packages/*FFmpeg*/**/ffprobe.exe",
            "Microsoft/WinGet/Packages/*ffmpeg*/**/ffprobe.exe",
        ],
    },
}


def _common_windows_roots() -> list[Path]:
    roots: list[Path] = []
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        roots.append(Path(local_app_data))
    user_profile = os.environ.get("USERPROFILE")
    if user_profile:
        home = Path(user_profile)
        roots.append(home / "scoop" / "shims")
        roots.append(home / "AppData" / "Local")
    choco = os.environ.get("ChocolateyInstall")
    if choco:
        roots.append(Path(choco) / "bin")
    roots.append(Path("C:/ffmpeg/bin"))
    prog_files = os.environ.get("ProgramFiles")
    if prog_files:
        roots.append(Path(prog_files) / "ffmpeg" / "bin")
    roots.append(Path("C:/Program Files/ffmpeg/bin"))
    return roots


def _find_in_windows_dirs(tool_key: str) -> str | None:
    if os.name != "nt":
        return None
    meta = TOOL_META[tool_key]
    exe = meta["exe"]
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        lad = Path(local_app_data)
        for pattern in meta["winget_globs"]:
            for match in lad.glob(pattern):
                if match.is_file():
                    return str(match)
    for root in _common_windows_roots():
        candidate = root / exe
        if candidate.is_file():
            return str(candidate)
    # Check WinGet Links specifically
    if local_app_data:
        link = Path(local_app_data) / "Microsoft" / "WinGet" / "Links" / exe
        if link.is_file():
            return str(link)
    return None


def _parse_version(tool_key: str, output: str) -> str:
    first_line = (output.strip().splitlines() or [""])[0].strip()
    if not first_line:
        return "unknown"
    if tool_key == "ytdlp":
        return first_line
    # e.g. "ffmpeg version 7.1-essentials_build-www.gyan.dev Copyright ..."
    m = re.search(r"version\s+([^\s]+)", first_line, re.IGNORECASE)
    if m:
        return m.group(1)
    return first_line[:80]


def _probe_binary(tool_key: str, path: str) -> tuple[bool, str | None, str | None]:
    meta = TOOL_META[tool_key]
    try:
        proc = subprocess.run(
            [path, *meta["version_args"]],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=6,
            shell=False,
            creationflags=CREATION_FLAGS,
        )
        out = (proc.stdout or "") + "\n" + (proc.stderr or "")
        if proc.returncode == 0 and out.strip():
            return True, _parse_version(tool_key, out), None
        err = (proc.stderr or proc.stdout or f"Exit code {proc.returncode}").strip()
        return False, None, err[:300]
    except FileNotFoundError:
        return False, None, "Executable not found"
    except PermissionError:
        return False, None, "Permission denied executing binary"
    except subprocess.TimeoutExpired:
        return False, None, "Timed out checking version"
    except OSError as exc:
        return False, None, str(exc)


def _locate_tool(tool_key: str, custom_path: str) -> tuple[str | None, str]:
    custom = (custom_path or "").strip().strip('"')
    if custom:
        return custom, "custom"
    meta = TOOL_META[tool_key]
    found = shutil.which(meta["alt_exe"]) or shutil.which(meta["exe"])
    if found:
        lower = found.lower()
        source = "winget" if "winget" in lower else "path"
        return found, source
    win_found = _find_in_windows_dirs(tool_key)
    if win_found:
        return win_found, "winget"
    return None, "missing"


def detect_tool(tool_key: str, config: dict[str, str] | None = None) -> dict[str, Any]:
    meta = TOOL_META[tool_key]
    cfg = config or {}
    custom_path = cfg.get(meta["config_key"], "")
    path, source = _locate_tool(tool_key, custom_path)

    if not path:
        return {
            "name": meta["name"],
            "found": False,
            "path": None,
            "version": None,
            "source": "missing",
            "error": "Executable not found",
            "install_cmd": meta["install_cmd"],
            "download_url": meta["download_url"],
        }

    ok, version, error = _probe_binary(tool_key, path)
    if not ok:
        return {
            "name": meta["name"],
            "found": False,
            "path": path,
            "version": None,
            "source": source,
            "error": error or "Executable could not be started",
            "install_cmd": meta["install_cmd"],
            "download_url": meta["download_url"],
        }

    return {
        "name": meta["name"],
        "found": True,
        "path": path,
        "version": version,
        "source": source,
        "error": None,
        "install_cmd": meta["install_cmd"],
        "download_url": meta["download_url"],
    }


def is_winget_available() -> bool:
    return os.name == "nt" and shutil.which("winget") is not None


def detect_all_tools(config_store: ConfigStore) -> dict[str, Any]:
    cfg = config_store.get()
    return {
        "ytdlp": detect_tool("ytdlp", cfg),
        "ffmpeg": detect_tool("ffmpeg", cfg),
        "ffprobe": detect_tool("ffprobe", cfg),
        "winget_available": is_winget_available(),
    }


def run_tool_install_job(
    ctx: JobContext,
    tool_name: str,
    config_store: ConfigStore,
    event_bus: EventBus,
) -> str | None:
    """Install ffmpeg or yt-dlp via winget, streaming logs and broadcasting tools_update."""
    ctx.raise_if_cancelled()
    pkg = WINGET_PACKAGES.get(tool_name)
    if not pkg:
        raise ValueError(f"Unsupported tool for installation: {tool_name}")

    winget_exe = shutil.which("winget")
    if not winget_exe:
        raise RuntimeError(
            f"winget is not available on this system. Download {pkg['label']} manually from {pkg['download_url']}"
        )

    cmd = [
        winget_exe,
        "install",
        "--id",
        pkg["id"],
        "-e",
        "--accept-source-agreements",
        "--accept-package-agreements",
    ]
    ctx.log(f"Starting automatic install of {pkg['label']} ({pkg['id']})...")
    ctx.update(progress=10.0, force_emit=True)

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        shell=False,
        creationflags=CREATION_FLAGS,
    )
    ctx.set_process(proc)

    assert proc.stdout is not None
    last_line = ""
    pct = 15.0
    for raw_line in proc.stdout:
        if ctx.cancelled:
            break
        line = raw_line.replace("\r", "").strip()
        if not line:
            continue
        last_line = line
        ctx.log(line)
        lower = line.lower()
        if "found " in lower:
            pct = max(pct, 25.0)
        elif "downloading" in lower:
            pct = max(pct, 45.0)
        elif "successfully verified" in lower or "extracting" in lower:
            pct = max(pct, 70.0)
        elif "starting package install" in lower or "installing" in lower:
            pct = max(pct, 85.0)
        elif "successfully installed" in lower:
            pct = 95.0
        ctx.update(progress=pct)

    rc = proc.wait()
    ctx.set_process(None)
    if ctx.cancelled:
        raise JobCancelledError(f"{pkg['label']} installation cancelled.")
    if rc != 0:
        raise RuntimeError(
            last_line
            or f"winget exited with code {rc}. You can install {pkg['label']} manually from {pkg['download_url']}"
        )

    ctx.log(f"{pkg['label']} installed. Refreshing detected tools...")
    refreshed = detect_all_tools(config_store)
    event_bus.publish("tools_update", refreshed)
    return None


def resolve_executable(tool_key: str, config_store: ConfigStore) -> str | None:
    """Fast lookup of a tool path without spawning a version check."""
    cfg = config_store.get()
    meta = TOOL_META[tool_key]
    path, _source = _locate_tool(tool_key, cfg.get(meta["config_key"], ""))
    if path and Path(path).is_file():
        return path
    return None


def tool_missing_error(tool_key: str) -> dict[str, str]:
    meta = TOOL_META[tool_key]
    return {
        "error": f"{meta['name']} is not installed or not found. Install it with: {meta['install_cmd']}",
        "code": "TOOL_MISSING",
        "tool": meta["name"],
        "install_cmd": meta["install_cmd"],
        "download_url": meta["download_url"],
    }
