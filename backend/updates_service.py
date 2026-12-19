"""Safe upstream GitHub update checker and updater for yt-dlp and FFmpeg."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import ConfigStore, DATA_DIR, _atomic_write_json, ensure_data_dirs
from .jobs import EventBus, JobCancelledError, JobContext, JobManager
from .tooling import (
    CREATION_FLAGS,
    detect_all_tools,
    is_winget_available,
    resolve_executable,
)

UPDATES_FILE = DATA_DIR / "updates.json"
CACHE_TTL_SECONDS = 30 * 60
GITHUB_TIMEOUT = 7.0
USER_AGENT = "VideoDownloaderConverter/1.0 (+https://github.com/yt-dlp/yt-dlp)"

YTDLP_RELEASE_API = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
FFMPEG_RELEASE_API = "https://api.github.com/repos/ffmpeg/ffmpeg/releases/latest"
FFMPEG_TAGS_API = "https://api.github.com/repos/ffmpeg/ffmpeg/tags?per_page=10"
FFMPEG_REPO_URL = "https://github.com/ffmpeg/ffmpeg"
YTDLP_REPO_URL = "https://github.com/yt-dlp/yt-dlp/releases"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _parse_version_tuple(raw: str | None) -> tuple[int, ...] | None:
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    # Strip common prefixes like "v", "n", or build suffixes like "-essentials_build-www.gyan.dev"
    m = re.search(r"^[vn]?(\d+(?:\.\d+)+)", text, re.IGNORECASE)
    if not m:
        m = re.search(r"(\d+(?:\.\d+)+)", text)
    if not m:
        return None
    try:
        return tuple(int(part) for part in m.group(1).split("."))
    except ValueError:
        return None


def is_newer_version(latest: str | None, current: str | None) -> bool:
    if not latest or not current:
        return False
    lt = _parse_version_tuple(latest)
    ct = _parse_version_tuple(current)
    if lt is not None and ct is not None:
        max_len = max(len(lt), len(ct))
        lt_pad = lt + (0,) * (max_len - len(lt))
        ct_pad = ct + (0,) * (max_len - len(ct))
        return lt_pad > ct_pad
    return False


def _summarize_notes(body: str | None, max_lines: int = 4, max_chars: int = 420) -> str:
    if not body or not isinstance(body, str):
        return ""
    lines: list[str] = []
    for raw in body.splitlines():
        line = raw.strip()
        if not line:
            continue
        # Skip markdown headers that are just boilerplate or horizontal rules
        if re.fullmatch(r"[-=*_]{3,}", line):
            continue
        if line.startswith("<!--"):
            continue
        # Strip leading markdown markers lightly for readability
        cleaned = re.sub(r"^#+\s*", "", line)
        cleaned = re.sub(r"^[-*]\s+", "• ", cleaned)
        cleaned = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", cleaned)
        if cleaned:
            lines.append(cleaned)
        if len(lines) >= max_lines:
            break
    summary = "\n".join(lines)
    if len(summary) > max_chars:
        summary = summary[: max_chars - 1].rstrip() + "…"
    return summary


def _fetch_json(url: str) -> tuple[Any | None, int | None, str | None]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/vnd.github+json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=GITHUB_TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw), resp.status, None
    except urllib.error.HTTPError as exc:
        if exc.code == 403:
            return None, 403, "GitHub API rate limit reached. Try again later."
        if exc.code == 404:
            return None, 404, "No release endpoint found."
        return None, exc.code, f"GitHub returned HTTP {exc.code}."
    except urllib.error.URLError as exc:
        return None, None, f"Could not reach GitHub ({exc.reason})."
    except (TimeoutError, OSError):
        return None, None, "Timed out checking GitHub for updates."
    except json.JSONDecodeError:
        return None, None, "Received unreadable response from GitHub."


def _fetch_ytdlp_upstream() -> dict[str, Any]:
    data, _code, err = _fetch_json(YTDLP_RELEASE_API)
    if err or not isinstance(data, dict):
        return {
            "latest_version": None,
            "release_url": YTDLP_REPO_URL,
            "release_notes": "",
            "published_at": None,
            "error": err or "Invalid response from GitHub.",
        }
    return {
        "latest_version": str(data.get("tag_name") or "").strip() or None,
        "release_url": str(data.get("html_url") or YTDLP_REPO_URL),
        "release_notes": _summarize_notes(data.get("body")),
        "published_at": data.get("published_at"),
        "error": None,
    }


def _fetch_ffmpeg_upstream() -> dict[str, Any]:
    data, code, err = _fetch_json(FFMPEG_RELEASE_API)
    if not err and isinstance(data, dict) and data.get("tag_name"):
        return {
            "latest_version": str(data.get("tag_name")).strip(),
            "release_url": str(data.get("html_url") or FFMPEG_REPO_URL),
            "release_notes": _summarize_notes(data.get("body")),
            "published_at": data.get("published_at"),
            "error": None,
        }

    # Graceful fallback to tags endpoint (FFmpeg repo rarely uses GitHub Releases)
    if code == 404 or not err:
        tags, _tcode, terr = _fetch_json(FFMPEG_TAGS_API)
        if not terr and isinstance(tags, list):
            chosen_tag = None
            for entry in tags:
                if not isinstance(entry, dict):
                    continue
                name = str(entry.get("name") or "").strip()
                if re.match(r"^n\d+\.\d+", name):
                    chosen_tag = name
                    break
            if not chosen_tag:
                for entry in tags:
                    if isinstance(entry, dict) and entry.get("name"):
                        chosen_tag = str(entry["name"]).strip()
                        break
            if chosen_tag:
                return {
                    "latest_version": chosen_tag,
                    "release_url": f"https://github.com/ffmpeg/ffmpeg/releases/tag/{chosen_tag}",
                    "release_notes": f"Latest official FFmpeg release tag ({chosen_tag}) from ffmpeg/ffmpeg.",
                    "published_at": None,
                    "error": None,
                }
        if terr:
            err = terr

    return {
        "latest_version": None,
        "release_url": FFMPEG_REPO_URL,
        "release_notes": "",
        "published_at": None,
        "error": err or "Could not check FFmpeg upstream version.",
    }


def _normalize_tool_key(raw: str) -> str | None:
    cleaned = (raw or "").strip().lower()
    if cleaned in {"yt-dlp", "ytdlp"}:
        return "yt-dlp"
    if cleaned == "ffmpeg":
        return "ffmpeg"
    return None


class UpdatesService:
    """Checks official GitHub releases, caches state, and applies updates safely via JobManager."""

    def __init__(
        self,
        config_store: ConfigStore,
        event_bus: EventBus,
        job_manager: JobManager,
        state_file: Path = UPDATES_FILE,
    ) -> None:
        self._config = config_store
        self._bus = event_bus
        self._jobs = job_manager
        self._state_file = state_file
        self._lock = threading.RLock()
        ensure_data_dirs()
        self._state = self._load_state()

    def _default_state(self) -> dict[str, Any]:
        return {
            "last_checked_at": None,
            "last_checked_epoch": 0.0,
            "cached_check": None,
            "pending_whats_new": [],
            "acknowledged_at": None,
        }

    def _load_state(self) -> dict[str, Any]:
        state = self._default_state()
        if self._state_file.exists():
            try:
                raw = json.loads(self._state_file.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    state["last_checked_at"] = raw.get("last_checked_at")
                    if isinstance(raw.get("last_checked_epoch"), (int, float)):
                        state["last_checked_epoch"] = float(raw["last_checked_epoch"])
                    if isinstance(raw.get("cached_check"), dict):
                        state["cached_check"] = raw["cached_check"]
                    if isinstance(raw.get("pending_whats_new"), list):
                        state["pending_whats_new"] = [
                            item for item in raw["pending_whats_new"] if isinstance(item, dict)
                        ]
                    state["acknowledged_at"] = raw.get("acknowledged_at")
            except (OSError, json.JSONDecodeError):
                pass
        return state

    def _save_state_locked(self) -> None:
        _atomic_write_json(self._state_file, self._state)

    def _build_response(self, upstream: dict[str, dict[str, Any]], checked_at: str | None) -> dict[str, Any]:
        detected = detect_all_tools(self._config)
        auto_update = bool(self._config.get().get("auto_update", True))

        ytdlp_local = detected.get("ytdlp", {})
        ffmpeg_local = detected.get("ffmpeg", {})

        ytdlp_up = upstream.get("ytdlp") or {}
        ffmpeg_up = upstream.get("ffmpeg") or {}

        ytdlp_cur = ytdlp_local.get("version")
        ytdlp_lat = ytdlp_up.get("latest_version")
        ytdlp_avail = bool(ytdlp_local.get("found") and ytdlp_lat and is_newer_version(ytdlp_lat, ytdlp_cur))

        ffmpeg_cur = ffmpeg_local.get("version")
        ffmpeg_lat = ffmpeg_up.get("latest_version")
        ffmpeg_avail = bool(ffmpeg_local.get("found") and ffmpeg_lat and is_newer_version(ffmpeg_lat, ffmpeg_cur))

        with self._lock:
            pending = [dict(item) for item in self._state.get("pending_whats_new", [])]

        ok = bool(ytdlp_up.get("error") is None or ffmpeg_up.get("error") is None)
        return {
            "ok": ok,
            "checked_at": checked_at,
            "auto_update": auto_update,
            "tools": {
                "ytdlp": {
                    "label": "Video Downloader",
                    "installed": bool(ytdlp_local.get("found")),
                    "current_version": ytdlp_cur,
                    "latest_version": ytdlp_lat,
                    "update_available": ytdlp_avail,
                    "release_url": ytdlp_up.get("release_url") or YTDLP_REPO_URL,
                    "release_notes": ytdlp_up.get("release_notes") or "",
                    "error": ytdlp_up.get("error"),
                },
                "ffmpeg": {
                    "label": "Video Converter",
                    "installed": bool(ffmpeg_local.get("found")),
                    "current_version": ffmpeg_cur,
                    "latest_version": ffmpeg_lat,
                    "update_available": ffmpeg_avail,
                    "release_url": ffmpeg_up.get("release_url") or FFMPEG_REPO_URL,
                    "release_notes": ffmpeg_up.get("release_notes") or "",
                    "error": ffmpeg_up.get("error"),
                },
            },
            "pending_whats_new": pending,
        }

    def check_updates(self, force: bool = False) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            cached = self._state.get("cached_check")
            last_epoch = float(self._state.get("last_checked_epoch") or 0.0)
            last_at = self._state.get("last_checked_at")
            if not force and isinstance(cached, dict) and (now - last_epoch) < CACHE_TTL_SECONDS:
                return self._build_response(cached, last_at)

        upstream = {
            "ytdlp": _fetch_ytdlp_upstream(),
            "ffmpeg": _fetch_ffmpeg_upstream(),
        }
        checked_at = _utc_now_iso()
        with self._lock:
            self._state["last_checked_at"] = checked_at
            self._state["last_checked_epoch"] = now
            self._state["cached_check"] = upstream
            self._save_state_locked()

        return self._build_response(upstream, checked_at)

    def acknowledge(self) -> dict[str, Any]:
        with self._lock:
            self._state["pending_whats_new"] = []
            self._state["acknowledged_at"] = _utc_now_iso()
            self._save_state_locked()
            cached = self._state.get("cached_check") or {}
            last_at = self._state.get("last_checked_at")
        payload = self._build_response(cached, last_at)
        self._bus.publish("updates_event", payload)
        return {"ok": True}

    def _record_whats_new(
        self,
        *,
        tool: str,
        label: str,
        old_version: str | None,
        new_version: str | None,
        summary: str,
        notes_url: str,
    ) -> None:
        entry = {
            "tool": tool,
            "label": label,
            "old_version": old_version or "unknown",
            "new_version": new_version or "latest",
            "summary": summary or f"Updated {label} to the latest official release.",
            "notes_url": notes_url,
            "updated_at": _utc_now_iso(),
        }
        with self._lock:
            items = [i for i in self._state.get("pending_whats_new", []) if i.get("tool") != tool]
            items.insert(0, entry)
            self._state["pending_whats_new"] = items
            self._save_state_locked()

    def apply_updates(self, requested_tools: list[str] | None = None) -> tuple[int, dict[str, Any]]:
        status = self.check_updates(force=False)
        tools_info = status["tools"]
        detected = detect_all_tools(self._config)

        targets: list[str] = []
        if requested_tools is None:
            if tools_info["ytdlp"]["installed"] and tools_info["ytdlp"]["update_available"]:
                targets.append("yt-dlp")
            if tools_info["ffmpeg"]["installed"] and tools_info["ffmpeg"]["update_available"]:
                targets.append("ffmpeg")
        else:
            for item in requested_tools:
                norm = _normalize_tool_key(str(item))
                if not norm:
                    raise ValueError(f"Unsupported tool name: {item}. Allowed: 'yt-dlp', 'ffmpeg'.")
                if norm not in targets:
                    targets.append(norm)

        if not targets:
            return 200, {"jobs": [], "message": "Everything is already up to date."}

        # Self-protection: refuse to update a tool that is actively running a job
        busy_tools: list[str] = []
        for tool in targets:
            job_tool_key = "ytdlp" if tool == "yt-dlp" else "ffmpeg"
            if self._jobs.has_active_job_for_tool(job_tool_key):
                busy_tools.append(tool)
        if busy_tools:
            return 409, {
                "error": f"Cannot update while active jobs are using: {', '.join(busy_tools)}. Please wait for them to finish.",
                "code": "TOOL_BUSY",
                "busy_tools": busy_tools,
            }

        created_jobs: list[dict[str, Any]] = []
        for tool in targets:
            info_key = "ytdlp" if tool == "yt-dlp" else "ffmpeg"
            info = tools_info[info_key]
            local = detected[info_key]
            if tool == "yt-dlp" and not local.get("found"):
                continue
            job = self._jobs.submit(
                tool="system",
                kind="update",
                title=f"Update {info['label']}",
                output_dir="",
                meta={"tool": tool, "from_version": local.get("version"), "to_version": info.get("latest_version")},
                runner=lambda ctx, t=tool, inf=info, loc=local: self._run_update_job(ctx, t, inf, loc),
            )
            created_jobs.append(job)

        if not created_jobs:
            return 200, {"jobs": [], "message": "Everything is already up to date."}
        return 202, {"jobs": created_jobs}

    def _run_update_job(
        self,
        ctx: JobContext,
        tool: str,
        info: dict[str, Any],
        local_before: dict[str, Any],
    ) -> str | None:
        ctx.raise_if_cancelled()
        label = info["label"]
        old_version = local_before.get("version")
        source = local_before.get("source")
        installed = bool(local_before.get("found"))
        winget_exe = shutil.which("winget") if os.name == "nt" else None

        cmd: list[str]
        if tool == "yt-dlp":
            if source == "winget" and winget_exe:
                cmd = [
                    winget_exe,
                    "upgrade",
                    "--id",
                    "yt-dlp.yt-dlp",
                    "-e",
                    "--accept-source-agreements",
                    "--accept-package-agreements",
                ]
            else:
                ytdlp_exe = resolve_executable("ytdlp", self._config)
                if not ytdlp_exe:
                    raise RuntimeError("yt-dlp executable not found.")
                cmd = [ytdlp_exe, "-U"]
        else:
            if not winget_exe:
                raise RuntimeError(
                    "winget is not available on this system. Download FFmpeg manually from https://www.gyan.dev/ffmpeg/builds/"
                )
            subcmd = "upgrade" if installed else "install"
            cmd = [
                winget_exe,
                subcmd,
                "--id",
                "Gyan.FFmpeg",
                "-e",
                "--accept-source-agreements",
                "--accept-package-agreements",
            ]

        ctx.log(f"Updating {label} from official GitHub source...")
        ctx.update(progress=15.0, force_emit=True)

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
        pct = 20.0
        for raw_line in proc.stdout:
            if ctx.cancelled:
                break
            line = raw_line.replace("\r", "").strip()
            if not line:
                continue
            last_line = line
            ctx.log(line)
            lower = line.lower()
            if "downloading" in lower:
                pct = max(pct, 45.0)
            elif "extracting" in lower or "successfully verified" in lower:
                pct = max(pct, 70.0)
            elif "installing" in lower or "updating" in lower:
                pct = max(pct, 85.0)
            ctx.update(progress=pct)

        rc = proc.wait()
        ctx.set_process(None)
        if ctx.cancelled:
            raise JobCancelledError(f"{label} update cancelled.")

        # Some winget versions return non-zero when no newer package is available on winget yet
        no_upgrade = "no available upgrade found" in last_line.lower()
        if rc != 0 and not no_upgrade:
            raise RuntimeError(last_line or f"Update command exited with code {rc}.")

        # Self-verification: confirm the binary runs and reports a version
        refreshed_tools = detect_all_tools(self._config)
        info_key = "ytdlp" if tool == "yt-dlp" else "ffmpeg"
        local_after = refreshed_tools.get(info_key, {})
        if not local_after.get("found"):
            raise RuntimeError(f"{label} update finished, but the executable could not be verified.")

        new_version = local_after.get("version")
        self._bus.publish("tools_update", refreshed_tools)

        if not no_upgrade:
            self._record_whats_new(
                tool=tool,
                label=label,
                old_version=old_version,
                new_version=new_version or info.get("latest_version"),
                summary=info.get("release_notes") or "",
                notes_url=info.get("release_url") or (YTDLP_REPO_URL if tool == "yt-dlp" else FFMPEG_REPO_URL),
            )
            ctx.log(f"{label} verified ({new_version}).")
        else:
            ctx.log(f"{label} is already on the latest available package ({new_version}).")

        with self._lock:
            cached = self._state.get("cached_check") or {}
            last_at = self._state.get("last_checked_at")
        self._bus.publish("updates_event", self._build_response(cached, last_at))
        return None
