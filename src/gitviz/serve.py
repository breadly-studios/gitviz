"""Serve the gitviz viewer and the generated JSON with the standard library.

Usage::

    python -m gitviz.serve                 # serve GITVIZ_WEB_ROOT on GITVIZ_HOST:GITVIZ_PORT
    python -m gitviz.serve --healthcheck   # exit 0 if the local server answers GET /

Static files support GET and HEAD. When GITVIZ_FETCH_DIR is set, a small JSON API lets the
viewer visualize a repository from its URL (see :mod:`gitviz.fetch`)::

    GET  /api/health        {"ok": true, "version": "1.2.3"}, also when GITVIZ_FETCH_DIR is not set
    GET  /api/config        {"hosts": [...]}
    POST /api/fetch         {"url": "...", "refresh": false} -> a job
    GET  /api/fetch/<key>   a job: {"key", "url", "state", "percent", "error"}
    GET  /api/fetched       results that can be opened, at /fetched/<key>.json

Directory listings and dotfiles (for example the
extractor's temporary files) are never served. Every response has ``Cache-Control:
no-cache``, so browsers revalidate and always see fresh data and viewer files.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import signal
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from functools import partial
from http.client import HTTPException
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BufferedReader, BytesIO, RawIOBase
from ipaddress import ip_address
from pathlib import Path
from types import FrameType
from typing import Any
from urllib.parse import unquote, urlsplit

from gitviz import __version__
from gitviz.fetch import (
    DEFAULT_HOSTS,
    DEFAULT_KEEP,
    DEFAULT_MAX_COMMITS,
    DEFAULT_MAX_MB,
    DEFAULT_TIMEOUT,
    KEY_RE,
    Fetcher,
    FetchError,
    Limits,
    parse_hosts,
)
from gitviz.logs import LogFormatter, escape

log = logging.getLogger("gitviz.serve")

ENV_HOST = "GITVIZ_HOST"
ENV_PORT = "GITVIZ_PORT"
ENV_WEB_ROOT = "GITVIZ_WEB_ROOT"
ENV_LOG_LEVEL = "GITVIZ_LOG_LEVEL"
ENV_ALLOWED_HOSTS = "GITVIZ_ALLOWED_HOSTS"  # empty: any
ENV_GIT = "GITVIZ_GIT"
ENV_FETCH_DIR = "GITVIZ_FETCH_DIR"  # empty: the URL feature is off
ENV_FETCH_HOSTS = "GITVIZ_FETCH_HOSTS"
ENV_FETCH_TIMEOUT = "GITVIZ_FETCH_TIMEOUT"
ENV_FETCH_MAX_MB = "GITVIZ_FETCH_MAX_MB"
ENV_FETCH_MAX_COMMITS = "GITVIZ_FETCH_MAX_COMMITS"
ENV_FETCH_KEEP = "GITVIZ_FETCH_KEEP"
DEFAULT_HOST = "127.0.0.1"  # the image listens on all addresses; its host decides what is published
DEFAULT_PORT = 8080
DEFAULT_WEB_ROOT = "/app/web"
HEALTH_TIMEOUT = 5.0
MAX_BODY = 4096
MAX_REQUEST = 128 * 1024  # bytes of a whole request; a browser's is below 10 kB
REQUEST_TIMEOUT = 30.0  # seconds to send a whole request, however slowly it trickles in
# A response may take this long, and longer if at least so many bytes per second arrive.
RESPONSE_TIMEOUT = 60.0
MIN_SPEED = 32 * 1024
MAX_RESPONSE_TIME = 3600.0
_COPY_BYTES = 64 * 1024
MAX_CONNECTIONS = 64  # each takes a thread, and git needs some of the container's processes


class ConfigError(Exception):
    """Invalid configuration. The server exits non-zero at startup."""


class _DeadlineReader(RawIOBase):
    """Reads one request from a socket, with a limit on its time and size.

    A socket's own timeout starts again at every byte, and http.server only limits each line.
    """

    def __init__(self, sock: socket.socket, seconds: float) -> None:
        self._sock = sock
        self._deadline = time.monotonic() + seconds
        self._left = MAX_REQUEST

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        left = self._deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("the request took too long")
        if self._left <= 0:
            raise HTTPException("the request is too large")  # answered with 431
        before = self._sock.gettimeout()
        self._sock.settimeout(left)
        try:
            size = self._sock.recv_into(buffer)
            self._left -= size
            return size
        finally:
            self._sock.settimeout(before)


class Handler(SimpleHTTPRequestHandler):
    """Static files only: no listings, no dotfiles, no caching without revalidation."""

    extensions_map = {  # noqa: RUF012 - same shape as the base class attribute
        **SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
    }
    # Drop connections that stop reading instead of holding a thread forever.
    timeout = 30

    def __init__(
        self,
        *args: Any,
        fetcher: Fetcher | None = None,
        allowed_hosts: frozenset[str] = frozenset(),
        **kwargs: Any,
    ) -> None:
        # The base class handles the whole request inside __init__.
        self.fetcher = fetcher
        self.allowed_hosts = allowed_hosts
        super().__init__(*args, **kwargs)

    def setup(self) -> None:
        super().setup()
        self.rfile.close()
        self.rfile = BufferedReader(_DeadlineReader(self.connection, REQUEST_TIMEOUT))

    def version_string(self) -> str:
        return "gitviz"

    def parse_request(self) -> bool:
        if not super().parse_request():
            return False
        try:
            urlsplit(self.path)
        except ValueError:
            self.send_error(400, "Bad request")
            return False
        if not self.path.startswith("/"):  # the form for proxies, which this is not
            self.send_error(400, "Bad request")
            return False
        if not self._host_allowed():
            self.send_error(421, "Unknown host name", f"Add it to {ENV_ALLOWED_HOSTS}.")
            return False
        return True

    def _host_allowed(self) -> bool:
        """Stop DNS rebinding: another website whose own name was pointed at this server.

        To the browser that is one site, so its scripts could read everything here. It
        needs a name of its own for that; an address or localhost is always fine.
        """
        if not self.allowed_hosts:
            return True
        host = self.headers.get("Host", "").strip().lower()
        name = re.sub(r":[0-9]*$", "", host).removesuffix(".")
        if name in self.allowed_hosts or name == "localhost":
            return True
        try:
            ip_address(name.removeprefix("[").removesuffix("]"))
        except ValueError:
            return False
        return True

    def _is_hidden(self) -> bool:
        path = unquote(urlsplit(self.path).path)
        return any(part.startswith(".") for part in path.split("/"))

    def send_head(self) -> BytesIO | Any | None:
        if self._is_hidden():
            self.send_error(404, "File not found")
            return None
        path = urlsplit(self.path).path
        if path.startswith("/api/"):
            return self._api_get(path)
        if path.startswith("/fetched/"):
            return self._fetched(path.removeprefix("/fetched/"))
        return super().send_head()

    # --- repositories by URL -------------------------------------------------

    def _json(self, status: int, value: Any) -> BytesIO:
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        return BytesIO(body)

    def _api_get(self, path: str) -> BytesIO:
        if path == "/api/health":  # for a status check; says nothing about the repositories
            return self._json(200, {"ok": True, "version": __version__})
        if self.fetcher is None:
            return self._json(404, {"error": "Opening repositories by URL is turned off."})
        if path == "/api/config":
            return self._json(200, {"hosts": list(self.fetcher.hosts)})
        if path == "/api/fetched":
            return self._json(200, self.fetcher.results())
        if path.startswith("/api/fetch/"):
            job = self.fetcher.status(path.removeprefix("/api/fetch/"))
            if job is not None:
                return self._json(200, job.public())
        return self._json(404, {"error": "Not found."})

    def _fetched(self, name: str) -> BytesIO | Any | None:
        key = name.removesuffix(".json")
        if self.fetcher is None or key == name or not KEY_RE.fullmatch(key):
            self.send_error(404, "File not found")
            return None
        try:
            # Stays open for copyfile(); the caller closes it.
            file = (self.fetcher.folder / name).open("rb")
        except OSError:
            self.send_error(404, "File not found")
            return None
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(os.fstat(file.fileno()).st_size))
        self.end_headers()
        return file

    def do_POST(self) -> None:
        # The body may stay unread on an error, so never reuse this connection.
        self.close_connection = True
        status, value = self._post()
        with self._json(status, value) as body:
            self.wfile.write(body.read())

    def _post(self) -> tuple[int, dict[str, Any]]:
        if self.fetcher is None or urlsplit(self.path).path != "/api/fetch":
            return 404, {"error": "Not found."}
        # Another website cannot send this content type without a CORS preflight, which
        # this server never grants. The Origin check says the same thing a second way.
        origin = self.headers.get("Origin")
        same_origin = (
            origin is None
            or origin.partition("://")[2] == self.headers.get("Host")
            # Set by the browser, never by a page. Helps behind a proxy that changes Host.
            or self.headers.get("Sec-Fetch-Site") == "same-origin"
        )
        if self.headers.get_content_type() != "application/json" or not same_origin:
            return 403, {"error": "Requests must come from the gitviz page."}
        length = self.headers.get("Content-Length", "")
        if not re.fullmatch(r"[0-9]{1,6}", length) or int(length) > MAX_BODY:
            return 400, {"error": "Bad request."}
        try:
            body = json.loads(self.rfile.read(int(length)))
        except (ValueError, RecursionError, HTTPException):
            return 400, {"error": "Bad request."}
        if not isinstance(body, dict) or not isinstance(body.get("url"), str):
            return 400, {"error": "Bad request."}
        try:
            job = self.fetcher.submit(body["url"], refresh=body.get("refresh") is True)
        except FetchError as err:
            return 400, {"error": str(err)}
        return 202, job.public()

    def copyfile(self, source: Any, outputfile: Any) -> None:
        """Send a file, but not forever to someone who takes it very slowly."""
        start = time.monotonic()
        sent = 0
        while chunk := source.read(_COPY_BYTES):
            allowed = min(RESPONSE_TIMEOUT + sent / MIN_SPEED, MAX_RESPONSE_TIME)
            if time.monotonic() - start > allowed:
                raise TimeoutError("the response took too long")
            outputfile.write(chunk)
            sent += len(chunk)

    def list_directory(self, path: str | os.PathLike[str]) -> BytesIO | None:
        self.send_error(404, "File not found")
        return None

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def log_message(self, format: str, *args: Any) -> None:
        # As in http.server, so that a real backslash differs from an escaped character.
        message = escape((format % args).replace("\\", "\\\\"))
        log.info("%s %s", self.address_string(), message)


class Server(ThreadingHTTPServer):
    """One thread per connection, up to a limit. More connections are closed at once."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self._free = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(*args, **kwargs)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._free.acquire(blocking=False):
            log.warning("closing a connection: %d are open already", MAX_CONNECTIONS)
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._free.release()  # no thread was started
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._free.release()


def make_server(
    host: str,
    port: int,
    root: Path,
    fetcher: Fetcher | None = None,
    allowed_hosts: frozenset[str] = frozenset(),
) -> ThreadingHTTPServer:
    handler = partial(Handler, directory=str(root), fetcher=fetcher, allowed_hosts=allowed_hosts)
    return Server((host, port), handler)


def _port(env: Mapping[str, str]) -> int:
    text = env.get(ENV_PORT, "").strip()
    if not text:
        return DEFAULT_PORT
    try:
        port = int(text)
    except ValueError as err:
        raise ConfigError(f"{ENV_PORT} must be a port number, got {text!r}") from err
    if not 0 <= port <= 65535:
        raise ConfigError(f"{ENV_PORT} must be between 0 and 65535, got {port}")
    return port


def _positive(env: Mapping[str, str], name: str, default: int) -> int:
    text = env.get(name, "").strip()
    if not text:
        return default
    if not text.isascii() or not text.isdigit() or int(text) == 0:
        raise ConfigError(f"{name} must be a whole number greater than 0, got {text!r}")
    return int(text)


def _allowed_hosts(env: Mapping[str, str]) -> frozenset[str]:
    names = {part.strip().lower() for part in env.get(ENV_ALLOWED_HOSTS, "").split(",")} - {""}
    for name in names:
        if not re.fullmatch(r"[a-z0-9_]([a-z0-9._-]*[a-z0-9_])?", name):
            raise ConfigError(f"{ENV_ALLOWED_HOSTS}: not a host name without port: {name!r}")
    return frozenset(names)


def make_fetcher(env: Mapping[str, str]) -> Fetcher | None:
    """The URL feature from the environment, or None when it is off."""
    folder = env.get(ENV_FETCH_DIR, "").strip()
    try:
        hosts = parse_hosts(env.get(ENV_FETCH_HOSTS, DEFAULT_HOSTS))
    except ValueError as err:
        raise ConfigError(f"{ENV_FETCH_HOSTS}: {err}") from err
    limits = Limits(
        timeout=_positive(env, ENV_FETCH_TIMEOUT, DEFAULT_TIMEOUT),
        max_bytes=_positive(env, ENV_FETCH_MAX_MB, DEFAULT_MAX_MB) * 1024 * 1024,
        max_commits=_positive(env, ENV_FETCH_MAX_COMMITS, DEFAULT_MAX_COMMITS),
        keep=_positive(env, ENV_FETCH_KEEP, DEFAULT_KEEP),
    )
    if not folder or not hosts:
        return None
    return Fetcher(Path(folder), hosts, limits, env.get(ENV_GIT, "").strip() or "git")


def _start_fetcher(fetcher: Fetcher | None) -> Fetcher | None:
    """Start the worker. The viewer stays useful without it, so a bad folder only warns."""
    if fetcher is None:
        log.debug("opening repositories by URL is off")
        return None
    try:
        fetcher.start()
    except OSError as err:
        log.error(
            "opening repositories by URL is off: %s is not writable by uid %d: %s",
            fetcher.folder, os.geteuid(), err,
        )  # fmt: skip
        return None
    log.info("repositories can be opened by URL from %s", ", ".join(fetcher.hosts))
    return fetcher


def healthcheck(port: int) -> bool:
    url = f"http://127.0.0.1:{port}/"
    try:
        with urllib.request.urlopen(url, timeout=HEALTH_TIMEOUT) as resp:
            return int(resp.status) == 200
    except (urllib.error.URLError, OSError):
        return False


def _setup_logging(env: Mapping[str, str]) -> tuple[logging.Logger, logging.Handler, Any]:
    level_name = env.get(ENV_LOG_LEVEL, "").strip().upper() or "INFO"
    level = logging.getLevelNamesMapping().get(level_name, logging.INFO)
    pkg_logger = logging.getLogger("gitviz")
    saved = (pkg_logger.level, pkg_logger.propagate)
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(LogFormatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    pkg_logger.addHandler(handler)
    pkg_logger.setLevel(level)
    pkg_logger.propagate = False
    return pkg_logger, handler, saved


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m gitviz.serve", description="Serve the gitviz viewer and data."
    )
    parser.add_argument("--healthcheck", action="store_true", help="check the local server")
    args = parser.parse_args(argv)
    env = os.environ if env is None else env

    try:
        port = _port(env)
        allowed_hosts = _allowed_hosts(env)
        fetcher = None if args.healthcheck else make_fetcher(env)
    except ConfigError as err:
        print(f"gitviz.serve: configuration error: {err}", file=sys.stderr)
        return 1
    if args.healthcheck:
        return 0 if healthcheck(port) else 1

    root = Path(env.get(ENV_WEB_ROOT, "").strip() or DEFAULT_WEB_ROOT)
    if not (root / "index.html").is_file():
        print(f"gitviz.serve: configuration error: no index.html in {root}", file=sys.stderr)
        return 1
    host = env.get(ENV_HOST, "").strip() or DEFAULT_HOST

    pkg_logger, handler, saved = _setup_logging(env)
    try:
        fetcher = _start_fetcher(fetcher)
        try:
            server = make_server(host, port, root, fetcher, allowed_hosts)
        except OSError as err:
            if fetcher:
                fetcher.stop()
            log.error("cannot listen on %s:%d: %s", host, port, err)
            return 1

        def _on_signal(signum: int, frame: FrameType | None) -> None:
            # shutdown() waits for serve_forever() to return, so call it from another thread.
            threading.Thread(target=server.shutdown, daemon=True).start()

        previous = {sig: signal.signal(sig, _on_signal) for sig in (signal.SIGTERM, signal.SIGINT)}
        try:
            bound_host, bound_port = server.server_address[:2]
            log.info(
                "gitviz %s listening on http://%s:%s/ serving %s",
                __version__,
                bound_host,
                bound_port,
                root,
            )
            if not allowed_hosts:
                log.warning(
                    "%s is empty, so any name is accepted. Set it to the names of this page.",
                    ENV_ALLOWED_HOSTS,
                )
            server.serve_forever()
        finally:
            if fetcher:
                fetcher.stop()
            server.server_close()
            for sig, before in previous.items():
                signal.signal(sig, before)
        log.info("stopped")
        return 0
    finally:
        pkg_logger.removeHandler(handler)
        pkg_logger.setLevel(saved[0])
        pkg_logger.propagate = saved[1]


if __name__ == "__main__":
    sys.exit(main())
