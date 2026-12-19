"""Native Windows file/folder picker dialogs (via isolated tkinter subprocess) and Explorer helper."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_FOLDER_SCRIPT = r"""
import json, sys, tkinter as tk
from tkinter import filedialog
initial_dir = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else None
root = tk.Tk()
root.withdraw()
try:
    root.attributes("-topmost", True)
except Exception:
    pass
root.update()
kwargs = {"title": "Select output folder"}
if initial_dir:
    kwargs["initialdir"] = initial_dir
path = filedialog.askdirectory(**kwargs)
root.destroy()
print(json.dumps({"path": path or None}))
"""

_FILES_SCRIPT = r"""
import json, sys, tkinter as tk
from tkinter import filedialog
multiple = (sys.argv[1] == "1") if len(sys.argv) > 1 else True
title = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else "Select media file(s)"
root = tk.Tk()
root.withdraw()
try:
    root.attributes("-topmost", True)
except Exception:
    pass
root.update()
filetypes = [
    ("Media files", "*.mp4 *.mkv *.webm *.mov *.avi *.flv *.wmv *.m4v *.mp3 *.m4a *.wav *.flac *.aac *.ogg *.opus *.gif"),
    ("Video files", "*.mp4 *.mkv *.webm *.mov *.avi *.flv *.wmv *.m4v"),
    ("Audio files", "*.mp3 *.m4a *.wav *.flac *.aac *.ogg *.opus"),
    ("All files", "*.*"),
]
if multiple:
    paths = list(filedialog.askopenfilenames(title=title, filetypes=filetypes))
else:
    chosen = filedialog.askopenfilename(title=title, filetypes=filetypes)
    paths = [chosen] if chosen else []
root.destroy()
print(json.dumps({"paths": paths}))
"""


def run_folder_dialog_cli(initial_dir: str = "") -> int:
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    root.update()
    kwargs = {"title": "Select output folder"}
    if initial_dir:
        kwargs["initialdir"] = initial_dir
    path = filedialog.askdirectory(**kwargs)
    root.destroy()
    print(json.dumps({"path": path or None}))
    return 0


def run_files_dialog_cli(multiple: bool = True, title: str = "Select media file(s)") -> int:
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    root.update()
    filetypes = [
        ("Media files", "*.mp4 *.mkv *.webm *.mov *.avi *.flv *.wmv *.m4v *.mp3 *.m4a *.wav *.flac *.aac *.ogg *.opus *.gif"),
        ("Video files", "*.mp4 *.mkv *.webm *.mov *.avi *.flv *.wmv *.m4v"),
        ("Audio files", "*.mp3 *.m4a *.wav *.flac *.aac *.ogg *.opus"),
        ("All files", "*.*"),
    ]
    if multiple:
        paths = list(filedialog.askopenfilenames(title=title, filetypes=filetypes))
    else:
        chosen = filedialog.askopenfilename(title=title, filetypes=filetypes)
        paths = [chosen] if chosen else []
    root.destroy()
    print(json.dumps({"paths": paths}))
    return 0


def pick_folder(initial_dir: str | None = None) -> str | None:
    init = ""
    if initial_dir:
        candidate = Path(initial_dir).expanduser()
        if candidate.is_dir():
            init = str(candidate)
    cmd = (
        [sys.executable, "--dialog-folder", init]
        if getattr(sys, "frozen", False)
        else [sys.executable, "-c", _FOLDER_SCRIPT, init]
    )
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            shell=False,
            creationflags=CREATION_FLAGS,
        )
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or "Failed to open folder dialog").strip())
        line = (proc.stdout or "").strip().splitlines()[-1]
        data = json.loads(line)
        val = data.get("path")
        return os.path.normpath(val) if val else None
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("Folder picker timed out.") from exc
    except (IndexError, json.JSONDecodeError) as exc:
        raise RuntimeError("Could not read folder picker result.") from exc


def pick_files(multiple: bool = True, title: str = "Select media file(s)") -> list[str]:
    flag = "1" if multiple else "0"
    cmd = (
        [sys.executable, "--dialog-files", flag, title]
        if getattr(sys, "frozen", False)
        else [sys.executable, "-c", _FILES_SCRIPT, flag, title]
    )
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            shell=False,
            creationflags=CREATION_FLAGS,
        )
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or "Failed to open file dialog").strip())
        line = (proc.stdout or "").strip().splitlines()[-1]
        data = json.loads(line)
        raw_paths = data.get("paths") or []
        return [os.path.normpath(p) for p in raw_paths if isinstance(p, str) and p]
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("File picker timed out.") from exc
    except (IndexError, json.JSONDecodeError) as exc:
        raise RuntimeError("Could not read file picker result.") from exc


def open_folder(target_path: str) -> None:
    if not target_path or not isinstance(target_path, str):
        raise ValueError("Path is required.")
    path = Path(target_path).expanduser()
    if not path.exists():
        # Only fall back to parent directory for a missing file path (never a bare drive root).
        parent = path.parent
        if path.suffix and parent != path and parent.parent != parent and parent.exists():
            path = parent
        else:
            raise FileNotFoundError(f"Path does not exist: {target_path}")

    resolved = str(path.resolve())
    if os.name == "nt":
        if path.is_file():
            subprocess.Popen(
                ["explorer", f"/select,{resolved}"],
                shell=False,
                creationflags=CREATION_FLAGS,
            )
        else:
            os.startfile(resolved)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", resolved], shell=False)
    else:
        target = resolved if path.is_dir() else str(path.parent.resolve())
        subprocess.Popen(["xdg-open", target], shell=False)
