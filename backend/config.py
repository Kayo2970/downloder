"""Persistent configuration and history storage under .data/."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

IS_FROZEN = bool(getattr(sys, "frozen", False))


def _resolve_web_dir() -> Path:
    if IS_FROZEN:
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            return Path(meipass) / "web"
        return Path(sys.executable).resolve().parent / "web"
    return Path(__file__).resolve().parent.parent / "web"


def _resolve_data_dir() -> Path:
    if not IS_FROZEN:
        return Path(__file__).resolve().parent.parent / ".data"
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA") or str(Path.home())
        return Path(base) / "VideoDownloaderConverter"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "VideoDownloaderConverter"
    xdg = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(xdg) / "video-downloader-converter"


PROJECT_ROOT = Path(sys.executable).resolve().parent if IS_FROZEN else Path(__file__).resolve().parent.parent
WEB_DIR = _resolve_web_dir()
DATA_DIR = _resolve_data_dir()
UPLOADS_DIR = DATA_DIR / "uploads"
CONFIG_FILE = DATA_DIR / "config.json"
HISTORY_FILE = DATA_DIR / "history.json"

MAX_HISTORY_ITEMS = 200

STR_CONFIG_KEYS = ("output_dir", "ytdlp_path", "ffmpeg_path", "ffprobe_path")
BOOL_CONFIG_KEYS = ("auto_update",)


def _default_output_dir() -> str:
    home = Path.home()
    downloads = home / "Downloads"
    if downloads.exists():
        return str(downloads)
    return str(home)


def default_config() -> dict[str, Any]:
    return {
        "output_dir": _default_output_dir(),
        "ytdlp_path": "",
        "ffmpeg_path": "",
        "ffprobe_path": "",
        "auto_update": True,
    }


def ensure_data_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


class ConfigStore:
    """Thread-safe configuration store backed by .data/config.json."""

    def __init__(self, path: Path = CONFIG_FILE) -> None:
        self._path = path
        self._lock = threading.RLock()
        ensure_data_dirs()
        self._data = self._load()

    def _load(self) -> dict[str, Any]:
        cfg = default_config()
        if self._path.exists():
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    for key in STR_CONFIG_KEYS:
                        val = raw.get(key)
                        if isinstance(val, str):
                            cfg[key] = val.strip()
                    for key in BOOL_CONFIG_KEYS:
                        val = raw.get(key)
                        if isinstance(val, bool):
                            cfg[key] = val
            except (OSError, json.JSONDecodeError):
                pass
        return cfg

    def get(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._data)

    def update(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            if not isinstance(patch, dict):
                raise ValueError("Config update body must be a JSON object.")
            for key in STR_CONFIG_KEYS:
                if key in patch:
                    val = patch[key]
                    if val is None:
                        self._data[key] = ""
                    elif isinstance(val, str):
                        self._data[key] = val.strip()
                    else:
                        raise ValueError(f"Field '{key}' must be a string.")
            for key in BOOL_CONFIG_KEYS:
                if key in patch:
                    val = patch[key]
                    if isinstance(val, bool):
                        self._data[key] = val
                    else:
                        raise ValueError(f"Field '{key}' must be a boolean.")
            _atomic_write_json(self._path, self._data)
            return dict(self._data)

    def resolve_output_dir(self, override: str | None = None) -> Path:
        candidate = (override or "").strip()
        if not candidate:
            candidate = self.get().get("output_dir") or _default_output_dir()
        path = Path(candidate).expanduser()
        path.mkdir(parents=True, exist_ok=True)
        return path


class HistoryStore:
    """Thread-safe history store backed by .data/history.json."""

    def __init__(self, path: Path = HISTORY_FILE, max_items: int = MAX_HISTORY_ITEMS) -> None:
        self._path = path
        self._max_items = max_items
        self._lock = threading.RLock()
        ensure_data_dirs()
        self._items = self._load()

    def _load(self) -> list[dict[str, Any]]:
        if not self._path.exists():
            return []
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                return [item for item in raw if isinstance(item, dict)][: self._max_items]
        except (OSError, json.JSONDecodeError):
            pass
        return []

    def _save_locked(self) -> None:
        _atomic_write_json(self._path, self._items)

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(item) for item in self._items]

    def count(self) -> int:
        with self._lock:
            return len(self._items)

    def add(self, item: dict[str, Any]) -> None:
        with self._lock:
            job_id = item.get("id")
            if job_id:
                self._items = [existing for existing in self._items if existing.get("id") != job_id]
            self._items.insert(0, dict(item))
            if len(self._items) > self._max_items:
                self._items = self._items[: self._max_items]
            self._save_locked()

    def delete(self, item_id: str) -> bool:
        with self._lock:
            before = len(self._items)
            self._items = [item for item in self._items if item.get("id") != item_id]
            if len(self._items) != before:
                self._save_locked()
                return True
            return False

    def clear(self) -> None:
        with self._lock:
            self._items = []
            self._save_locked()
