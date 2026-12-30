"""Results of repositories that can no longer be read. The host is a local one made for this."""

from __future__ import annotations

import json
import logging
import shutil
import threading
import time
from collections.abc import Iterator
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from gitviz import fetch
from gitviz.fetch import CHECKS_NAME, META_SUFFIX, Fetcher, Target
from tests.conftest import GitRepo

Answer = tuple[int, str, str, dict[str, str]]

HOUR, DAY = 3600, 24 * 3600
SIGN_IN: Answer = (401, "text/plain", "Unauthorized", {"WWW-Authenticate": 'Basic realm="x"'})
MISSING: Answer = (404, "text/plain", "Repository not found", {})
PAGE = "<html><h1>The repository was not found</h1></html>"


class Host:
    """Serves one repository, or says something else instead."""

    def __init__(self, folder: Path) -> None:
        self.answer: Answer | None = None
        self.asked = 0
        self.during: Any = None
        host = self

        class Handler(SimpleHTTPRequestHandler):
            def do_GET(self) -> None:
                host.asked += 1
                if host.during:
                    host.during()
                if host.answer is None:
                    super().do_GET()
                    return
                status, kind, text, headers = host.answer
                self.send_response(status)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(text)))
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(text.encode())

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), lambda *a: Handler(*a, directory=str(folder))
        )
        self.name = f"127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


@pytest.fixture
def host(repo: GitRepo, tmp_path: Path) -> Iterator[Host]:
    repo.write("a.txt", "a\n")
    repo.commit("first")
    bare = tmp_path / "www" / "me" / "good.git"
    repo.git("clone", "-q", "--bare", str(repo.path), str(bare))
    repo.git("--git-dir", str(bare), "update-server-info")
    host = Host(tmp_path / "www")
    yield host
    host.server.shutdown()
    host.server.server_close()


class Clock:
    def __init__(self) -> None:
        self.now = 1_800_000_000.0
        self.jumped = 0.0  # what the clock was set forward by

    def time(self) -> float:
        return self.now

    def monotonic(self) -> float:
        return self.now - self.jumped


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    clock = Clock()
    monkeypatch.setattr(fetch, "time", clock)
    return clock


def store(f: Fetcher, target: Target) -> str:
    """A result as an earlier version left it."""
    f.folder.mkdir(exist_ok=True)
    (f.folder / f"{target.key}.json").write_text("{}")
    (f.folder / f"{target.key}{META_SUFFIX}").write_text(
        json.dumps({"key": target.key, "url": target.url})
    )
    return target.key


@pytest.fixture
def fetcher(host: Host, clock: Clock, tmp_path: Path) -> Fetcher:
    return Fetcher(tmp_path / "fetched", {host.name: "http"})


@pytest.fixture
def key(fetcher: Fetcher, host: Host) -> str:
    return store(fetcher, Target("http", host.name, "me/good"))


def kept(f: Fetcher, key: str) -> bool:
    files = [(f.folder / f"{key}{end}").exists() for end in (".json", META_SUFFIX)]
    assert files[0] == files[1]
    assert bool(f.results()) == files[0] == (f.status(key) is not None)
    return files[0]


@pytest.mark.parametrize("answer", [SIGN_IN, MISSING])
def test_two_clear_answers_delete_a_result(
    fetcher: Fetcher,
    key: str,
    host: Host,
    clock: Clock,
    answer: Answer,
    caplog: pytest.LogCaptureFixture,
) -> None:
    (fetcher.folder / ".clone-left").mkdir()
    host.answer = answer
    fetcher._check(key)
    clock.now += HOUR - 1
    fetcher._check(key)
    assert kept(fetcher, key), "less than an hour apart"
    clock.now += 1
    with caplog.at_level(logging.INFO, "gitviz.fetch"):
        fetcher._check(key)
    assert not kept(fetcher, key)
    assert len(caplog.messages) == 1
    assert [p.name for p in fetcher.folder.iterdir()] == [CHECKS_NAME]
    assert json.loads((fetcher.folder / CHECKS_NAME).read_text()) == {}


UNCLEAR: dict[str, Answer] = {
    "server error": (500, "text/plain", "Repository not found", {}),
    "bad gateway": (502, "text/html", PAGE, {}),
    "maintenance": (503, "text/plain", "try later", {"Retry-After": "60"}),
    "rate limit": (429, "text/plain", "too many requests", {}),
    "rate limit as 403": (403, "text/plain", "rate limit exceeded", {}),
    "proxy without its host": (404, "text/plain; charset=utf-8", "404 page not found\n", {}),
    "error page": (404, "text/html", PAGE, {}),
    "moved": (301, "text/plain", "", {"Location": "/me/other.git/info/refs"}),
    "sign-in page": (302, "text/plain", "", {"Location": "/login"}),
    "another page": (200, "text/html", PAGE, {}),
    "nothing": (200, "text/plain", "", {}),
}


@pytest.mark.parametrize("name", UNCLEAR)
def test_other_answers_never_delete(
    fetcher: Fetcher, key: str, host: Host, clock: Clock, name: str
) -> None:
    for answer in (SIGN_IN, UNCLEAR[name], UNCLEAR[name]):
        host.answer = answer
        fetcher._check(key)
        clock.now += 2 * DAY
        assert kept(fetcher, key)
    assert host.asked >= 3


def test_a_host_that_cannot_be_reached_never_deletes(
    fetcher: Fetcher, key: str, host: Host, clock: Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(fetch, "CHECK_TIMEOUT", 0.7)
    host.answer = SIGN_IN
    fetcher._check(key)
    clock.now += DAY

    host.during = lambda: time.sleep(1.5)  # too slow
    assert fetch.can_be_read("git", Target("http", host.name, "me/good"), fetcher._stop) is None
    fetcher._check(key)
    host.during = None
    monkeypatch.setattr(fetch, "CHECK_TIMEOUT", 20)
    for target in (
        Target("https", host.name, "me/good"),  # no TLS there
        Target("http", "host.invalid", "me/good"),
        Target("http", "127.0.0.1:9", "me/good"),
    ):
        assert fetch.can_be_read("git", target, fetcher._stop) is None
    host.server.shutdown()
    host.server.server_close()
    fetcher._check(key)
    clock.now += DAY
    fetcher._check(key)
    assert kept(fetcher, key)


def test_readable_again_starts_over(fetcher: Fetcher, key: str, host: Host, clock: Clock) -> None:
    for answer in (SIGN_IN, None, SIGN_IN):
        host.answer = answer
        fetcher._check(key)
        clock.now += DAY
        assert kept(fetcher, key)
    host.answer = None
    fetcher._check(key)
    assert fetcher._checks[key][1] == 0


def test_a_result_that_is_read_again_stays(
    fetcher: Fetcher, key: str, host: Host, clock: Clock
) -> None:
    host.answer = SIGN_IN
    fetcher._check(key)
    clock.now += DAY
    host.during = lambda: (fetcher.folder / f"{key}.json").write_text("{ }")
    fetcher._check(key)
    assert kept(fetcher, key), "written while the host was asked"
    host.during = lambda: fetcher.submit(f"http://{host.name}/me/good", refresh=True)
    fetcher._check(key)
    assert (fetcher.folder / f"{key}.json").exists(), "waits to be read"


def test_checks_are_spread_and_survive_a_restart(
    fetcher: Fetcher, key: str, host: Host, clock: Clock
) -> None:
    clock.now = (fetcher.folder / f"{key}.json").stat().st_mtime
    elsewhere = store(fetcher, Target("https", "gone.example.org", "a/b"))
    assert fetcher._next_check(clock.now) is None
    assert fetcher._next_check(clock.now + DAY + 1) == key
    clock.now += DAY + 1
    fetcher._check(key)
    assert fetcher._next_check(clock.now + DAY - 1) is None
    host.answer = SIGN_IN
    fetcher._check(key)
    fetcher._check(elsewhere)

    clock.now -= HOUR  # A new process, which counts its own hour.
    again = Fetcher(fetcher.folder, fetcher.hosts)
    clock.now += HOUR
    again._checks = again._load_checks()
    assert again._next_check(clock.now + HOUR - 1) is None
    assert again._next_check(clock.now + HOUR) == key
    clock.now += HOUR
    again._check(key)
    assert not (again.folder / f"{key}.json").exists()
    assert (again.folder / f"{elsewhere}.json").exists(), "its host is not allowed any more"
    assert again._next_check(clock.now + 9 * DAY) is None

    (again.folder / CHECKS_NAME).write_text("[1]")
    assert again._load_checks() == {}


def test_a_clock_that_is_set_does_not_shorten_the_hour(
    fetcher: Fetcher, key: str, host: Host, clock: Clock
) -> None:
    host.answer = SIGN_IN
    fetcher._check(key)
    clock.now += DAY
    clock.jumped = DAY - 60
    fetcher._check(key)
    assert kept(fetcher, key)
    clock.now += HOUR
    fetcher._check(key)
    assert not kept(fetcher, key)


def test_unclear_answers_are_asked_for_once_a_day(
    fetcher: Fetcher, key: str, host: Host, clock: Clock
) -> None:
    host.answer = SIGN_IN
    fetcher._check(key)
    assert fetcher._next_check(clock.now + HOUR) == key
    host.answer = UNCLEAR["rate limit"]
    fetcher._check(key)
    assert fetcher._next_check(clock.now + HOUR) is None
    assert fetcher._next_check(clock.now + DAY) == key


def test_a_failing_check_stops_nothing(
    host: Host, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0

    def fail(*args: object) -> None:
        nonlocal calls
        calls += 1
        raise OSError("no more files")

    monkeypatch.setattr(fetch, "can_be_read", fail)
    f = Fetcher(tmp_path / "fetched", {host.name: "http"})
    store(f, Target("http", host.name, "me/good"))
    f.start()
    host.answer = SIGN_IN
    for number in range(1, 3):
        f.submit(f"http://{host.name}/me/good", refresh=True)
        for _ in range(300):
            if calls == number:
                break
            time.sleep(0.02)
        assert calls == number
    f.stop()
    assert not f._checker.is_alive()


def test_refreshing_and_the_background_delete_too(
    host: Host, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(fetch, "CHECK_PAUSE", 0.05)
    monkeypatch.setattr(fetch, "CONFIRM_AFTER", 0.4)
    f = Fetcher(tmp_path / "fetched", {host.name: "http"})
    configured = tmp_path / "data" / "alpha.json"
    configured.parent.mkdir()
    configured.write_text("{}")
    f.start()
    try:
        url = f"http://{host.name}/me/good"

        def wait(state: str) -> str:
            job = f.submit(url, refresh=True)
            for _ in range(500):
                now = f.status(job.key)
                if now and now.state == state:
                    return job.key
                time.sleep(0.02)
            raise AssertionError(now)

        key = wait("ready")
        host.answer = SIGN_IN
        wait("failed")
        for _ in range(300):
            if not (f.folder / f"{key}.json").exists():
                break
            time.sleep(0.02)
        assert f.results() == []
        host.answer = None
        assert wait("ready") == key, "it can be opened again when it is public again"
        assert configured.exists()
    finally:
        f.stop()
    shutil.rmtree(f.folder)
