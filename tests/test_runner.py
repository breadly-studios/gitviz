"""Behavior tests for the long-running mirror and extract runner."""

from __future__ import annotations

import base64
import json
import logging
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest

from gitviz import runner
from gitviz.runner import (
    Config,
    ConfigError,
    ListError,
    State,
    check_health,
    file_name,
    load_config,
    run_cycle,
)
from gitviz.server import build_server, keep_newest

from .conftest import BASE_TIME, GitRepo

OWNER = "homelab"
SENTINEL_TOKEN = "sentinel-token-7f3a9c"  # fake, not a secret; used to detect leaks


# --- fixtures ---------------------------------------------------------------


class Forge:
    """A directory laid out like a git server: <root>/<owner>/<name>.git bare repos."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.work: dict[str, GitRepo] = {}

    def add(self, name: str, commits: int = 1) -> GitRepo:
        work_path = self.root.parent / "work" / name
        work_path.mkdir(parents=True)
        work = GitRepo(work_path)
        for i in range(commits):
            work.write(f"f{i}.txt", f"{i}\n")
            work.commit(f"commit {i}")
        self.work[name] = work
        self.publish(name)
        return work

    def bare_path(self, name: str) -> Path:
        return self.root / OWNER / f"{name}.git"

    def publish(self, name: str) -> None:
        """(Re)create the bare repository from the working repository."""
        bare = self.bare_path(name)
        if bare.exists():
            self.work[name].git("push", "-q", "--mirror", str(bare))
        else:
            bare.parent.mkdir(parents=True, exist_ok=True)
            self.work[name].git("clone", "-q", "--bare", str(self.work[name].path), str(bare))
        # Needed only for the dumb HTTP test server.
        self.work[name].git("--git-dir", str(bare), "update-server-info")


@pytest.fixture
def forge(tmp_path: Path) -> Forge:
    root = tmp_path / "forge"
    root.mkdir()
    return Forge(root)


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    path = tmp_path / "data"
    path.mkdir()
    return path


def make_config(forge: Forge, data_dir: Path, *repos: str, **overrides: Any) -> Config:
    env = {
        "GITVIZ_REPOS": ",".join(repos),
        "GITVIZ_GIT_BASE_URL": forge.root.as_uri(),
        "GITVIZ_OWNER": OWNER,
        "GITVIZ_DATA_DIR": str(data_dir),
    }
    env.update(overrides)
    return load_config(env)


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


# --- configuration ----------------------------------------------------------


REQUIRED = {
    "GITVIZ_REPOS": "a,b",
    "GITVIZ_GIT_BASE_URL": "https://git.example.invalid",
    "GITVIZ_OWNER": OWNER,
}


def test_config_defaults() -> None:
    cfg = load_config(REQUIRED)

    assert cfg.repos == ("a", "b")
    assert cfg.base_url == "https://git.example.invalid"
    assert cfg.owner == OWNER
    assert cfg.interval == 3600
    assert cfg.max_commits == 20000
    assert cfg.data_dir == Path("/data")
    assert cfg.run_once is False
    assert cfg.token is None
    assert cfg.branch == "HEAD"


def test_config_parses_values() -> None:
    cfg = load_config(
        {
            **REQUIRED,
            "GITVIZ_REPOS": " loaf_fuel , avs-discordbot ,,",
            "GITVIZ_GIT_BASE_URL": "https://git.example.invalid/",
            "GITVIZ_INTERVAL": "60",
            "GITVIZ_RUN_ONCE": "1",
            "GITVIZ_DATA_DIR": "/tmp/x",
        }
    )

    assert cfg.repos == ("loaf_fuel", "avs-discordbot")
    assert cfg.base_url == "https://git.example.invalid"
    assert cfg.interval == 60
    assert cfg.run_once is True
    assert cfg.data_dir == Path("/tmp/x")


@pytest.mark.parametrize("missing", ["GITVIZ_GIT_BASE_URL", "GITVIZ_OWNER"])
def test_missing_required_config_is_an_error(missing: str) -> None:
    env = {k: v for k, v in REQUIRED.items() if k != missing}
    with pytest.raises(ConfigError, match=missing):
        load_config(env)


@pytest.mark.parametrize("missing", ["GITVIZ_GIT_BASE_URL", "GITVIZ_OWNER"])
def test_blank_required_config_is_an_error(missing: str) -> None:
    with pytest.raises(ConfigError, match=missing):
        load_config({**REQUIRED, missing: "  "})


@pytest.mark.parametrize("name", ["../etc", "a/b", ".hidden", "index", "x.git", "a b", "-x"])
def test_unsafe_repo_names_are_rejected(name: str) -> None:
    with pytest.raises(ConfigError, match="GITVIZ_REPOS"):
        load_config({**REQUIRED, "GITVIZ_REPOS": f"ok,{name}"})


def test_duplicate_repo_names_are_rejected() -> None:
    with pytest.raises(ConfigError, match="duplicate"):
        load_config({**REQUIRED, "GITVIZ_REPOS": "a,b,a"})


@pytest.mark.parametrize("owner", ["../x", "a/b", ".x"])
def test_unsafe_owner_is_rejected(owner: str) -> None:
    with pytest.raises(ConfigError, match="GITVIZ_OWNER"):
        load_config({**REQUIRED, "GITVIZ_OWNER": owner})


@pytest.mark.parametrize("value", ["abc", "0", "-5", "1.5"])
def test_bad_interval_is_rejected(value: str) -> None:
    with pytest.raises(ConfigError, match="GITVIZ_INTERVAL"):
        load_config({**REQUIRED, "GITVIZ_INTERVAL": value})


def test_credentials_in_base_url_are_rejected() -> None:
    with pytest.raises(ConfigError, match="GITVIZ_FORGEJO_TOKEN"):
        url = "https://user:secret@example.org"  # not a secret
        load_config({**REQUIRED, "GITVIZ_GIT_BASE_URL": url})


def test_token_is_not_in_config_repr() -> None:
    cfg = load_config({**REQUIRED, "GITVIZ_FORGEJO_TOKEN": SENTINEL_TOKEN})

    assert cfg.token == SENTINEL_TOKEN
    assert SENTINEL_TOKEN not in repr(cfg)


@pytest.mark.parametrize(
    "bad", ["abc\ndef", "abc\rdef", "abc\x00def", "abc\x1bdef", "abc\x7fdef", "abc\x85def"]
)
def test_token_with_control_characters_is_rejected(bad: str) -> None:
    token = "secret-" + bad
    with pytest.raises(ConfigError, match="GITVIZ_FORGEJO_TOKEN") as info:
        load_config({**REQUIRED, "GITVIZ_FORGEJO_TOKEN": token})
    assert "secret" not in str(info.value)
    assert token not in str(info.value)


@pytest.mark.parametrize(
    "bad", ["abc\ndef", "abc\rdef", "abc\x00def", "abc\x1bdef", "abc\x7fdef", "abc\x85def"]
)
def test_username_with_control_characters_is_rejected(bad: str) -> None:
    with pytest.raises(ConfigError, match="GITVIZ_GIT_USERNAME"):
        load_config({**REQUIRED, "GITVIZ_GIT_USERNAME": bad})


# --- one cycle --------------------------------------------------------------


def test_cycle_writes_one_json_per_repo_and_an_index(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha", commits=2)
    forge.add("beta", commits=3)
    cfg = make_config(forge, data_dir, "alpha", "beta")

    failed = run_cycle(cfg, threading.Event())

    assert failed == []
    alpha = read_json(data_dir / "out" / "alpha.json")
    beta = read_json(data_dir / "out" / "beta.json")
    assert alpha["repo"] == "alpha"
    assert len(alpha["commits"]) == 2
    assert beta["repo"] == "beta"
    assert len(beta["commits"]) == 3
    assert (data_dir / "repos" / "alpha.git" / "HEAD").is_file()

    index = read_json(data_dir / "out" / "index.json")
    assert index == [
        {
            "name": "alpha",
            "commits": 2,
            "first": "2023-11-14T22:14:20Z",
            "last": "2023-11-14T22:15:20Z",
            "generated": alpha["generated"],
        },
        {
            "name": "beta",
            "commits": 3,
            "first": "2023-11-14T22:14:20Z",
            "last": "2023-11-14T22:16:20Z",
            "generated": beta["generated"],
        },
    ]


def test_plain_path_base_url_works(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    cfg = make_config(forge, data_dir, "alpha", GITVIZ_GIT_BASE_URL=str(forge.root))

    assert run_cycle(cfg, threading.Event()) == []
    assert (data_dir / "out" / "alpha.json").is_file()


def test_second_cycle_fetches_new_commits(forge: Forge, data_dir: Path) -> None:
    work = forge.add("alpha", commits=1)
    cfg = make_config(forge, data_dir, "alpha")
    run_cycle(cfg, threading.Event())

    work.write("new.txt", "new\n")
    work.commit("later")
    forge.publish("alpha")
    assert run_cycle(cfg, threading.Event()) == []

    doc = read_json(data_dir / "out" / "alpha.json")
    assert [c["msg"] for c in doc["commits"]] == ["commit 0", "later"]
    assert read_json(data_dir / "out" / "index.json")[0]["commits"] == 2


def test_failing_repo_keeps_previous_json_and_others_continue(
    forge: Forge, data_dir: Path, caplog: pytest.LogCaptureFixture
) -> None:
    forge.add("alpha")
    beta = forge.add("beta")
    cfg = make_config(forge, data_dir, "alpha", "beta")
    run_cycle(cfg, threading.Event())
    old_alpha = (data_dir / "out" / "alpha.json").read_bytes()

    # alpha disappears from the server; beta gets a new commit.
    subprocess.run(["rm", "-rf", str(forge.bare_path("alpha"))], check=True)
    beta.write("more.txt", "more\n")
    beta.commit("more")
    forge.publish("beta")
    with caplog.at_level(logging.ERROR, logger="gitviz"):
        failed = run_cycle(cfg, threading.Event())

    assert failed == ["alpha"]
    assert (data_dir / "out" / "alpha.json").read_bytes() == old_alpha
    assert len(read_json(data_dir / "out" / "beta.json")["commits"]) == 2
    assert [e["name"] for e in read_json(data_dir / "out" / "index.json")] == ["alpha", "beta"]
    assert any("alpha" in r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR)


def test_repo_that_never_succeeded_is_not_in_index(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    cfg = make_config(forge, data_dir, "missing", "alpha")

    failed = run_cycle(cfg, threading.Event())

    assert failed == ["missing"]
    assert not (data_dir / "out" / "missing.json").exists()
    assert not (data_dir / "repos" / "missing.git").exists()
    assert [e["name"] for e in read_json(data_dir / "out" / "index.json")] == ["alpha"]
    leftovers = [p.name for p in (data_dir / "repos").iterdir()]
    assert leftovers == ["alpha.git"]


def test_unexpected_error_in_one_repo_does_not_stop_the_others(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    forge.add("alpha")
    forge.add("beta")
    real = runner.read_history

    def broken(cfg: Config, mirror: Path) -> Any:
        if mirror.name == "alpha.git":
            raise ValueError("a surprise")
        return real(cfg, mirror)

    monkeypatch.setattr(runner, "read_history", broken)
    assert run_cycle(make_config(forge, data_dir, "alpha", "beta"), threading.Event()) == ["alpha"]
    assert (data_dir / "out" / "beta.json").is_file()


def test_git_that_times_out_leaves_no_helpers_behind(forge: Forge, data_dir: Path) -> None:
    """A server that accepts connections and never answers."""
    with socket.create_server(("127.0.0.1", 0)) as silent:
        url = f"http://127.0.0.1:{silent.getsockname()[1]}"
        cfg = make_config(forge, data_dir, "alpha", GITVIZ_GIT_BASE_URL=url, GITVIZ_GIT_TIMEOUT="1")
        assert run_cycle(cfg, threading.Event()) == ["alpha"]
        time.sleep(0.2)
        left = [
            p.parent.name
            for p in Path("/proc").glob("[0-9]*/cmdline")
            if url.encode() in _read_quietly(p)
        ]
        assert left == []


def _read_quietly(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError:
        return b""  # the process is gone


@pytest.mark.parametrize("damage", ["config.lock", "packed-refs"])
def test_damaged_clone_is_replaced(forge: Forge, data_dir: Path, damage: str) -> None:
    work = forge.add("alpha")
    cfg = make_config(forge, data_dir, "alpha")
    run_cycle(cfg, threading.Event())
    mirror = data_dir / "repos" / "alpha.git"
    (mirror / damage).write_text("junk\n")  # what a killed git can leave

    work.write("x.txt", "x\n")
    work.commit("another")
    forge.publish("alpha")
    assert run_cycle(cfg, threading.Event()) == []
    assert len(read_json(data_dir / "out" / "alpha.json")["commits"]) == 2


def test_clone_is_replaced_only_once_and_kept_if_that_fails(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    run_cycle(cfg, threading.Event())
    clones: list[list[str]] = []
    real = runner.run_git

    def failing(cfg: Config, args: list[str], **options: Any) -> bytes:
        if args[0] == "clone":
            clones.append(args)
            raise runner.RunnerError("no")
        if "fetch" in args:
            raise runner.RunnerError("damaged")
        return real(cfg, args, **options)

    monkeypatch.setattr(runner, "run_git", failing)
    for _ in range(3):
        assert run_cycle(cfg, threading.Event(), state) == ["alpha"]
    assert len(clones) == 1
    assert (data_dir / "repos" / "alpha.git" / "HEAD").is_file()


def test_leftovers_of_a_killed_runner_are_removed(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    clone = data_dir / "repos" / ".gone.git.tmp"
    partial = data_dir / "out" / ".gone.json.ab12"
    clone.mkdir(parents=True)
    partial.parent.mkdir()
    partial.write_text("{")
    env = {
        "GITVIZ_REPOS": "alpha",
        "GITVIZ_OWNER": OWNER,
        "GITVIZ_GIT_BASE_URL": forge.root.as_uri(),
        "GITVIZ_DATA_DIR": str(data_dir),
        "GITVIZ_RUN_ONCE": "1",
    }
    assert runner.main([], env) == 0
    assert not clone.exists()
    assert not partial.exists()


def test_stop_event_skips_remaining_repos(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    cfg = make_config(forge, data_dir, "alpha")
    stop = threading.Event()
    stop.set()

    run_cycle(cfg, stop)

    assert not (data_dir / "out" / "alpha.json").exists()


# --- token handling ---------------------------------------------------------


class _AuthHandler(SimpleHTTPRequestHandler):
    """Dumb-HTTP git server that requires Basic auth with the sentinel token."""

    expected = "Basic " + base64.b64encode(f"gitviz:{SENTINEL_TOKEN}".encode()).decode()

    def do_GET(self) -> None:
        if self.headers.get("Authorization") != self.expected:
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="test"')
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        super().do_GET()

    def log_message(self, format: str, *args: Any) -> None:
        pass


@pytest.fixture
def http_forge(forge: Forge) -> Iterator[tuple[Forge, str]]:
    handler = partial(_AuthHandler, directory=str(forge.root))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield forge, f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


class _Spy:
    def __init__(self, real: Any) -> None:
        self.real = real
        self.calls: list[tuple[list[str], dict[str, str]]] = []

    def __call__(self, cmd: list[str], *args: Any, **kwargs: Any) -> Any:
        env = kwargs.get("env") or dict(os.environ)
        self.calls.append(([str(c) for c in cmd], dict(env)))
        return self.real(cmd, *args, **kwargs)


def test_token_authenticates_without_appearing_in_argv_or_logs(
    http_forge: tuple[Forge, str],
    data_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    capfd: pytest.CaptureFixture[str],
) -> None:
    forge, url = http_forge
    forge.add("alpha", commits=2)
    cfg = make_config(
        forge, data_dir, "alpha", GITVIZ_GIT_BASE_URL=url, GITVIZ_FORGEJO_TOKEN=SENTINEL_TOKEN
    )
    spy = _Spy(subprocess.Popen)
    monkeypatch.setattr(subprocess, "Popen", spy)

    with caplog.at_level(logging.DEBUG, logger="gitviz"):
        assert run_cycle(cfg, threading.Event()) == []  # clone
        assert run_cycle(cfg, threading.Event()) == []  # fetch

    assert len(read_json(data_dir / "out" / "alpha.json")["commits"]) == 2
    assert spy.calls
    for cmd, env in spy.calls:
        assert not any(SENTINEL_TOKEN in part for part in cmd)
        leaking = [k for k, v in env.items() if SENTINEL_TOKEN in v]
        assert leaking in ([], ["GITVIZ_FORGEJO_TOKEN"])
    assert SENTINEL_TOKEN not in caplog.text
    out, err = capfd.readouterr()
    assert SENTINEL_TOKEN not in out + err
    for path in data_dir.rglob("*"):
        if path.is_file():
            assert SENTINEL_TOKEN.encode() not in path.read_bytes(), path


def test_wrong_token_fails_without_leaking_it(
    http_forge: tuple[Forge, str],
    data_dir: Path,
    caplog: pytest.LogCaptureFixture,
    capfd: pytest.CaptureFixture[str],
) -> None:
    forge, url = http_forge
    forge.add("alpha")
    wrong = "wrong-" + SENTINEL_TOKEN
    cfg = make_config(forge, data_dir, "alpha", GITVIZ_GIT_BASE_URL=url, GITVIZ_FORGEJO_TOKEN=wrong)

    with caplog.at_level(logging.DEBUG, logger="gitviz"):
        assert run_cycle(cfg, threading.Event()) == ["alpha"]

    out, err = capfd.readouterr()
    assert wrong not in caplog.text + out + err


def test_no_token_means_no_credentials(
    http_forge: tuple[Forge, str], data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    forge, url = http_forge
    forge.add("alpha")
    monkeypatch.setenv("GITVIZ_FORGEJO_TOKEN", SENTINEL_TOKEN)  # ignored: config decides
    cfg = make_config(forge, data_dir, "alpha", GITVIZ_GIT_BASE_URL=url)

    assert run_cycle(cfg, threading.Event()) == ["alpha"]


# --- heartbeat and health ---------------------------------------------------


def test_heartbeat_and_health_check(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    cfg = make_config(forge, data_dir, "alpha")
    assert check_health(data_dir, max_age=60) is False

    run_cycle(cfg, threading.Event())

    heartbeat = data_dir / runner.HEARTBEAT_NAME
    assert heartbeat.is_file()
    assert check_health(data_dir, max_age=60) is True
    old = time.time() - 120
    os.utime(heartbeat, (old, old))
    assert check_health(data_dir, max_age=60) is False


# --- main -------------------------------------------------------------------


def test_main_without_config_exits_non_zero_with_message(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert runner.main([], env={}) == 1
    err = capsys.readouterr().err
    assert "GITVIZ_GIT_BASE_URL" in err


def test_main_run_once(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    env = {
        "GITVIZ_REPOS": "alpha",
        "GITVIZ_GIT_BASE_URL": forge.root.as_uri(),
        "GITVIZ_OWNER": OWNER,
        "GITVIZ_DATA_DIR": str(data_dir),
        "GITVIZ_RUN_ONCE": "1",
    }

    assert runner.main([], env=env) == 0
    assert (data_dir / "out" / "alpha.json").is_file()
    assert (data_dir / "out" / "index.json").is_file()


def test_main_run_once_reports_failed_repos(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    env = {
        "GITVIZ_REPOS": "alpha,missing",
        "GITVIZ_GIT_BASE_URL": forge.root.as_uri(),
        "GITVIZ_OWNER": OWNER,
        "GITVIZ_DATA_DIR": str(data_dir),
        "GITVIZ_RUN_ONCE": "1",
    }

    assert runner.main([], env=env) == 1
    assert (data_dir / "out" / "alpha.json").is_file()


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores directory permissions")
def test_unwritable_data_dir_is_a_startup_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = tmp_path / "ro"
    data.mkdir(mode=0o555)
    env = {**REQUIRED, "GITVIZ_DATA_DIR": str(data), "GITVIZ_RUN_ONCE": "1"}

    assert runner.main([], env=env) == 1
    assert "not writable" in capsys.readouterr().err


def test_healthcheck_command(data_dir: Path) -> None:
    env = {"GITVIZ_DATA_DIR": str(data_dir)}
    assert runner.main(["--healthcheck"], env=env) == 1
    (data_dir / runner.HEARTBEAT_NAME).touch()
    assert runner.main(["--healthcheck"], env=env) == 0


def test_sigterm_stops_the_loop_while_sleeping(forge: Forge, data_dir: Path) -> None:
    forge.add("alpha")
    env = {
        **os.environ,
        "GITVIZ_REPOS": "alpha",
        "GITVIZ_GIT_BASE_URL": forge.root.as_uri(),
        "GITVIZ_OWNER": OWNER,
        "GITVIZ_DATA_DIR": str(data_dir),
        "GITVIZ_INTERVAL": "3600",
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "gitviz.runner"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.monotonic() + 30
        while not (data_dir / "out" / "index.json").exists():
            assert proc.poll() is None, proc.communicate()
            assert time.monotonic() < deadline, "runner did not finish its first cycle"
            time.sleep(0.05)
        time.sleep(0.2)  # let it enter the sleep
        started = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        _, err = proc.communicate(timeout=10)
        assert proc.returncode == 0, err
        assert time.monotonic() - started < 5
        assert "stopping" in err
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate()


# --- every repository on the server -------------------------------------------


class _ForgejoHandler(SimpleHTTPRequestHandler):
    """The repository list of a Forgejo server; anything else is its files (dumb HTTP git)."""

    listed: list[dict[str, Any]]
    status = 200
    requests: list[tuple[str, str | None]]
    junk: tuple[bytes, str] | None = None  # body and X-Total-Count to answer with instead

    def do_GET(self) -> None:
        url = urlsplit(self.path)
        if url.path != "/api/v1/repos/search":
            super().do_GET()
            return
        self.requests.append((self.path, self.headers.get("Authorization")))
        page = int(parse_qs(url.query)["page"][0])
        body = json.dumps({"ok": True, "data": self.listed[(page - 1) * 2 : page * 2]}).encode()
        total = str(len(self.listed))
        if self.junk:
            body, total = self.junk
        self.send_response(self.status)
        if self.status == 302:
            self.send_header("Location", "/elsewhere")
        self.send_header("X-Total-Count", total)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: Any) -> None:
        pass


class ForgejoServer:
    def __init__(self, forge: Forge) -> None:
        self.forge = forge

        class Handler(_ForgejoHandler):
            listed: list[dict[str, Any]] = []  # noqa: RUF012
            requests: list[tuple[str, str | None]] = []  # noqa: RUF012

        self.handler = Handler
        self.http = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(self.handler, directory=str(forge.root))
        )
        self.url = f"http://127.0.0.1:{self.http.server_address[1]}"

    def add(self, path: str, updated: str = "2024-01-01T00:00:00Z", **more: Any) -> None:
        """List ``owner/name``, and create it on the server unless it is empty."""
        self.handler.listed.append({"full_name": path, "updated_at": updated, **more})
        if more.get("empty") or not runner._FULL_NAME_RE.fullmatch(path):
            return
        owner, name = path.split("/")
        self.forge.add(f"{owner}-{name}")
        target = self.forge.root / owner / f"{name}.git"
        target.parent.mkdir(exist_ok=True)
        self.forge.bare_path(f"{owner}-{name}").rename(target)

    def remove(self, path: str) -> None:
        self.handler.listed = [r for r in self.handler.listed if r["full_name"] != path]

    def config(self, data_dir: Path, **env: str) -> Config:
        return load_config(
            {"GITVIZ_GIT_BASE_URL": self.url, "GITVIZ_DATA_DIR": str(data_dir), **env}
        )


@pytest.fixture
def server(forge: Forge) -> Iterator[ForgejoServer]:
    server = ForgejoServer(forge)
    threading.Thread(target=server.http.serve_forever, daemon=True).start()
    try:
        yield server
    finally:
        server.http.shutdown()
        server.http.server_close()


def index_names(data_dir: Path) -> list[str]:
    return [e.get("title", e["name"]) for e in read_json(data_dir / "out" / "index.json")]


def test_only_the_server_address_is_needed_for_all_repositories() -> None:
    cfg = load_config({"GITVIZ_GIT_BASE_URL": "http://git.example.invalid:3000"})
    assert (cfg.repos, cfg.owner) == ((), None)
    assert load_config({**REQUIRED, "GITVIZ_REPOS": "*"}).repos == ()
    with pytest.raises(ConfigError, match="http"):
        load_config({"GITVIZ_GIT_BASE_URL": "file:///srv/git"})


def test_all_repositories_are_found_page_by_page(server: ForgejoServer, data_dir: Path) -> None:
    server.add("ann/app", "2024-01-01T00:00:00Z")
    server.add("bob/app", "2024-03-01T00:00:00Z")  # same name, other owner
    server.add("bob/none", empty=True)
    server.add("../etc")
    server.add("ann/index", "2024-02-01T00:00:00Z")

    assert run_cycle(server.config(data_dir), threading.Event()) == []

    assert index_names(data_dir) == ["bob/app", "ann/index", "ann/app"]
    assert read_json(data_dir / "out" / "ann.app.json")["repo"] == "ann/app"
    assert len(server.handler.requests) == 3
    assert {auth for _, auth in server.handler.requests} == {None}


def test_new_repositories_appear_and_deleted_ones_go(server: ForgejoServer, data_dir: Path) -> None:
    server.add("ann/one")
    server.add("ann/two")
    cfg, state = server.config(data_dir), State()
    run_cycle(cfg, threading.Event(), state)

    server.remove("ann/one")
    server.add("ann/three")
    assert run_cycle(cfg, threading.Event(), state) == []

    assert sorted(index_names(data_dir)) == ["ann/three", "ann/two"]
    assert not (data_dir / "out" / "ann.one.json").exists()
    assert sorted(p.name for p in (data_dir / "repos").iterdir()) == [
        "ann.three.git",
        "ann.two.git",
    ]


def test_server_document_has_every_repository(
    server: ForgejoServer, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [BASE_TIME + 3600]
    monkeypatch.setattr(time, "time", lambda: clock[0])
    server.add("ann/app", mirror=False)
    server.add("bob/copy", mirror=True)
    cfg, state = server.config(data_dir), State()
    path = data_dir / "out" / "_server.json"

    run_cycle(cfg, threading.Event(), state)
    repos = {r["name"]: r["mirror"] for r in read_json(path)["repos"]}
    assert repos == {"ann/app": False, "bob/copy": True}
    assert len(read_json(path)["commits"]) == 2

    # A new process that cannot reach a repository takes its commits from the file.
    server.forge.root.joinpath("bob/copy.git").rename(server.forge.root / "gone.git")
    assert run_cycle(cfg, threading.Event(), State()) == ["bob.copy"]
    assert len(read_json(path)["commits"]) == 2

    # Nothing was pushed for a week, but the week moved on.
    clock[0] += 8 * 86400
    run_cycle(cfg, threading.Event(), state)
    assert read_json(path)["commits"] == []
    assert index_names(data_dir) == ["ann/app", "bob/copy"]


def test_the_shared_limit_also_holds_after_a_restart(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    names = ["alpha", "beta", "gamma"]
    for name in names:
        forge.add(name, commits=3)
    cfg = make_config(forge, data_dir, *names)
    assert run_cycle(cfg, threading.Event()) == []
    held: list[int] = []

    def count(repos: Any, now: float) -> Any:
        held.append(sum(len(recent.commits) for _, _, recent in repos))
        return build_server(repos, now)

    monkeypatch.setattr(runner, "build_server", count)
    monkeypatch.setattr(runner, "keep_newest", partial(keep_newest, max_commits=4))
    monkeypatch.setattr(time, "time", lambda: BASE_TIME + 3600.0)
    runner.write_index(cfg, [runner.Repo(n, n) for n in names], runner.State())
    assert held == [4]


def test_owner_narrows_all_repositories(server: ForgejoServer, data_dir: Path) -> None:
    server.add("Ann/app")
    server.add("bob/app")
    run_cycle(server.config(data_dir, GITVIZ_OWNER="ann"), threading.Event())
    assert index_names(data_dir) == ["Ann/app"]


@pytest.mark.parametrize("status", [500, 302, 403])
def test_unreadable_list_keeps_everything(
    server: ForgejoServer, data_dir: Path, status: int
) -> None:
    server.add("ann/app")
    cfg = server.config(data_dir)
    run_cycle(cfg, threading.Event())

    server.handler.status = status
    with pytest.raises(ListError, match=str(status)):
        run_cycle(cfg, threading.Event())
    server.handler.status, server.handler.listed = 200, []
    with pytest.raises(ListError, match="no repositories"):
        run_cycle(cfg, threading.Event())

    assert index_names(data_dir) == ["ann/app"]
    assert (data_dir / "out" / "ann.app.json").is_file()


@pytest.mark.parametrize(
    ("body", "total"),
    [(b"[" * 200_000, "1"), (b'{"data": []}', "9" * 5000), (b"\xff", "1")],
    ids=["too deep", "huge count", "not text"],
)
def test_junk_instead_of_a_list_keeps_everything(
    server: ForgejoServer, data_dir: Path, body: bytes, total: str
) -> None:
    server.add("ann/app")
    cfg = server.config(data_dir)
    run_cycle(cfg, threading.Event())

    server.handler.junk = (body, total)
    with pytest.raises(ListError, match="did not answer like"):
        run_cycle(cfg, threading.Event())
    assert index_names(data_dir) == ["ann/app"]


def test_the_loop_tries_an_unreadable_list_again_soon(
    server: ForgejoServer, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server.add("ann/app")
    server.handler.status = 502
    pauses: list[float] = []
    stop = threading.Event()

    def fake_wait(cfg: Config, stop: threading.Event, seconds: float) -> None:
        pauses.append(seconds)
        server.handler.status = 200
        if len(pauses) == 2:
            stop.set()

    monkeypatch.setattr(runner, "wait", fake_wait)
    assert runner.run(server.config(data_dir), stop) == 0
    assert pauses == [runner.LIST_RETRY, 3600]
    assert index_names(data_dir) == ["ann/app"]


def test_token_is_sent_with_the_list_request_only_to_the_server(
    server: ForgejoServer, data_dir: Path, caplog: pytest.LogCaptureFixture
) -> None:
    server.handler.status = 302
    with (
        caplog.at_level(logging.DEBUG, logger="gitviz"),
        pytest.raises(ListError) as info,
    ):
        run_cycle(server.config(data_dir, GITVIZ_FORGEJO_TOKEN=SENTINEL_TOKEN), threading.Event())
    assert [auth for _, auth in server.handler.requests] == [f"token {SENTINEL_TOKEN}"]
    assert SENTINEL_TOKEN not in caplog.text + str(info.value)


def test_file_names_are_safe_and_never_shared() -> None:
    assert file_name("example/gitviz") == "example.gitviz"
    paths = ["a.b/c", "a/b.c", "a-b/c", "a/" + "x" * 100, "a/" + "x" * 99 + "y", "a/b.git", "_/_"]
    names = [file_name(p) for p in paths]
    assert len({n.lower() for n in names}) == len(paths)
    for name in names:
        assert runner._NAME_RE.fullmatch(name), name
        assert not name.endswith(".git")
        assert name.lower() != "index"


# --- history-only clones --------------------------------------------------------


def allow_filter(forge: Forge, name: str) -> None:
    forge.work[name].git(
        "--git-dir", str(forge.bare_path(name)), "config", "uploadpack.allowFilter", "true"
    )


def test_unchanged_repository_is_not_read_again(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    reads: list[Path] = []
    real = runner.read_history

    def spy(cfg: Config, mirror: Path) -> Any:
        reads.append(mirror)
        return real(cfg, mirror)

    monkeypatch.setattr(runner, "read_history", spy)
    run_cycle(cfg, threading.Event(), state)
    run_cycle(cfg, threading.Event(), state)
    assert len(reads) == 1

    work.write("x.txt", "x\n")
    work.commit("another")
    forge.publish("alpha")
    run_cycle(cfg, threading.Event(), state)
    assert len(reads) == 2
    assert read_json(data_dir / "out" / "index.json")[0]["commits"] == 2


def test_clone_holds_history_only_and_uses_the_mailmap(forge: Forge, data_dir: Path) -> None:
    work = forge.add("alpha")
    name = work.git("log", "-1", "--format=%an").strip()
    email = work.git("log", "-1", "--format=%ae").strip()
    forge.publish("alpha")
    allow_filter(forge, "alpha")
    cfg = make_config(forge, data_dir, "alpha")

    assert run_cycle(cfg, threading.Event()) == []
    mirror = data_dir / "repos" / "alpha.git"
    objects = work.git(
        "--git-dir", str(mirror), "rev-list", "--objects", "--all", "--missing=print"
    )
    assert "\n?" in objects, "file contents were downloaded"

    work.write(".mailmap", f"Better Name <{email}>\n")
    work.commit("add a mailmap")
    forge.publish("alpha")
    assert run_cycle(cfg, threading.Event()) == []
    authors = read_json(data_dir / "out" / "alpha.json")["authors"]
    assert [a["name"] for a in authors] == ["Better Name"] != [name]


def test_new_default_branch_is_followed(forge: Forge, data_dir: Path) -> None:
    work = forge.add("alpha")
    cfg = make_config(forge, data_dir, "alpha")
    run_cycle(cfg, threading.Event())

    work.git("checkout", "-q", "-b", "next")
    work.write("next.txt", "n\n")
    work.commit("on next")
    forge.publish("alpha")
    work.git("--git-dir", str(forge.bare_path("alpha")), "symbolic-ref", "HEAD", "refs/heads/next")
    run_cycle(cfg, threading.Event())

    commits = read_json(data_dir / "out" / "alpha.json")["commits"]
    assert commits[-1]["msg"] == "on next"


def test_too_large_history_shows_its_most_recent_part(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    forge.add("alpha", commits=60)
    cfg = make_config(forge, data_dir, "alpha", GITVIZ_MAX_COMMITS="400")
    # Enough for 25 of these small commits, not for all 60: 400 and 100 are tried first.
    monkeypatch.setattr(runner, "MAX_CHANGES", 60)

    assert run_cycle(cfg, threading.Event()) == []
    doc = read_json(data_dir / "out" / "alpha.json")
    assert len(doc["commits"]) == 25
    assert doc["truncated"] is True


# --- limits -----------------------------------------------------------------


def test_too_large_repository_is_paused_until_it_changes(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    assert run_cycle(cfg, threading.Event(), state) == []
    before = (data_dir / "out" / "alpha.json").read_bytes()

    def push(name: str) -> None:
        work.write(name, name)
        work.commit(name)
        forge.publish("alpha")

    push("second")
    monkeypatch.setattr(runner, "MAX_CLONE_BYTES", 10)
    assert run_cycle(cfg, threading.Event(), state) == ["alpha"]
    assert (data_dir / "out" / "alpha.json").read_bytes() == before
    assert run_cycle(cfg, threading.Event(), state) == [], "not tried again yet"
    _, times, first = state.paused["alpha"]
    assert times == 1
    now = time.monotonic()
    monkeypatch.setattr(time, "monotonic", lambda: now + 2 * cfg.interval)
    assert run_cycle(cfg, threading.Event(), state) == ["alpha"]
    assert state.paused["alpha"][1] == 2
    assert state.paused["alpha"][2] - first > 3 * cfg.interval
    monkeypatch.undo()
    push("third")
    assert run_cycle(cfg, threading.Event(), state) == []
    assert state.paused == {}
    assert len(read_json(data_dir / "out" / "alpha.json")["commits"]) == 3


def test_full_disk_keeps_everything(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    run_cycle(cfg, threading.Event(), state)
    out = data_dir / "out" / "alpha.json"
    before = out.read_bytes()
    work.commit("more", allow_empty=True)
    forge.publish("alpha")
    with monkeypatch.context() as patch:
        patch.setattr(runner, "MIN_FREE_BYTES", 1 << 62)
        assert run_cycle(cfg, threading.Event(), state) == ["alpha"]
        assert out.read_bytes() == before
    assert run_cycle(cfg, threading.Event(), state) == [], "as soon as there is room"
    assert out.read_bytes() != before


def test_partial_packs_go_and_many_packs_become_one(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = forge.add("alpha")
    cfg = make_config(forge, data_dir, "alpha", GITVIZ_GIT_BASE_URL=str(forge.root))
    monkeypatch.setattr(runner, "MAX_PACKS", 2)
    state = State()
    pack = data_dir / "repos" / "alpha.git" / "objects" / "pack"
    counts = []
    for i in range(5):
        work.write("more", f"{i}")
        work.commit(f"more {i}")
        forge.publish("alpha")
        if pack.is_dir():
            (pack / "tmp_pack_abc").write_bytes(b"x")
        assert run_cycle(cfg, threading.Event(), state) == []
        assert not list(pack.glob("tmp_*"))
        # A server that ignores the filter sends loose objects; make sure there are packs.
        work.git("--git-dir", str(pack.parent.parent), "repack", "-q", "-d")
        counts.append(len(list(pack.glob("*.pack"))))
    assert max(counts) <= 3
    assert len(read_json(data_dir / "out" / "alpha.json")["commits"]) == 6


def test_a_clone_that_grew_too_large_is_replaced(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    run_cycle(cfg, threading.Event(), state)
    waste = data_dir / "repos" / "alpha.git" / "objects" / "waste"
    waste.write_bytes(bytes(5_000_000))
    monkeypatch.setattr(runner, "MAX_CLONE_BYTES", 2_000_000)
    work.commit("more", allow_empty=True)
    forge.publish("alpha")
    assert run_cycle(cfg, threading.Event(), state) == []
    assert not waste.exists()
    assert len(read_json(data_dir / "out" / "alpha.json")["commits"]) == 2


def test_a_clone_that_cannot_be_tidied_is_left_alone_for_a_while(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    run_cycle(cfg, threading.Event(), state)
    pack = data_dir / "repos" / "alpha.git" / "objects" / "pack"
    tried = 0

    def fail(*args: object, **kwargs: object) -> bytes:
        nonlocal tried
        tried += 1
        (pack / ".tmp-1-pack-2.pack").touch()
        raise runner.RunnerError("killed")

    monkeypatch.setattr(runner, "run_git", fail)
    monkeypatch.setattr(runner, "MAX_PACKS", 1)
    for number in range(3):
        (pack / f"pack-{number}.pack").touch()
        for _ in range(2):
            runner.tidy(cfg, runner.Repo("alpha", "x/alpha"), state)
    assert tried == 2
    assert not list(pack.glob(".tmp-*"))


def test_only_the_protocol_of_the_server_is_used(data_dir: Path) -> None:
    protocols = {
        "https://git.example.invalid": "https",
        "HTTP://git.example.invalid:3000": "http:https",
        "file:///srv/git": "file",
        "/srv/git": "file",
        # In two parts, because the check before publishing takes it for an email address.
        "git@" + "git.example.invalid:x": "ssh",
    }
    for url, protocol in protocols.items():
        assert runner.git_protocol(url) == protocol
    cfg = load_config({"GITVIZ_GIT_BASE_URL": "https://git.example.invalid"})
    assert runner.git_env(cfg)["GIT_ALLOW_PROTOCOL"] == "https"


class _Moved(SimpleHTTPRequestHandler):
    def do_GET(self) -> None:
        if "/old.git/" in self.path:
            self.send_response(301)
            self.send_header("Location", self.path.replace("/old.git/", "/alpha.git/"))
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            super().do_GET()

    def log_message(self, format: str, *args: Any) -> None:
        pass


def test_renamed_repository_is_followed_only_when_it_was_named(
    forge: Forge, data_dir: Path
) -> None:
    forge.add("alpha")
    http = ThreadingHTTPServer(("127.0.0.1", 0), partial(_Moved, directory=str(forge.root)))
    threading.Thread(target=http.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{http.server_address[1]}"
    try:
        cfg = make_config(forge, data_dir, "old", GITVIZ_GIT_BASE_URL=url)
        assert run_cycle(cfg, threading.Event()) == []
        listed = load_config({"GITVIZ_GIT_BASE_URL": url, "GITVIZ_DATA_DIR": str(data_dir)})
        with pytest.raises(runner.RunnerError):
            runner.remote_refs(listed, runner.Repo("old", f"{OWNER}/old"))
    finally:
        http.shutdown()
        http.server_close()


def test_private_repositories_are_shown_only_when_they_are_named(
    server: ForgejoServer, data_dir: Path
) -> None:
    server.add("home/open", private=False, internal=False, owner={"visibility": "public"})
    for path in ("home/turned", "home/members", "closed/team"):
        server.add(path)
    cfg = server.config(data_dir)
    assert run_cycle(cfg, threading.Event()) == []
    assert len(list(cfg.repos_dir.glob("*.git"))) == 4

    changes: list[dict[str, Any]] = [
        {"private": True},
        {"internal": True},
        {"owner": {"visibility": "limited"}},
    ]
    for item, change in zip(server.handler.listed[1:], changes, strict=True):
        item.update(change)
    assert run_cycle(cfg, threading.Event()) == []
    kept = runner.file_name("home/open")
    assert [path.name for path in cfg.repos_dir.glob("*.git")] == [f"{kept}.git"]
    assert {path.stem for path in cfg.out_dir.glob("*.json")} - {"index", "_server"} == {kept}
    assert not any(
        word in path.read_text()
        for path in cfg.out_dir.glob("*.json")
        for word in ("turned", "members", "team")
    )

    server.handler.listed[0]["private"] = True
    assert run_cycle(cfg, threading.Event()) == []
    assert not list(cfg.repos_dir.glob("*.git")), "the last one goes too"

    named = server.config(data_dir, GITVIZ_OWNER="home", GITVIZ_REPOS="turned")
    assert run_cycle(named, threading.Event()) == []
    assert [path.name for path in cfg.repos_dir.glob("*.git")] == ["turned.git"]


def test_a_taken_file_name_stays_with_the_older_repository(
    server: ForgejoServer,
    data_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server.add("home/first")
    server.add("home/second", updated="2025-01-01T00:00:00Z")
    monkeypatch.setattr(runner, "file_name", lambda path: "same")
    assert [repo.path for repo in runner.list_repos(server.config(data_dir))] == ["home/first"]


def test_answer_about_branches_is_limited(
    forge: Forge, data_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    forge.add("alpha")
    cfg, state = make_config(forge, data_dir, "alpha"), State()
    assert run_cycle(cfg, threading.Event(), state) == []
    assert len(state.refs["alpha"]) == 64, "only a hash is kept"
    monkeypatch.setattr(runner, "MAX_REFS_BYTES", 20)
    assert run_cycle(cfg, threading.Event(), state) == ["alpha"]
