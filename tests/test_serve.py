"""Behavior tests for the static web server that serves the viewer and the data."""

from __future__ import annotations

import contextlib
import http.client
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
from pathlib import Path

import pytest

from gitviz import __version__, serve


@pytest.fixture
def web_root(tmp_path: Path) -> Path:
    root = tmp_path / "web"
    (root / "js").mkdir(parents=True)
    (root / "data").mkdir()
    (root / "index.html").write_text("<!doctype html><title>gitviz</title>\n")
    (root / "js" / "app.js").write_text("export {};\n")
    (root / "data" / "alpha.json").write_text('{"version":1}\n')
    (root / "data" / ".alpha.json.tmp").write_text("partial")
    (root / ".env").write_text("SECRET=1\n")
    return root


@pytest.fixture
def port(web_root: Path) -> Iterator[int]:
    server = serve.make_server("127.0.0.1", 0, web_root)
    thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
    thread.start()
    try:
        yield int(server.server_address[1])
    finally:
        server.shutdown()
        server.server_close()


def request(port: int, path: str, method: str = "GET") -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, path)
        resp = conn.getresponse()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read()
    finally:
        conn.close()


def test_serves_viewer_at_root(port: int) -> None:
    status, headers, body = request(port, "/")
    assert status == 200
    assert headers["content-type"].startswith("text/html")
    assert b"gitviz" in body


def test_serves_data_json_without_caching(port: int) -> None:
    status, headers, body = request(port, "/data/alpha.json")
    assert status == 200
    assert headers["content-type"] == "application/json"
    assert headers["cache-control"] == "no-cache"
    assert body == b'{"version":1}\n'


def test_javascript_has_module_content_type(port: int) -> None:
    status, headers, _ = request(port, "/js/app.js")
    assert status == 200
    assert headers["content-type"].startswith("text/javascript")


def test_security_headers(port: int) -> None:
    _, headers, _ = request(port, "/")
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["x-frame-options"] == "DENY"
    assert headers["referrer-policy"] == "no-referrer"
    assert "Python" not in headers["server"]


@pytest.mark.parametrize("path", ["/data/", "/data", "/js/"])
def test_no_directory_listing(port: int, path: str) -> None:
    status, _, body = request(port, path)
    assert status == 404 or (status == 301 and path == "/data")
    assert b"alpha.json" not in body


@pytest.mark.parametrize(
    "path", ["/.env", "/data/.alpha.json.tmp", "/%2Eenv", "/data/%2ealpha.json.tmp"]
)
def test_hidden_files_are_not_served(port: int, path: str) -> None:
    status, _, body = request(port, path)
    assert status == 404
    assert b"SECRET" not in body
    assert b"partial" not in body


def test_path_traversal_is_contained(port: int) -> None:
    status, _, _ = request(port, "/../../etc/passwd")
    assert status == 404


def test_head_works_and_post_is_rejected(port: int) -> None:
    assert request(port, "/data/alpha.json", "HEAD")[0] == 200
    assert request(port, "/data/alpha.json", "POST")[0] == 404


def test_health_address_for_status_checks(port: int) -> None:
    status, _, body = request(port, "/api/health")
    assert status == 200
    assert json.loads(body) == {"ok": True, "version": __version__}
    assert request(port, "/api/health", method="HEAD")[0] == 200


def test_healthcheck(port: int) -> None:
    assert serve.main(["--healthcheck"], env={"GITVIZ_PORT": str(port)}) == 0


def test_healthcheck_fails_when_nothing_listens() -> None:
    server = serve.make_server("127.0.0.1", 0, Path())
    free_port = int(server.server_address[1])
    server.server_close()
    assert serve.main(["--healthcheck"], env={"GITVIZ_PORT": str(free_port)}) == 1


@pytest.mark.parametrize("value", ["abc", "-1", "70000"])
def test_bad_port_is_a_config_error(value: str, capsys: pytest.CaptureFixture[str]) -> None:
    assert serve.main([], env={"GITVIZ_PORT": value}) == 1
    assert "GITVIZ_PORT" in capsys.readouterr().err


def test_missing_web_root_is_an_error(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    env = {"GITVIZ_WEB_ROOT": str(tmp_path / "nope"), "GITVIZ_PORT": "0"}
    assert serve.main([], env=env) == 1
    assert "index.html" in capsys.readouterr().err


def test_sigterm_shuts_down_cleanly(web_root: Path) -> None:
    env = {
        **os.environ,
        "GITVIZ_WEB_ROOT": str(web_root),
        "GITVIZ_HOST": "127.0.0.1",
        "GITVIZ_PORT": "0",
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "gitviz.serve"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        assert proc.stdout is not None
        line = proc.stdout.readline()
        assert "listening on" in line, line
        started = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        out, _ = proc.communicate(timeout=10)
        assert proc.returncode == 0, out
        assert time.monotonic() - started < 5
        assert "stopped" in out
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate()


def test_access_log_escapes_control_characters(port: int, caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.INFO, logger="gitviz"):
        with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
            sock.sendall(b"GET /a\x1b[31mRED\x7f\xc2\x85 HTTP/1.0\r\n\r\n")
            while sock.recv(4096):
                pass
        deadline = time.monotonic() + 5
        while "RED" not in caplog.text and time.monotonic() < deadline:
            time.sleep(0.01)

    assert "RED" in caplog.text
    assert "\\x1b[31mRED" in caplog.text
    for char in ("\x1b", "\x7f", "\x85"):
        assert char not in caplog.text


def raw_request(port: int, data: bytes) -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(data)
        return b"".join(iter(lambda: conn.recv(4096), b""))


def test_malformed_url_is_a_bad_request(port: int) -> None:
    assert b" 400 " in raw_request(port, b"GET x://[ HTTP/1.0\r\n\r\n").splitlines()[0]


def test_request_that_trickles_in_is_dropped(port: int, monkeypatch: pytest.MonkeyPatch) -> None:
    """Every byte used to start the 30 second timeout again."""
    monkeypatch.setattr(serve, "REQUEST_TIMEOUT", 0.6)
    with socket.create_connection(("127.0.0.1", port), timeout=5) as conn:
        conn.sendall(b"GET / HTTP/1.0\r\nX: ")
        started = time.monotonic()
        with contextlib.suppress(ConnectionError):
            while time.monotonic() - started < 4:
                conn.sendall(b"a")
                time.sleep(0.1)
        assert time.monotonic() - started < 3


def test_number_of_connections_is_limited(web_root: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(serve, "MAX_CONNECTIONS", 3)
    server = serve.make_server("127.0.0.1", 0, web_root)
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    port = int(server.server_address[1])
    try:
        idle = [socket.create_connection(("127.0.0.1", port), timeout=5) for _ in range(4)]
        assert idle[3].recv(10) == b""  # closed at once; the others wait for a request
        for conn in idle:
            conn.close()
        for _ in range(50):  # their threads end in a moment, and new visitors get in
            with contextlib.suppress(OSError, http.client.HTTPException):
                if request(port, "/")[0] == 200:
                    break
            time.sleep(0.05)
        else:
            pytest.fail("the server did not recover")
    finally:
        server.shutdown()
        server.server_close()


@pytest.mark.parametrize(
    ("host", "status"),
    [
        ("evil.example:8080", 421),
        ("", 421),
        ("gitviz.example.org.evil.example", 421),
        ("GitViz.example.org", 200),
        ("gitviz.example.org:8443", 200),
        ("192.0.2.7:8080", 200),
        ("[2001:db8::1]:8080", 200),
        ("localhost:8080", 200),
    ],
)
def test_other_host_names_are_refused(web_root: Path, host: str, status: int) -> None:
    allowed = serve._allowed_hosts({"GITVIZ_ALLOWED_HOSTS": "gitviz.example.org, nas"})
    server = serve.make_server("127.0.0.1", 0, web_root, allowed_hosts=allowed)
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    try:
        head = f"GET /data/alpha.json HTTP/1.1\r\nHost: {host}\r\n\r\n"
        answer = raw_request(int(server.server_address[1]), head.encode())
    finally:
        server.shutdown()
        server.server_close()
    assert f" {status} ".encode() in answer.splitlines()[0]
    assert (b'"version"' in answer) == (status == 200)


def test_any_host_name_works_unless_configured(port: int) -> None:
    answer = raw_request(port, b"GET / HTTP/1.1\r\nHost: any.example\r\n\r\n")
    assert b" 200 " in answer.splitlines()[0]
    with pytest.raises(serve.ConfigError, match="GITVIZ_ALLOWED_HOSTS"):
        serve._allowed_hosts({"GITVIZ_ALLOWED_HOSTS": "http://gitviz.example.org"})


def test_only_paths_are_accepted(port: int) -> None:
    for target in (b"http://other.invalid/", b"index.html", b"*"):
        assert b" 400 " in raw_request(port, b"GET %b HTTP/1.1\r\n\r\n" % target)


def test_size_of_a_request_is_limited(port: int) -> None:
    def headers(count: int) -> bytes:
        lines = b"".join(b"X-%d: %b\r\n" % (i, b"x" * 3900) for i in range(count))
        return b"GET / HTTP/1.1\r\n" + lines + b"\r\n"

    assert b" 200 " in raw_request(port, headers(10))
    with contextlib.suppress(ConnectionError):  # what is unread may reset the connection
        assert b" 431 " in raw_request(port, headers(60))


def test_response_that_is_taken_slowly_is_dropped(
    port: int, web_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (web_root / "big.json").write_bytes(bytes(30_000_000))
    assert len(request(port, "/big.json")[2]) == 30_000_000
    monkeypatch.setattr(serve, "RESPONSE_TIMEOUT", 0.3)
    monkeypatch.setattr(serve, "MIN_SPEED", 1e9)
    with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
        sock.sendall(b"GET /big.json HTTP/1.1\r\n\r\n")
        time.sleep(0.6)
        got = 0
        with contextlib.suppress(ConnectionError):
            while part := sock.recv(65536):
                got += len(part)
    assert 0 < got < 30_000_000


def test_listens_only_locally_and_warns_without_names(
    web_root: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    seen: list[str] = []

    class Stopped(serve.Server):
        def serve_forever(self, poll_interval: float = 0.5) -> None:
            seen.append(str(self.server_address[0]))

    monkeypatch.setattr(serve, "Server", Stopped)
    env = {"GITVIZ_WEB_ROOT": str(web_root), "GITVIZ_PORT": "0"}
    assert serve.main([], env) == 0
    assert "GITVIZ_ALLOWED_HOSTS is empty" in capsys.readouterr().out
    assert serve.main([], {**env, "GITVIZ_ALLOWED_HOSTS": "git.example.invalid"}) == 0
    assert "GITVIZ_ALLOWED_HOSTS" not in capsys.readouterr().out
    assert seen == ["127.0.0.1", "127.0.0.1"]
