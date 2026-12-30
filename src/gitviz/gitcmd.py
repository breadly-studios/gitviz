"""Run a git command that only reads, with limits on time and output size."""

from __future__ import annotations

import contextlib
import os
import resource
import signal
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import IO

MAX_OUTPUT_BYTES = 512 * 1024 * 1024
_CHUNK = 1024 * 1024
_STDERR_SHOWN = 2000
MAX_STDERR_BYTES = 1024 * 1024
WATCH_EVERY = 0.3  # seconds between two looks at a running git


class GitError(Exception):
    """git could not be run, failed, or went over a limit."""


class GitDiskFullError(GitError):
    """Too little space is left on the disk."""


class GitTooLargeError(GitError):
    """The output went over the size limit."""


class GitTimeoutError(GitError):
    """The command went over the time limit."""


def _kill(proc: subprocess.Popen[bytes]) -> None:
    """Kill git and the helpers it started, unless git has already been waited for."""
    if proc.poll() is None:
        os.killpg(proc.pid, signal.SIGKILL)


def limit_memory(pid: int, max_bytes: int) -> None:
    """Limit the memory of a git that was just started, and of the helpers it starts.

    From outside, because Python may not run code between fork and exec in a program with
    threads. The packs that git maps into its memory don't count, only what it writes to.
    """
    if hasattr(resource, "prlimit"):  # Linux
        # It may be done already, or have a lower limit that cannot be raised.
        with contextlib.suppress(OSError, ValueError):
            resource.prlimit(pid, resource.RLIMIT_DATA, (max_bytes, max_bytes))


def _wait_unreaped(proc: subprocess.Popen[bytes]) -> None:
    """Wait for git to end, but leave its number taken, so that no kill can hit another one."""
    if not hasattr(os, "waitid"):  # macOS
        return
    with contextlib.suppress(ChildProcessError):
        os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)


def tree_size(root: Path) -> int:
    total = 0
    for folder, _, names in os.walk(root):
        for name in names:
            try:
                total += (Path(folder) / name).lstat().st_size
            except OSError:
                continue  # git renames and removes temporary files while we look
    return total


class _Watcher:
    """Kills a git that goes over a limit, and keeps the reason."""

    def __init__(
        self,
        proc: subprocess.Popen[bytes],
        stderr: IO[bytes],
        timeout: float | None,
        check: Callable[[], None] | None,
    ) -> None:
        self._proc = proc
        self._stderr = stderr
        self._timeout = timeout
        self._check = check
        self._deadline = None if timeout is None else time.monotonic() + timeout
        self._done = threading.Event()
        self._thread = threading.Thread(target=self._run, name="git-watch", daemon=True)
        self.error: GitError | None = None

    def __enter__(self) -> _Watcher:
        self._thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self._done.set()
        self._thread.join()

    def _look(self) -> None:
        if self._deadline is not None and time.monotonic() >= self._deadline:
            raise GitTimeoutError(f"git timed out after {self._timeout:g} s")
        if os.fstat(self._stderr.fileno()).st_size > MAX_STDERR_BYTES:
            raise GitError("git wrote too many messages")
        if self._check:
            self._check()

    def _run(self) -> None:
        pause = 0.0
        while not self._done.wait(pause):
            try:
                self._look()
            except (GitError, OSError) as err:
                self.error = err if isinstance(err, GitError) else GitError(str(err))
                # Also when git itself is done: a helper that is left can hold its output open,
                # and the reader would wait for that. Git is not reaped before the reader ends.
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(self._proc.pid, signal.SIGKILL)
                return
            pause = WATCH_EVERY
            if self._deadline is not None:
                pause = min(pause, max(0.0, self._deadline - time.monotonic()))


def run_capped(
    cmd: Sequence[str],
    *,
    env: Mapping[str, str] | None = None,
    timeout: float | None = None,
    stdin: bytes = b"",
    max_bytes: int = MAX_OUTPUT_BYTES,
    max_memory: int | None = None,
    check: Callable[[], None] | None = None,
) -> bytes:
    """Return stdout. The process is killed after ``timeout`` seconds or ``max_bytes``.

    ``max_memory`` applies to git and each of its helpers. ``check`` is called again and again
    while git runs, in another thread, and stops it by raising a GitError.
    """
    # stdin and stderr are files, so neither can fill a pipe and block git while we read.
    with tempfile.TemporaryFile() as in_file, tempfile.TemporaryFile() as err_file:
        in_file.write(stdin)
        in_file.seek(0)
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=in_file,
                stdout=subprocess.PIPE,
                stderr=err_file,
                env=env,
                start_new_session=True,  # so that git's helpers can be killed with it
            )
        except FileNotFoundError as err:
            raise GitError(f"git executable not found: {cmd[0]!r}") from err
        except OSError as err:
            raise GitError(f"could not run git: {err}") from err
        if max_memory is not None:
            limit_memory(proc.pid, max_memory)
        chunks: list[bytes] = []
        size = 0
        with proc:
            try:
                with _Watcher(proc, err_file, timeout, check) as watcher:
                    assert proc.stdout is not None
                    while chunk := proc.stdout.read(_CHUNK):
                        size += len(chunk)
                        if size > max_bytes:
                            raise GitTooLargeError(
                                f"the output is too large (over {max_bytes >> 20} MB)"
                            )
                        chunks.append(chunk)
                    _wait_unreaped(proc)
                proc.wait()
            finally:
                _kill(proc)
        if watcher.error is not None:
            raise watcher.error
        if proc.returncode != 0:
            err_file.seek(0)
            detail = err_file.read(_STDERR_SHOWN).decode("utf-8", errors="replace").strip()
            raise GitError(f"failed with exit code {proc.returncode}: {detail}")
    return b"".join(chunks)
