"""Thread-safe EventBus (SSE pub/sub) and JobManager with queue, logging, and cancellation."""

from __future__ import annotations

import os
import queue
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Callable

from .config import HistoryStore

MAX_JOB_LOGS = 250
TERMINAL_STATUSES = {"completed", "failed", "cancelled"}
CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def terminate_process(proc: subprocess.Popen[Any] | None) -> None:
    """Gracefully terminate a subprocess and its children on Windows/POSIX."""
    if proc is None or proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=5,
                shell=False,
                creationflags=CREATION_FLAGS,
            )
            return
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except (OSError, subprocess.SubprocessError):
        try:
            proc.kill()
        except OSError:
            pass


class EventBus:
    """Thread-safe fan-out bus for Server-Sent Events."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: set[queue.Queue[tuple[str, Any]]] = set()

    def subscribe(self) -> queue.Queue[tuple[str, Any]]:
        q: queue.Queue[tuple[str, Any]] = queue.Queue(maxsize=256)
        with self._lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue[tuple[str, Any]]) -> None:
        with self._lock:
            self._subscribers.discard(q)

    def publish(self, event_type: str, payload: Any) -> None:
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait((event_type, payload))
            except queue.Full:
                # Drop oldest event so slow clients never block workers
                try:
                    q.get_nowait()
                except queue.Empty:
                    pass
                try:
                    q.put_nowait((event_type, payload))
                except queue.Full:
                    pass


class JobCancelledError(Exception):
    """Raised internally when a job is cancelled by the user or shutdown."""


class JobContext:
    """Handle passed to worker functions to update progress, emit logs, and manage subprocesses."""

    def __init__(self, manager: JobManager, job_id: str) -> None:
        self._manager = manager
        self.job_id = job_id

    @property
    def cancelled(self) -> bool:
        return self._manager.is_cancelled(self.job_id)

    def raise_if_cancelled(self) -> None:
        if self.cancelled:
            raise JobCancelledError("Job cancelled by user.")

    def set_process(self, proc: subprocess.Popen[Any] | None) -> None:
        self._manager.set_process(self.job_id, proc)

    def log(self, line: str) -> None:
        text = line.rstrip("\r\n")
        if text:
            self._manager.append_log(self.job_id, text)

    def update(
        self,
        *,
        progress: float | None = None,
        speed: str | None = None,
        eta: str | None = None,
        title: str | None = None,
        output_path: str | None = None,
        meta_patch: dict[str, Any] | None = None,
        force_emit: bool = False,
    ) -> None:
        self._manager.update_job_fields(
            self.job_id,
            progress=progress,
            speed=speed,
            eta=eta,
            title=title,
            output_path=output_path,
            meta_patch=meta_patch,
            force_emit=force_emit,
        )


JobRunner = Callable[[JobContext], str | None]


class JobManager:
    """Manages queued, running, and recently finished jobs plus history persistence."""

    def __init__(
        self,
        event_bus: EventBus,
        history_store: HistoryStore,
        max_workers: int = 3,
    ) -> None:
        self._bus = event_bus
        self._history = history_store
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._order: list[str] = []  # newest first
        self._cancel_flags: set[str] = set()
        self._procs: dict[str, subprocess.Popen[Any]] = {}
        self._pending_runners: dict[str, JobRunner] = {}
        self._last_emit: dict[str, float] = {}
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="media-job")
        self._shutting_down = False

    def _snapshot_locked(self, job_id: str, include_logs: bool = True) -> dict[str, Any] | None:
        job = self._jobs.get(job_id)
        if not job:
            return None
        snap = dict(job)
        snap["meta"] = dict(job.get("meta") or {})
        if include_logs:
            snap["logs"] = list(job.get("logs") or [])
        else:
            snap["logs"] = list((job.get("logs") or [])[-30:])
        return snap

    def _emit_job(self, job_id: str, *, force: bool = False) -> None:
        now = time.monotonic()
        with self._lock:
            last = self._last_emit.get(job_id, 0.0)
            if not force and (now - last) < 0.25:
                return
            self._last_emit[job_id] = now
            snap = self._snapshot_locked(job_id, include_logs=False)
        if snap is not None:
            self._bus.publish("job_update", snap)

    def submit(
        self,
        *,
        tool: str,
        kind: str,
        title: str,
        output_dir: str,
        runner: JobRunner,
        meta: dict[str, Any] | None = None,
        start_immediately: bool = True,
    ) -> dict[str, Any]:
        job_id = str(uuid.uuid4())
        job_meta = dict(meta or {})
        if not start_immediately:
            job_meta["staged"] = True
        job: dict[str, Any] = {
            "id": job_id,
            "tool": tool,
            "kind": kind,
            "title": title,
            "status": "queued",
            "progress": 0.0,
            "speed": "",
            "eta": "",
            "output_path": "",
            "output_dir": output_dir,
            "error": None,
            "logs": [],
            "created_at": utc_now_iso(),
            "started_at": None,
            "finished_at": None,
            "meta": job_meta,
        }
        with self._lock:
            self._jobs[job_id] = job
            self._order.insert(0, job_id)
            if not start_immediately:
                self._pending_runners[job_id] = runner
            snap = self._snapshot_locked(job_id)
        self._emit_job(job_id, force=True)
        if start_immediately:
            self._executor.submit(self._run_job, job_id, runner)
        return snap or job

    def start_queue(self) -> list[str]:
        """Start all staged (held) queued jobs in FIFO creation order."""
        to_start: list[tuple[str, JobRunner]] = []
        with self._lock:
            # _order is newest-first; iterate reversed so earlier additions start first.
            for job_id in reversed(self._order):
                runner = self._pending_runners.pop(job_id, None)
                if runner is None:
                    continue
                job = self._jobs.get(job_id)
                if not job or job["status"] != "queued" or job_id in self._cancel_flags:
                    continue
                job["meta"].pop("staged", None)
                to_start.append((job_id, runner))
        started_ids: list[str] = []
        for job_id, runner in to_start:
            self._emit_job(job_id, force=True)
            self._executor.submit(self._run_job, job_id, runner)
            started_ids.append(job_id)
        return started_ids

    def _run_job(self, job_id: str, runner: JobRunner) -> None:
        with self._lock:
            if job_id not in self._jobs:
                return
            if job_id in self._cancel_flags or self._shutting_down:
                self._finish_locked(job_id, "cancelled", error="Cancelled before start.")
                should_emit = True
            else:
                self._jobs[job_id]["status"] = "running"
                self._jobs[job_id]["started_at"] = utc_now_iso()
                should_emit = False
        if should_emit:
            self._finalize_events(job_id)
            return

        self._emit_job(job_id, force=True)
        ctx = JobContext(self, job_id)
        try:
            output_path = runner(ctx)
            with self._lock:
                if job_id in self._cancel_flags:
                    self._finish_locked(job_id, "cancelled", error="Cancelled by user.")
                else:
                    if output_path:
                        self._jobs[job_id]["output_path"] = output_path
                    self._jobs[job_id]["progress"] = 100.0
                    self._jobs[job_id]["speed"] = ""
                    self._jobs[job_id]["eta"] = ""
                    self._finish_locked(job_id, "completed", error=None)
        except JobCancelledError:
            with self._lock:
                self._finish_locked(job_id, "cancelled", error="Cancelled by user.")
        except Exception as exc:
            with self._lock:
                if job_id in self._cancel_flags:
                    self._finish_locked(job_id, "cancelled", error="Cancelled by user.")
                else:
                    self._finish_locked(job_id, "failed", error=str(exc) or exc.__class__.__name__)
        finally:
            with self._lock:
                self._procs.pop(job_id, None)
            self._finalize_events(job_id)

    def _finish_locked(self, job_id: str, status: str, error: str | None) -> None:
        job = self._jobs.get(job_id)
        if not job:
            return
        job["status"] = status
        job["error"] = error
        job["finished_at"] = utc_now_iso()
        job["speed"] = ""
        job["eta"] = ""

    def _finalize_events(self, job_id: str) -> None:
        with self._lock:
            snap = self._snapshot_locked(job_id, include_logs=True)
        if snap is not None:
            self._history.add(snap)
            self._emit_job(job_id, force=True)
            self._bus.publish("history_update", {"count": self._history.count()})

    def is_cancelled(self, job_id: str) -> bool:
        with self._lock:
            return job_id in self._cancel_flags or self._shutting_down

    def set_process(self, job_id: str, proc: subprocess.Popen[Any] | None) -> None:
        with self._lock:
            if proc is None:
                self._procs.pop(job_id, None)
                return
            self._procs[job_id] = proc
            already_cancelled = job_id in self._cancel_flags or self._shutting_down
        if already_cancelled:
            terminate_process(proc)

    def append_log(self, job_id: str, line: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            logs = job["logs"]
            logs.append(line)
            if len(logs) > MAX_JOB_LOGS:
                del logs[: len(logs) - MAX_JOB_LOGS]
        self._bus.publish("job_log", {"id": job_id, "line": line})

    def update_job_fields(
        self,
        job_id: str,
        *,
        progress: float | None = None,
        speed: str | None = None,
        eta: str | None = None,
        title: str | None = None,
        output_path: str | None = None,
        meta_patch: dict[str, Any] | None = None,
        force_emit: bool = False,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job["status"] in TERMINAL_STATUSES:
                return
            if progress is not None:
                job["progress"] = round(max(0.0, min(100.0, float(progress))), 2)
            if speed is not None:
                job["speed"] = speed
            if eta is not None:
                job["eta"] = eta
            if title is not None:
                job["title"] = title
            if output_path is not None:
                job["output_path"] = output_path
            if meta_patch:
                job["meta"].update(meta_patch)
        self._emit_job(job_id, force=force_emit)

    def list_jobs(self) -> list[dict[str, Any]]:
        with self._lock:
            out: list[dict[str, Any]] = []
            for job_id in self._order:
                snap = self._snapshot_locked(job_id, include_logs=True)
                if snap is not None:
                    out.append(snap)
            return out

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._snapshot_locked(job_id, include_logs=True)

    def has_active_job_for_tool(self, tool_name: str) -> bool:
        with self._lock:
            for job in self._jobs.values():
                if job.get("status") in {"queued", "running"} and job.get("tool") == tool_name:
                    return True
            return False

    def cancel_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            if job["status"] in TERMINAL_STATUSES:
                return self._snapshot_locked(job_id, include_logs=True)
            self._cancel_flags.add(job_id)
            self._pending_runners.pop(job_id, None)
            proc = self._procs.get(job_id)
            status = job["status"]
            if status == "queued":
                self._finish_locked(job_id, "cancelled", error="Cancelled by user.")
            snap = self._snapshot_locked(job_id, include_logs=True)
        if proc is not None:
            threading.Thread(target=terminate_process, args=(proc,), daemon=True).start()
        if status == "queued":
            self._finalize_events(job_id)
        else:
            self._emit_job(job_id, force=True)
        return snap

    def delete_job(self, job_id: str) -> tuple[bool, str | None]:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return False, "NOT_FOUND"
            if job["status"] not in TERMINAL_STATUSES:
                return False, "ACTIVE"
            self._jobs.pop(job_id, None)
            self._pending_runners.pop(job_id, None)
            self._cancel_flags.discard(job_id)
            self._last_emit.pop(job_id, None)
            if job_id in self._order:
                self._order.remove(job_id)
        self._bus.publish("job_removed", {"id": job_id})
        return True, None

    def clear_finished(self) -> int:
        removed: list[str] = []
        with self._lock:
            for job_id in list(self._order):
                job = self._jobs.get(job_id)
                if job and job["status"] in TERMINAL_STATUSES:
                    removed.append(job_id)
                    self._jobs.pop(job_id, None)
                    self._cancel_flags.discard(job_id)
                    self._last_emit.pop(job_id, None)
                    self._order.remove(job_id)
        for job_id in removed:
            self._bus.publish("job_removed", {"id": job_id})
        return len(removed)

    def shutdown(self) -> None:
        with self._lock:
            self._shutting_down = True
            procs = list(self._procs.values())
        for proc in procs:
            terminate_process(proc)
        self._executor.shutdown(wait=False, cancel_futures=True)
