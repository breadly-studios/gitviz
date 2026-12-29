"""Run a git command that only reads, with limits on time and output size."""

from __future__ import annotations

import contextlib
import os
import signal
import subprocess
import tempfile
import threading
from collections.abc import Mapping, Sequence

MAX_OUTPUT_BYTES = 512 * 1024 * 1024
_CHUNK = 1024 * 1024
_STDERR_SHOWN = 2000


class GitError(Exception):
    """git could not be run, failed, or went over a limit."""


class GitTooLargeError(GitError):
    """The output went over the size limit."""


class GitTimeoutError(GitError):
    """The command went over the time limit."""


def _kill(proc: subprocess.Popen[bytes]) -> None:
    """Kill git and the helpers it started, unless git has already been waited for."""
    if proc.poll() is None:
        os.killpg(proc.pid, signal.SIGKILL)


def run_capped(
    cmd: Sequence[str],
    *,
    env: Mapping[str, str] | None = None,
    timeout: float | None = None,
    stdin: bytes = b"",
    max_bytes: int = MAX_OUTPUT_BYTES,
) -> bytes:
    """Return stdout. The process is killed after ``timeout`` seconds or ``max_bytes``."""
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
        timed_out = threading.Event()

        def expire() -> None:
            timed_out.set()
            # Also when git itself is done: a helper that is left can hold its output open,
            # and the loop below would wait for that. Git is not reaped before the loop ends.
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)

        timer = threading.Timer(timeout, expire) if timeout is not None else None
        chunks: list[bytes] = []
        size = 0
        with proc:
            if timer:
                timer.daemon = True
                timer.start()
            try:
                assert proc.stdout is not None
                while chunk := proc.stdout.read(_CHUNK):
                    size += len(chunk)
                    if size > max_bytes:
                        raise GitTooLargeError(
                            f"the history is too large (over {max_bytes >> 20} MB)"
                        )
                    chunks.append(chunk)
                proc.wait()
            finally:
                if timer:
                    timer.cancel()
                _kill(proc)
        if timed_out.is_set():
            raise GitTimeoutError(f"git timed out after {timeout:g} s")
        if proc.returncode != 0:
            err_file.seek(0)
            detail = err_file.read(_STDERR_SHOWN).decode("utf-8", errors="replace").strip()
            raise GitError(f"failed with exit code {proc.returncode}: {detail}")
    return b"".join(chunks)
