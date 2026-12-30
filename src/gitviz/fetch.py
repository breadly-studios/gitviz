"""Visualize a repository from its URL: clone the history, extract it, keep the JSON.

The web server hands URLs typed by users to :class:`Fetcher`. Only hosts that the operator
listed are contacted, no credentials are ever sent, and one job runs at a time with limits
on time, size and number of commits. The clone holds history only (``--filter=blob:none``)
and is deleted as soon as its JSON is written.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import queue
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from gitviz.extract import (
    Document,
    ExtractError,
    HistoryTooLargeError,
    HistoryTooSlowError,
    extract,
    iso_time,
    write_bytes_atomic,
    write_json,
)
from gitviz.gitcmd import GitError, run_capped

log = logging.getLogger("gitviz.fetch")

DEFAULT_HOSTS = "github.com,gitlab.com,codeberg.org"
DEFAULT_TIMEOUT = 300
DEFAULT_MAX_MB = 1024
DEFAULT_MAX_COMMITS = 20000
DEFAULT_KEEP = 50

MAX_URL_LEN = 500
MAX_QUEUE = 10
MAX_REMEMBERED = 200  # finished jobs whose state is kept in memory
REFRESH_AFTER = 60  # seconds; a younger result is reused instead of cloned again
META_SUFFIX = ".meta.json"
# Extraction runs inside the web server, so these keep a hostile history from using up its
# memory. One file change needs about 320 bytes once parsed.
MAX_LOG_BYTES = 48 * 1024 * 1024
MAX_CHANGES = 1_000_000
MAX_MAILMAP_BYTES = 1024 * 1024
MAILMAP_TIMEOUT = 30

KEY_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,120}-[0-9a-f]{10}")
_SEGMENT_RE = re.compile(r"\.?[A-Za-z0-9_][A-Za-z0-9._-]{0,99}")  # .github is a real name
_HOST_RE = re.compile(r"[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?")
_PROGRESS_RE = re.compile(rb"(Receiving objects|Resolving deltas):\s+(\d+)%")
# Pages of a repository on GitHub, GitLab and Forgejo. What follows them is not its path.
_PAGE_WORDS = {
    "-", "tree", "blob", "src", "commit", "commits", "branches", "tags", "releases",
    "pull", "pulls", "issues", "wiki", "actions", "graphs", "merge_requests",
}  # fmt: skip


class FetchError(Exception):
    """A request that cannot be done. The message is shown to the user."""


@dataclass(frozen=True)
class Target:
    """A repository on an allowed host."""

    scheme: str
    host: str
    path: str  # owner/name, or group/subgroup/name on GitLab

    @property
    def url(self) -> str:
        return f"{self.scheme}://{self.host}/{self.path}"

    @property
    def clone_url(self) -> str:
        return f"{self.url}.git"

    @property
    def key(self) -> str:
        """File name for the result. The hash keeps similar names apart."""
        # GitHub, GitLab and Forgejo all ignore case in owner and repository names.
        canonical = f"{self.host}/{self.path}".lower()
        slug = re.sub(r"[^a-z0-9._-]+", "-", canonical)[:120].rstrip("-.")
        return f"{slug}-{hashlib.sha256(canonical.encode()).hexdigest()[:10]}"


def parse_hosts(text: str) -> dict[str, str]:
    """``"github.com,http://git.example.org:3000"`` -> host to scheme. https unless stated."""
    hosts: dict[str, str] = {}
    for part in text.split(","):
        entry = part.strip().lower().rstrip("/")
        if not entry:
            continue
        scheme, sep, host = entry.partition("://")
        if not sep:
            scheme, host = "https", entry
        if scheme not in {"http", "https"} or not _HOST_RE.fullmatch(host):
            raise ValueError(f"not a host name: {part.strip()!r}")
        hosts[host] = scheme
    return hosts


def parse_target(text: str, hosts: Mapping[str, str]) -> Target:
    """Turn what a user typed into a repository on an allowed host."""
    value = text.strip()
    if not value:
        raise FetchError("Enter the URL of a repository.")
    if len(value) > MAX_URL_LEN or not value.isprintable() or "\\" in value:
        raise FetchError("That is not a valid repository URL.")
    ssh = re.fullmatch(r"(?:ssh://)?git@([^/:]+)(?::\d+/|[:/])(.+)", value)
    if ssh:
        value = f"https://{ssh.group(1)}/{ssh.group(2)}"
    elif "://" not in value:
        value = f"https://{value}"
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as err:
        raise FetchError("That is not a valid repository URL.") from err
    if parts.scheme.lower() not in {"http", "https"}:
        raise FetchError("Use an https:// URL.")
    if "@" in parts.netloc:
        raise FetchError("Leave the user name and password out of the URL.")
    name = parts.hostname or ""
    host = f"{name}:{port}" if port else name
    if host not in hosts:
        name, host = name.removeprefix("www."), host.removeprefix("www.")
    if host not in hosts:
        allowed = ", ".join(hosts)
        raise FetchError(f"{host or 'This host'} is not on the list of allowed hosts ({allowed}).")
    segments = [s for s in parts.path.split("/") if s]
    # On gitlab.com a project in a subgroup can be called "src"; its pages all follow "-".
    page_words = {"-"} if name == "gitlab.com" else _PAGE_WORDS
    for i, segment in enumerate(segments):
        if i >= 2 and segment in page_words:
            segments = segments[:i]
            break
    if name == "github.com":
        segments = segments[:2]
    if segments:
        segments[-1] = segments[-1].removesuffix(".git")
    if len(segments) < 2:
        raise FetchError("The URL must include the owner and the repository name.")
    if len(segments) > 10 or not all(_SEGMENT_RE.fullmatch(s) for s in segments):
        raise FetchError("That is not a valid repository URL.")
    return Target(hosts[host], host, "/".join(segments))


@dataclass(frozen=True)
class Limits:
    timeout: int = DEFAULT_TIMEOUT
    max_bytes: int = DEFAULT_MAX_MB * 1024 * 1024
    max_commits: int = DEFAULT_MAX_COMMITS
    keep: int = DEFAULT_KEEP


@dataclass
class Job:
    """State of one request, as the page sees it."""

    key: str
    url: str
    state: str = "queued"  # queued, cloning, reading, ready, failed
    percent: int | None = None
    error: str | None = None
    finished: float = 0.0

    def public(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "url": self.url,
            "state": self.state,
            "percent": self.percent,
            "error": self.error,
        }


def git_env(scheme: str) -> dict[str, str]:
    """Environment for git: no user or system config, no prompts, no credentials."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GITVIZ_", "SSH_"))}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        GIT_ALLOW_PROTOCOL=scheme,
        # The clone has no file contents; never download them one by one afterwards.
        GIT_NO_LAZY_FETCH="1",
        LC_ALL="C.UTF-8",
    )
    return env


def _network_git(git: str) -> list[str]:
    return [
        git,
        "-c", "credential.helper=",
        "-c", "core.askPass=",
        # Redirects could lead away from the allowed host.
        "-c", "http.followRedirects=false",
        "-c", "http.lowSpeedLimit=1000",
        "-c", "http.lowSpeedTime=30",
    ]  # fmt: skip


def clone_command(git: str, url: str, dest: Path) -> list[str]:
    return [
        *_network_git(git),
        "clone", "--bare", "--no-tags", "--filter=blob:none", "--template=", "--progress",
        "--", url, str(dest),
    ]  # fmt: skip


def reading_env(git: str, clone: Path, scheme: str) -> dict[str, str]:
    """Environment for reading ``clone``, after getting the one file that git log needs.

    git looks up author names in ``HEAD:.mailmap``, which a clone without file contents
    does not have. Download it, or tell git to do without it: git log fails otherwise.
    """
    env = git_env(scheme)
    lazy = {k: v for k, v in env.items() if k != "GIT_NO_LAZY_FETCH"}
    cmd = [*_network_git(git), "-C", str(clone), "cat-file", "blob", "HEAD:.mailmap"]
    try:
        run_capped(cmd, env=lazy, timeout=MAILMAP_TIMEOUT, max_bytes=MAX_MAILMAP_BYTES)
    except GitError as err:
        log.debug("reading without a mailmap: %s", err)  # most repositories have none
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="mailmap.blob", GIT_CONFIG_VALUE_0="")
    return env


def tree_size(root: Path) -> int:
    total = 0
    for folder, _, names in os.walk(root):
        for name in names:
            try:
                total += (Path(folder) / name).lstat().st_size
            except OSError:
                continue  # git renames and removes temporary files while we look
    return total


def explain_clone_failure(stderr: bytes, target: Target) -> str:
    text = stderr.decode("utf-8", errors="replace")
    lowered = text.lower()
    missing = (
        "could not read username",
        "not found",
        "authentication failed",
        "returned error: 40",
    )
    if "unable to update url base from redirection" in lowered or "returned error: 30" in lowered:
        return f"{target.host} says this repository has moved. Use its current URL."
    if any(m in lowered for m in missing):
        return f"{target.url} was not found, or it is private."
    if any(m in lowered for m in ("could not resolve", "failed to connect", "timed out")):
        return f"Could not reach {target.host}."
    return f"Cloning from {target.host} failed."


class Fetcher:
    """Runs clone jobs one at a time in a background thread."""

    def __init__(
        self, folder: Path, hosts: Mapping[str, str], limits: Limits | None = None, git: str = "git"
    ) -> None:
        self.folder = folder
        self.hosts = dict(hosts)
        self.limits = limits or Limits()
        self.git = git
        self._jobs: dict[str, Job] = {}
        self._queue: queue.Queue[Target | None] = queue.Queue()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._work, name="fetch", daemon=True)

    # --- called by the web server ------------------------------------------------

    def start(self) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=self.folder):
            pass  # raises OSError now, not on the first request, if we cannot write here
        self._remove_leftovers()
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._queue.put(None)
        if self._thread.is_alive():
            self._thread.join(timeout=8)

    def submit(self, text: str, refresh: bool = False) -> Job:
        """Queue a repository, or return the job or recent result that already covers it."""
        target = parse_target(text, self.hosts)
        with self._lock:
            job = self._jobs.get(target.key)
            if job and job.state in {"queued", "cloning", "reading"}:
                return job
            age = self._age(target.key)
            if age is not None and age < REFRESH_AFTER and not refresh:
                return Job(target.key, target.url, "ready")
            waiting = sum(j.state in {"queued", "cloning", "reading"} for j in self._jobs.values())
            if waiting >= MAX_QUEUE:
                raise FetchError("Too many repositories are waiting. Try again in a minute.")
            job = Job(target.key, target.url)
            self._jobs[target.key] = job
            self._forget_old_jobs()
            self._queue.put(target)
            return job

    def status(self, key: str) -> Job | None:
        with self._lock:
            job = self._jobs.get(key)
            if job is None and KEY_RE.fullmatch(key) and self._age(key) is not None:
                return Job(key, "", "ready")
            return job

    def results(self) -> list[dict[str, Any]]:
        """What can be opened, newest first."""
        found: list[tuple[float, dict[str, Any]]] = []
        for path in self.folder.glob(f"*{META_SUFFIX}"):
            key = path.name.removesuffix(META_SUFFIX)
            if not KEY_RE.fullmatch(key) or self._age(key) is None:
                continue
            try:
                found.append((path.stat().st_mtime, json.loads(path.read_text(encoding="utf-8"))))
            except (OSError, ValueError) as err:
                log.warning("skipping %s: %s", path, err)
        return [meta for _, meta in sorted(found, key=lambda f: -f[0])]

    # --- worker ------------------------------------------------------------------

    def _age(self, key: str) -> float | None:
        try:
            return max(0.0, time.time() - (self.folder / f"{key}.json").stat().st_mtime)
        except OSError:
            return None

    def _remove_leftovers(self) -> None:
        """Delete what a killed server left: clones, half-written files, half of a result."""
        for path in self.folder.glob(".clone-*"):
            shutil.rmtree(path, ignore_errors=True)
        for path in self.folder.glob(".*.json.*"):
            path.unlink(missing_ok=True)
        for path in self.folder.glob("*.json"):
            is_meta = path.name.endswith(META_SUFFIX)
            key = path.name.removesuffix(META_SUFFIX if is_meta else ".json")
            other = self.folder / f"{key}{'.json' if is_meta else META_SUFFIX}"
            if KEY_RE.fullmatch(key) and not other.exists():
                path.unlink(missing_ok=True)

    def _forget_old_jobs(self) -> None:
        done = sorted(
            (j for j in self._jobs.values() if j.finished), key=lambda j: j.finished, reverse=True
        )
        for job in done[MAX_REMEMBERED:]:
            del self._jobs[job.key]

    def _work(self) -> None:
        while (target := self._queue.get()) is not None and not self._stop.is_set():
            job = self._jobs[target.key]
            try:
                self._run(target, job)
                state, error = "ready", None
            except FetchError as err:
                state, error = "failed", str(err)
                log.warning("%s: %s", target.url, err)
            except Exception:
                # The thread must survive anything, or every later request would hang.
                log.exception("%s: unexpected error", target.url)
                state, error = "failed", "Something went wrong on the server. Its log has details."
            with self._lock:
                job.error = error
                job.finished = time.time()
                job.state = state

    def _run(self, target: Target, job: Job) -> None:
        work = Path(tempfile.mkdtemp(prefix=".clone-", dir=self.folder))
        try:
            clone = work / "repo.git"
            job.state = "cloning"
            log.info("cloning %s", target.clone_url)
            self._clone(target, clone, job)
            job.state, job.percent = "reading", None
            try:
                doc = extract(
                    clone,
                    git=self.git,
                    max_commits=self.limits.max_commits,
                    exact_renames=True,
                    env=reading_env(self.git, clone, target.scheme),
                    timeout=self.limits.timeout,
                    max_bytes=MAX_LOG_BYTES,
                    max_changes=MAX_CHANGES,
                )
            except HistoryTooLargeError as err:
                log.warning("%s: %s", target.url, err)
                raise FetchError(f"The history of {target.url} is too large to show.") from err
            except HistoryTooSlowError as err:
                log.warning("%s: %s", target.url, err)
                raise FetchError(f"Reading the history of {target.url} took too long.") from err
            except ExtractError as err:
                log.warning("%s: %s", target.url, err)
                raise FetchError(f"{target.url} has no history that can be shown.") from err
            doc["repo"] = target.path
            self._publish(target, doc)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _publish(self, target: Target, doc: Document) -> None:
        commits = doc["graph"]["commits"]
        if not commits:
            raise FetchError(f"{target.url} has no commits yet.")

        meta = {
            "key": target.key,
            "name": target.path,
            "host": target.host,
            "url": target.url,
            "commits": len(commits),
            "first": iso_time(commits[0]["t"]),
            "last": iso_time(commits[-1]["t"]),
            "generated": doc["generated"],
        }
        try:
            write_json(doc, self.folder / f"{target.key}.json")
            write_bytes_atomic(
                json.dumps(meta, ensure_ascii=False).encode(),
                self.folder / f"{target.key}{META_SUFFIX}",
            )
        except HistoryTooLargeError as err:
            log.warning("%s: %s", target.url, err)
            raise FetchError(f"The history of {target.url} is too large to show.") from err
        except ExtractError as err:
            log.error("%s", err)
            raise FetchError("The server could not save the result.") from err
        log.info("wrote %s (%d commits)", target.key, len(commits))
        self._expire()

    def _expire(self) -> None:
        metas = sorted(
            self.folder.glob(f"*{META_SUFFIX}"), key=lambda p: p.stat().st_mtime, reverse=True
        )
        for meta in metas[self.limits.keep :]:
            key = meta.name.removesuffix(META_SUFFIX)
            (self.folder / f"{key}.json").unlink(missing_ok=True)
            meta.unlink(missing_ok=True)

    def _clone(self, target: Target, dest: Path, job: Job) -> None:
        stderr = self._run_clone(
            clone_command(self.git, target.clone_url, dest), git_env(target.scheme), dest, job
        )
        if stderr is not None:
            raise FetchError(explain_clone_failure(stderr, target))

    def _run_clone(
        self, cmd: Sequence[str], env: Mapping[str, str], dest: Path, job: Job
    ) -> bytes | None:
        """Run git clone. Returns None on success, else the end of its stderr."""
        deadline = time.monotonic() + self.limits.timeout
        with tempfile.TemporaryFile() as err_file:
            try:
                proc = subprocess.Popen(
                    cmd,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=err_file,
                    start_new_session=True,  # so that git's helpers can be killed with it
                )
            except OSError as err:
                log.error("could not run %s: %s", cmd[0], err)
                raise FetchError("git is not available on the server.") from err

            def tail() -> bytes:
                # pread leaves alone the file position, which git's writes share.
                size = os.fstat(err_file.fileno()).st_size
                return os.pread(err_file.fileno(), 4000, max(0, size - 4000))

            try:
                while True:
                    try:
                        code = proc.wait(timeout=0.3)
                        break
                    except subprocess.TimeoutExpired:
                        pass
                    if self._stop.is_set():
                        raise FetchError("The server is shutting down.")
                    if time.monotonic() > deadline:
                        raise FetchError(
                            f"Cloning took longer than {self.limits.timeout} seconds, so it "
                            "was stopped."
                        )
                    if tree_size(dest) > self.limits.max_bytes:
                        limit = self.limits.max_bytes // (1024 * 1024)
                        raise FetchError(f"The history is larger than the {limit} MB limit.")
                    seen = _PROGRESS_RE.findall(tail())
                    if seen:
                        step, percent = seen[-1]
                        # Receiving is nearly all of the time; resolving is the last bit.
                        done = int(percent)
                        job.percent = done * 9 // 10 if step.startswith(b"Rec") else 90 + done // 10
            finally:
                if proc.poll() is None:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
            return None if code == 0 else tail()
