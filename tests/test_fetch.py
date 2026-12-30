"""URL parsing, the clone job and its JSON API. Clones come from local repositories only."""

from __future__ import annotations

import http.client
import json
import os
import subprocess
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from gitviz import fetch
from gitviz.fetch import Fetcher, FetchError, Job, Limits, Target, parse_hosts, parse_target
from gitviz.serve import ConfigError, make_fetcher, make_server
from tests.conftest import GitRepo

GITHUB, GITLAB = "github.com", "gitlab.com"
HOSTS = parse_hosts("github.com, gitlab.com,http://git.example.org:3000")


@pytest.mark.parametrize(
    ("text", "url"),
    [
        ("https://github.com/pallets/click", "https://github.com/pallets/click"),
        ("  github.com/pallets/click/ ", "https://github.com/pallets/click"),
        ("http://www.github.com/pallets/click.git", "https://github.com/pallets/click"),
        ("https://GitHub.com/a/b/tree/main/src?x=1#L2", "https://github.com/a/b"),
        (f"git@{GITHUB}:a/b.git", "https://github.com/a/b"),
        (f"ssh://git@{GITLAB}:22/a/b.git", "https://gitlab.com/a/b"),
        ("https://gitlab.com/g/sub/deep/repo", "https://gitlab.com/g/sub/deep/repo"),
        ("https://gitlab.com/g/sub/repo/-/tree/main", "https://gitlab.com/g/sub/repo"),
        ("https://gitlab.com/g/sub/src", "https://gitlab.com/g/sub/src"),
        ("https://github.com/actions/.github", "https://github.com/actions/.github"),
        (
            "http://git.example.org:3000/example/gitviz/src/branch/main",
            "http://git.example.org:3000/example/gitviz",
        ),
    ],
)
def test_accepted_urls(text: str, url: str) -> None:
    target = parse_target(text, HOSTS)
    assert target.url == url
    assert target.clone_url == f"{url}.git"
    assert fetch.KEY_RE.fullmatch(target.key)


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("", "Enter the URL"),
        ("https://example.com/a/b", "not on the list"),
        ("http://192.0.2.1/a/b", "not on the list"),
        ("https://github.com.evil.example/a/b", "not on the list"),
        ("https://github.com:8443/a/b", "not on the list"),
        ("https://git.example.org/a/b", "not on the list"),
        ("https://github.com@example.org/a/b", "user name and password"),  # not a secret
        (f"https://me:secret@{GITHUB}/a/b", "user name and password"),  # not a secret
        ("file:///etc/passwd", "https://"),
        ("ext::sh -c id", "not"),
        ("https://github.com/only-owner", "owner and the repository"),
        ("https://github.com/a/..", "not a valid"),
        ("https://github.com/a/.", "not a valid"),
        ("https://github.com/a/.git", "not a valid"),
        ("https://github.com/a/-upload-pack", "not a valid"),
        ("https://github.com/a/b%2f..", "not a valid"),
        ("https://github.com/a/b\nc", "not a valid"),
        ("https://github.com:99999/a/b", "not a valid"),
        ("https://github.com/a/" + "b" * 600, "not a valid"),
    ],
)
def test_refused_urls(text: str, message: str) -> None:
    with pytest.raises(FetchError, match=message):
        parse_target(text, HOSTS)


def test_configured_www_host_matches() -> None:
    hosts = parse_hosts("www.example.org")
    assert parse_target("https://www.example.org/a/b", hosts).host == "www.example.org"


def test_keys_ignore_case_but_keep_similar_names_apart() -> None:
    def key(path: str) -> str:
        return parse_target(f"github.com/{path}", HOSTS).key

    assert key("Foo/Bar") == key("foo/bar")
    assert key("a-b/c") != key("a/b-c")
    assert fetch.KEY_RE.fullmatch(key("a" * 90 + "/" + "b" * 90))


@pytest.mark.parametrize("text", ["ftp://x.org", "a b.org", "https://x.org/path", "-x.org"])
def test_bad_host_lists(text: str) -> None:
    with pytest.raises(ValueError, match="not a host name"):
        parse_hosts(text)


def test_git_gets_no_secrets_or_user_config(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GITVIZ_FORGEJO_TOKEN", "s3cret")
    monkeypatch.setenv("GIT_SSH_COMMAND", "evil")
    env = fetch.git_env("https")
    assert "s3cret" not in env.values()
    assert "GIT_SSH_COMMAND" not in env
    assert env["GIT_ALLOW_PROTOCOL"] == "https"
    assert env["GIT_CONFIG_GLOBAL"] == os.devnull
    assert env["HOME"] == env["XDG_CONFIG_HOME"] == os.devnull


@pytest.mark.parametrize(
    ("stderr", "message"),
    [
        (b"fatal: could not read Username for 'https://github.com'", "not found, or it is private"),
        (b"fatal: repository 'x' not found", "not found, or it is private"),
        (b"fatal: unable to access 'x': The requested URL returned error: 301", "has moved"),
        (b"fatal: unable to access 'x': Could not resolve host: github.com", "Could not reach"),
        (b"fatal: something else", "failed"),
    ],
)
def test_clone_failures_are_explained(stderr: bytes, message: str) -> None:
    target = Target("https", "github.com", "a/b")
    assert message in fetch.explain_clone_failure(stderr, target)


# --- jobs, cloning from a local folder instead of the network ---------------------------


@pytest.fixture
def source(repo: GitRepo, monkeypatch: pytest.MonkeyPatch) -> GitRepo:
    repo.git("config", "uploadpack.allowFilter", "true")
    repo.write("a.txt", "a\n")
    repo.commit("first")
    real = fetch.clone_command

    def local(git: str, url: str, dest: Path) -> list[str]:
        name = url.removesuffix(".git").rsplit("/", 1)[1]
        path = repo.path if name == "good" else repo.path.parent / name
        return real(git, f"file://{path}", dest)

    monkeypatch.setattr(fetch, "clone_command", local)
    monkeypatch.setattr(
        fetch,
        "git_env",
        lambda _scheme, env=fetch.git_env: {**env("https"), "GIT_ALLOW_PROTOCOL": "file"},
    )
    return repo


@pytest.fixture
def fetcher(source: GitRepo, tmp_path: Path) -> Iterator[Fetcher]:
    f = Fetcher(tmp_path / "fetched", HOSTS)
    f.start()
    yield f
    f.stop()


def finish(f: Fetcher, job: Job) -> Job:
    for _ in range(500):
        current = f.status(job.key)
        assert current is not None
        if current.state in {"ready", "failed"}:
            return current
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def test_job_writes_a_result_and_cleans_up(fetcher: Fetcher) -> None:
    job = finish(fetcher, fetcher.submit("https://github.com/me/good"))
    assert (job.state, job.error) == ("ready", None)
    doc = json.loads((fetcher.folder / f"{job.key}.json").read_text())
    assert doc["repo"] == "me/good"
    assert [c["msg"] for c in doc["graph"]["commits"]] == ["first"]
    assert doc["commits"][0]["changes"] == [["A", "a.txt"]]
    assert [r["name"] for r in fetcher.results()] == ["me/good"]
    assert not list(fetcher.folder.glob(".clone-*")), "the clone is deleted"


def test_recent_result_is_reused_unless_refreshed(fetcher: Fetcher) -> None:
    first = finish(fetcher, fetcher.submit("github.com/me/good"))
    assert fetcher.submit("github.com/ME/good").state == "ready"
    again = fetcher.submit("github.com/me/good", refresh=True)
    assert again.key == first.key
    assert finish(fetcher, again).state == "ready"


def test_failed_job_reports_why_and_can_be_retried(fetcher: Fetcher) -> None:
    job = finish(fetcher, fetcher.submit("github.com/me/missing"))
    assert job.state == "failed"
    assert job.error
    assert fetcher.results() == []
    assert finish(fetcher, fetcher.submit("github.com/me/missing")).state == "failed"
    assert finish(fetcher, fetcher.submit("github.com/me/good")).state == "ready", "still works"


def test_empty_repository_is_explained(fetcher: Fetcher, source: GitRepo) -> None:
    subprocess.run(["git", "init", "-q", str(source.path.parent / "empty")], check=True)
    job = finish(fetcher, fetcher.submit("github.com/me/empty"))
    assert job.state == "failed"
    assert "no history" in (job.error or "")


def result(f: Fetcher, name: str = "good") -> Any:
    job = finish(f, f.submit(f"github.com/me/{name}"))
    assert (job.state, job.error) == ("ready", None)
    return json.loads((f.folder / f"{job.key}.json").read_text())


def add_mailmap(source: GitRepo) -> None:
    source.write(".mailmap", "Proper Name <default@example.invalid>\n")
    source.commit("add mailmap")


def test_mailmap_is_fetched_and_used(fetcher: Fetcher, source: GitRepo) -> None:
    add_mailmap(source)
    assert [a["name"] for a in result(fetcher)["authors"]] == ["Proper Name"]


def test_mailmap_that_cannot_be_used_is_skipped(
    fetcher: Fetcher, source: GitRepo, monkeypatch: pytest.MonkeyPatch
) -> None:
    add_mailmap(source)
    monkeypatch.setattr(fetch, "MAX_MAILMAP_BYTES", 5)
    assert [a["name"] for a in result(fetcher)["authors"]] == ["Default Author"]


def test_clone_has_no_file_contents(source: GitRepo, tmp_path: Path) -> None:
    """Without this the mailmap tests would pass on a full clone."""
    add_mailmap(source)
    clone = tmp_path / "clone.git"
    env = fetch.git_env("file")
    subprocess.run(fetch.clone_command("git", "x/good.git", clone), env=env, check=True)
    cmd = ["git", "-C", str(clone), "cat-file", "blob", "HEAD:.mailmap"]
    assert subprocess.run(cmd, env=env, capture_output=True, check=False).returncode != 0


@pytest.mark.parametrize("name", ["MAX_CHANGES", "MAX_LOG_BYTES"])
def test_too_large_history_is_explained(
    fetcher: Fetcher, source: GitRepo, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    for i in range(5):
        source.write(f"{i}.txt", "x\n")
    source.commit("five files")
    monkeypatch.setattr(fetch, name, 4)
    job = finish(fetcher, fetcher.submit("github.com/me/good"))
    assert "too large" in (job.error or "")


def test_absurd_commit_date_does_not_fail(fetcher: Fetcher, source: GitRepo) -> None:
    late = "@1700000000000 +0000"
    dates = {"GIT_AUTHOR_DATE": late, "GIT_COMMITTER_DATE": late}
    source.git("commit", "-q", "--allow-empty", "-m", "late", env=dates)
    result(fetcher)
    assert fetcher.results()[0]["last"].startswith("9999-12-31")


def test_leftovers_are_removed_at_start(tmp_path: Path) -> None:
    whole, half, lone = (f"{n}-0123456789" for n in ("whole", "half", "lone"))
    keep = {f"{whole}.json", f"{whole}{fetch.META_SUFFIX}", "notes.json"}
    drop = {f"{half}.json", f"{lone}{fetch.META_SUFFIX}", f".{half}.json.abc"}
    for name in keep | drop:
        (tmp_path / name).write_text("{}")
    (tmp_path / ".clone-x").mkdir()
    f = Fetcher(tmp_path, HOSTS)
    f.start()
    f.stop()
    assert {p.name for p in tmp_path.iterdir()} == keep


def test_unexpected_errors_do_not_stop_the_worker(
    fetcher: Fetcher, monkeypatch: pytest.MonkeyPatch
) -> None:
    with monkeypatch.context() as m:
        m.setattr(fetch, "extract", lambda *a, **k: 1 / 0)
        job = finish(fetcher, fetcher.submit("github.com/me/good"))
    assert "went wrong" in (job.error or "")
    assert finish(fetcher, fetcher.submit("github.com/me/good")).state == "ready"


@pytest.mark.parametrize(
    ("limits", "message"),
    [(Limits(timeout=1), "longer than 1 seconds"), (Limits(max_bytes=10), "larger than")],
)
def test_slow_and_big_clones_are_stopped(
    source: GitRepo, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, limits: Limits, message: str
) -> None:
    def slow(git: str, url: str, dest: Path) -> list[str]:
        return ["sh", "-c", f"mkdir -p '{dest}'; echo 12345678901234 > '{dest}/x'; sleep 30"]

    monkeypatch.setattr(fetch, "clone_command", slow)
    f = Fetcher(tmp_path / "fetched", HOSTS, limits)
    f.start()
    try:
        job = finish(f, f.submit("github.com/me/good"))
        assert message in (job.error or "")
        assert not list(f.folder.glob(".clone-*"))
    finally:
        f.stop()


def test_queue_is_limited(tmp_path: Path) -> None:
    f = Fetcher(tmp_path, HOSTS)  # not started, so jobs stay queued
    for i in range(fetch.MAX_QUEUE):
        f.submit(f"github.com/me/r{i}")
    assert f.submit("github.com/me/r0").state == "queued", "joins the waiting job"
    with pytest.raises(FetchError, match="Too many"):
        f.submit("github.com/me/one-more")


def test_oldest_results_expire(source: GitRepo, tmp_path: Path) -> None:
    f = Fetcher(tmp_path / "fetched", HOSTS, Limits(keep=1))
    f.start()
    try:
        old = finish(f, f.submit("github.com/one/good"))
        meta = f.folder / f"{old.key}{fetch.META_SUFFIX}"
        os.utime(meta, (1, 1))
        finish(f, f.submit("github.com/two/good"))
        assert [r["name"] for r in f.results()] == ["two/good"]
        assert not (f.folder / f"{old.key}.json").exists()
    finally:
        f.stop()


# --- HTTP ---------------------------------------------------------------------------


@pytest.fixture
def port(fetcher: Fetcher, tmp_path: Path) -> Iterator[int]:
    yield from _serve(tmp_path, fetcher)


@pytest.fixture
def plain_port(tmp_path: Path) -> Iterator[int]:
    yield from _serve(tmp_path, None)


def _serve(tmp_path: Path, fetcher: Fetcher | None) -> Iterator[int]:
    root = tmp_path / "web"
    root.mkdir()
    (root / "index.html").write_text("hi")
    server = make_server("127.0.0.1", 0, root, fetcher)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
    thread.start()
    yield int(server.server_address[1])
    server.shutdown()
    thread.join()
    server.server_close()


def call(
    port: int, method: str, path: str, body: Any = None, headers: dict[str, str] | None = None
) -> tuple[int, Any]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    sent = {"Content-Type": "application/json", **(headers or {})} if body is not None else {}
    data = body if isinstance(body, str) or body is None else json.dumps(body)
    conn.request(method, path, data, sent)
    response = conn.getresponse()
    raw = response.read()
    conn.close()
    try:
        return response.status, json.loads(raw)
    except ValueError:
        return response.status, raw


def test_api_from_url_to_result(port: int, fetcher: Fetcher) -> None:
    assert call(port, "GET", "/api/config") == (200, {"hosts": list(HOSTS)})
    status, job = call(port, "POST", "/api/fetch", {"url": "https://github.com/me/good"})
    assert status == 202
    finish(fetcher, Job(job["key"], ""))
    assert call(port, "GET", f"/api/fetch/{job['key']}")[1]["state"] == "ready"
    status, doc = call(port, "GET", f"/fetched/{job['key']}.json")
    assert (status, doc["repo"]) == (200, "me/good")
    assert call(port, "GET", "/api/fetched")[1][0]["key"] == job["key"]


@pytest.mark.parametrize(
    ("body", "headers", "status"),
    [
        ({"url": "https://example.com/a/b"}, {}, 400),
        ({"url": 5}, {}, 400),
        ("not json", {}, 400),
        ("[" * 4000, {}, 400),
        ({"url": "x" * 5000}, {}, 400),
        ({"url": "github.com/me/good"}, {"Content-Type": "text/plain"}, 403),
        ({"url": "github.com/me/good"}, {"Origin": "https://evil.example"}, 403),
        ({"url": "github.com/me/good"}, {"Origin": "null"}, 403),
        ({"url": "github.com/me/good"}, {"Origin": "http://["}, 403),
        (
            {"url": "github.com/me/good"},
            {"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"},
            403,
        ),
        ({"url": "github.com/me/good"}, {"Content-Length": "9" * 5000}, 400),
    ],
)
def test_bad_posts_are_refused(port: int, body: Any, headers: dict[str, str], status: int) -> None:
    got, answer = call(port, "POST", "/api/fetch", body, headers)
    assert got == status
    assert answer["error"]


def test_post_works_behind_a_proxy_that_changes_the_host(port: int) -> None:
    headers = {"Origin": "https://gitviz.example.org", "Sec-Fetch-Site": "same-origin"}
    assert call(port, "POST", "/api/fetch", {"url": "github.com/me/good"}, headers)[0] == 202


@pytest.mark.parametrize(
    "path",
    ["/fetched/", "/fetched/x.json", "/fetched/..%2fx.json", "/fetched/../web/index.html",
     "/api/fetch/nope", "/api/nope"],
)  # fmt: skip
def test_unknown_paths_are_404(port: int, path: str) -> None:
    assert call(port, "GET", path)[0] == 404


def test_metadata_files_are_not_served(port: int, fetcher: Fetcher) -> None:
    job = finish(fetcher, fetcher.submit("github.com/me/good"))
    assert call(port, "GET", f"/fetched/{job.key}{fetch.META_SUFFIX}")[0] == 404


def test_everything_is_404_when_off(plain_port: int) -> None:
    assert call(plain_port, "GET", "/api/config")[0] == 404
    assert call(plain_port, "GET", "/fetched/a-0123456789.json")[0] == 404
    assert call(plain_port, "POST", "/api/fetch", {"url": "github.com/a/b"})[0] == 404


def test_configuration(tmp_path: Path) -> None:
    folder = {"GITVIZ_FETCH_DIR": str(tmp_path)}
    assert make_fetcher({}) is None
    assert make_fetcher({**folder, "GITVIZ_FETCH_HOSTS": ""}) is None
    on = make_fetcher({**folder, "GITVIZ_FETCH_MAX_MB": "5"})
    assert on is not None
    assert list(on.hosts) == ["github.com", "gitlab.com", "codeberg.org"]
    assert on.limits.max_bytes == 5 * 1024 * 1024
    for bad in ({"GITVIZ_FETCH_HOSTS": "a b"}, {"GITVIZ_FETCH_TIMEOUT": "0"}):
        with pytest.raises(ConfigError):
            make_fetcher({**folder, **bad})
