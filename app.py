"""Entrypoint for Video Downloader & Converter (native desktop window + local backend)."""

from __future__ import annotations

import argparse
import os
import sys
import threading
import webbrowser

from backend.server import AppContext, MediaStudioServer

APP_TITLE = "Video Downloader & Converter"


def _safe_print(msg: str, *, err: bool = False) -> None:
    """Print safely even under PyInstaller --noconsole where stdout/stderr can be None."""
    stream = sys.stderr if err else sys.stdout
    if stream is None:
        return
    try:
        print(msg, file=stream, flush=True)
    except Exception:
        pass


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=f"{APP_TITLE} — desktop app for downloading and converting media",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Internal host interface to bind (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help="Internal port to bind (default: 0 = auto-select free port; browser mode uses 8765)",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Run headless without opening a window or browser",
    )
    parser.add_argument(
        "--browser",
        action="store_true",
        help="Open in the default web browser instead of a native app window",
    )
    return parser.parse_args(argv)


def _try_import_webview():
    try:
        import webview  # type: ignore[import-not-found]

        return webview
    except Exception:
        return None


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    if raw and raw[0] == "--dialog-folder":
        from backend.dialogs import run_folder_dialog_cli

        return run_folder_dialog_cli(raw[1] if len(raw) > 1 else "")
    if raw and raw[0] == "--dialog-files":
        from backend.dialogs import run_files_dialog_cli

        multiple = (raw[1] == "1") if len(raw) > 1 else True
        title = raw[2] if len(raw) > 2 else "Select media file(s)"
        return run_files_dialog_cli(multiple=multiple, title=title)

    args = parse_args(raw)
    if args.port < 0 or args.port > 65535:
        _safe_print(f"Error: invalid port {args.port}", err=True)
        return 2

    webview = None if (args.no_browser or args.browser) else _try_import_webview()
    use_native_window = webview is not None

    bind_port = args.port
    if bind_port == 0 and not use_native_window:
        bind_port = 8765

    ctx = AppContext()
    try:
        server = MediaStudioServer((args.host, bind_port), ctx)
    except OSError as exc:
        _safe_print(f"Error: could not start local engine — {exc}", err=True)
        ctx.shutdown()
        return 1

    actual_port = server.server_address[1]
    url = f"http://{args.host}:{actual_port}"

    if use_native_window and webview is not None:
        server_thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.25},
            daemon=True,
        )
        server_thread.start()
        try:
            webview.create_window(
                APP_TITLE,
                url,
                width=1240,
                height=820,
                min_size=(920, 640),
                background_color="#090d16",
                text_select=True,
            )
            webview.start(debug=bool(os.environ.get("VDC_DEBUG")))
        finally:
            try:
                server.shutdown()
            except Exception:
                pass
            ctx.shutdown()
            server.server_close()
        return 0

    _safe_print(f"{APP_TITLE} running at {url}")
    _safe_print("Press Ctrl+C to stop.")

    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        _safe_print("\nShutting down...")
    finally:
        ctx.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
