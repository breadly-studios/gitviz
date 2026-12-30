"""Limits of a running git, tried with small programs in its place."""

from __future__ import annotations

import logging
import sys
import time
from pathlib import Path

import pytest

from gitviz import gitcmd
from gitviz.gitcmd import GitError, GitTimeoutError, GitTooLargeError, run_capped
from gitviz.logs import LogFormatter


def python(code: str) -> list[str]:
    return [sys.executable, "-c", code]


def test_output_and_time() -> None:
    assert run_capped(python("print(input())"), stdin=b"hello\n", timeout=30) == b"hello\n"
    with pytest.raises(GitTooLargeError):
        run_capped(python("print('x' * 5000)"), max_bytes=1000)
    start = time.monotonic()
    with pytest.raises(GitTimeoutError):
        run_capped(python("import time; time.sleep(30)"), timeout=0.5)
    assert time.monotonic() - start < 10


@pytest.mark.skipif(sys.platform != "linux", reason="only Linux can do this from outside")
def test_memory_also_of_helpers() -> None:
    take = "import time; time.sleep(0.5); x = bytearray({} << 20)"
    assert run_capped(python(take.format(20)), max_memory=200 << 20) == b""
    with pytest.raises(GitError, match="MemoryError"):
        run_capped(python(take.format(400)), max_memory=200 << 20)
    helper = f"import subprocess, sys; {take.format(1)}; "
    helper += f"sys.exit(subprocess.call([sys.executable, '-c', {take.format(400)!r}]))"
    with pytest.raises(GitError, match="MemoryError"):
        run_capped(python(helper), max_memory=200 << 20)


def test_messages_are_limited(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gitcmd, "MAX_STDERR_BYTES", 1000)
    code = "import sys, time; sys.stderr.write('x' * 5000); sys.stderr.flush(); time.sleep(30)"
    with pytest.raises(GitError, match="too many messages"):
        run_capped(python(code), timeout=20)


def test_a_check_stops_git(tmp_path: Path) -> None:
    def check() -> None:
        if gitcmd.tree_size(tmp_path) > 1000:
            raise GitError("grown")

    file = tmp_path / "x"
    code = f"import time; open({str(file)!r}, 'w').write('x' * 5000); time.sleep(30)"
    with pytest.raises(GitError, match="grown"):
        run_capped(python(code), timeout=20, check=check)


def test_a_check_that_fails_stops_git() -> None:
    def check() -> None:
        raise OSError("no such disk")

    with pytest.raises(GitError, match="no such disk"):
        run_capped(python("import time; time.sleep(30)"), check=check)


def test_log_lines_cannot_be_faked() -> None:
    formatter = LogFormatter("%(levelname)s %(message)s")
    record = logging.LogRecord(
        "x", logging.INFO, "", 0, "a\nERROR b\x1b[2J\x85\u202e\\ é", (), None
    )
    assert formatter.format(record) == r"INFO a\x0aERROR b\x1b[2J\x85\u202e\ é"
    try:
        raise ValueError("one\nERROR two\x1b")
    except ValueError:
        record.exc_info = sys.exc_info()
    lines = formatter.format(record).split("\n")
    assert all(line.startswith("  ") for line in lines[1:])
    assert lines[-1] == r"  ERROR two\x1b"
