"""CLI entrypoint for Media Studio (yt-dlp + FFmpeg local web GUI)."""

from __future__ import annotations

import argparse
import sys
import threading
import webbrowser

from backend.server import AppContext, MediaStudioServer


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Media Studio — local web GUI for yt-dlp and FFmpeg",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Host interface to bind (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8765,
        help="Port to bind (default: 8765)",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Do not automatically open the browser on startup",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.port < 1 or args.port > 65535:
        print(f"Error: invalid port {args.port}", file=sys.stderr)
        return 2

    ctx = AppContext()
    try:
        server = MediaStudioServer((args.host, args.port), ctx)
    except OSError as exc:
        print(f"Error: could not bind to http://{args.host}:{args.port} — {exc}", file=sys.stderr)
        ctx.shutdown()
        return 1

    url = f"http://{args.host}:{args.port}"
    print(f"Media Studio running at {url}", flush=True)
    print("Press Ctrl+C to stop.", flush=True)

    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("\nShutting down Media Studio...", flush=True)
    finally:
        ctx.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
