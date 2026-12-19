"""Build cross-platform v1.0.0 release archives (Windows, macOS, Linux) using stdlib only."""

from __future__ import annotations

import io
import os
import sys
import tarfile
import time
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
APP_NAME = "VideoDownloaderConverter"

COMMON_FILES = [
    "app.py",
    "README.md",
    "ARCHITECTURE.md",
    "requirements.txt",
]
COMMON_DIRS = ["backend", "web"]
SKIP_NAMES = {"__pycache__", ".DS_Store"}
SKIP_SUFFIXES = {".pyc", ".pyo"}


def collect_files() -> list[tuple[Path, str]]:
    items: list[tuple[Path, str]] = []
    for rel in COMMON_FILES:
        src = ROOT / rel
        if src.is_file():
            items.append((src, rel.replace("\\", "/")))
    for dirname in COMMON_DIRS:
        base = ROOT / dirname
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            if not path.is_file():
                continue
            if any(part in SKIP_NAMES for part in path.parts):
                continue
            if path.suffix in SKIP_SUFFIXES:
                continue
            rel = path.relative_to(ROOT).as_posix()
            items.append((path, rel))
    return items


def build_zip(version: str, platform: str, launcher: str, files: list[tuple[Path, str]]) -> Path:
    folder = f"{APP_NAME}-{version}-{platform}"
    out = DIST / f"{folder}.zip"
    all_files = list(files) + [(ROOT / launcher, launcher)]
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for src, rel in all_files:
            arcname = f"{folder}/{rel}"
            zf.write(src, arcname)
    return out


def build_tar_gz(version: str, platform: str, launcher: str, files: list[tuple[Path, str]]) -> Path:
    folder = f"{APP_NAME}-{version}-{platform}"
    out = DIST / f"{folder}.tar.gz"
    all_files = list(files) + [(ROOT / launcher, launcher)]
    now = int(time.time())
    with tarfile.open(out, "w:gz") as tf:
        for src, rel in all_files:
            data = src.read_bytes()
            # Normalize shell launcher line endings to LF for macOS/Linux
            if rel.endswith((".sh", ".command")):
                data = data.replace(b"\r\n", b"\n")
            info = tarfile.TarInfo(name=f"{folder}/{rel}")
            info.size = len(data)
            info.mtime = now
            info.mode = 0o755 if rel in (launcher, "app.py") else 0o644
            tf.addfile(info, io.BytesIO(data))
    return out


def main() -> int:
    version = sys.argv[1] if len(sys.argv) > 1 else "v1.0.0"
    DIST.mkdir(parents=True, exist_ok=True)
    files = collect_files()
    built = [
        build_zip(version, "windows", "start.bat", files),
        build_tar_gz(version, "macos", "start-mac.command", files),
        build_tar_gz(version, "linux", "start-linux.sh", files),
    ]
    for path in built:
        print(f"Built: {path.relative_to(ROOT)} ({path.stat().st_size:,} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
