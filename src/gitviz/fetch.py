"""Visualize a repository from its URL: clone the history, extract it, keep the JSON.

The web server hands URLs typed by users to :class:`Fetcher`. Only hosts that the operator
listed are contacted, no credentials are ever sent, and one job runs at a time with limits
on time, size and number of commits. The clone holds history only (``--filter=blob:none``)
and is deleted as soon as its JSON is written. A result goes once its repository can no longer
be read without signing in.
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
from gitviz.gitcmd import (
    MAX_STDERR_BYTES,
    GitError,
    GitTooLargeError,
    limit_memory,
    run_capped,
    tree_size,
)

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
MAX_GIT_MEMORY = 768 * 1024 * 1024  # of each git process
MAILMAP_TIMEOUT = 30
# Each result is checked about once a day, one at a time. Only when two checks, this far apart,
# say that the repository is private or gone is it deleted.
CHECKS_NAME = ".checks.json"
CHECK_PAUSE = 60
CHECK_AFTER = 24 * 3600
CONFIRM_AFTER = 3600
CHECK_TIMEOUT = 60

KEY_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,120}-[0-9a-f]{10}")
_SEGMENT_RE = re.compile(r"\.?[A-Za-z0-9_][A-Za-z0-9._-]{0,99}")  # .github is a real name
_HOST_RE = re.compile(r"[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?")
_PROGRESS_RE = re.compile(rb"(Receiving objects|Resolving deltas):\s+(\d+)%")
_GONE_RE = re.compile(
    r"remote: .*\b(repository|project)\b.*\b(not (be )?found|does not exist)", re.IGNORECASE
)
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


Check = tuple[float, float, bool]
_ACTIVE = frozenset({"queued", "cloning", "reading"})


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
        # Nothing is ever found below a file: no .netrc, no attributes.
        HOME=os.devnull,
        XDG_CONFIG_HOME=os.devnull,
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
        # It would go on by itself after git has ended, without any limit.
        "-c", "gc.auto=0",
        "-c", "maintenance.auto=false",
        "-c", "http.lowSpeedLimit=1000",
        "-c", "http.lowSpeedTime=30",
    ]  # fmt: skip


def clone_command(git: str, url: str, dest: Path) -> list[str]:
    return [
        *_network_git(git),
        "clone", "--bare", "--no-tags", "--filter=blob:none", "--template=", "--progress",
        "--", url, str(dest),
    ]  # fmt: skip


def reading_env(git: str, clone: Path, scheme: str, max_size: int) -> dict[str, str]:
    """Environment for reading ``clone``, after getting the one file that git log needs.

    git looks up author names in ``HEAD:.mailmap``, which a clone without file contents
    does not have. Download it, or tell git to do without it: git log fails otherwise.
    """
    env = git_env(scheme)
    lazy = {k: v for k, v in env.items() if k != "GIT_NO_LAZY_FETCH"}
    cmd = [*_network_git(git), "-C", str(clone), "cat-file", "blob", "HEAD:.mailmap"]
    try:
        run_capped(
            cmd,
            env=lazy,
            timeout=MAILMAP_TIMEOUT,
            max_bytes=MAX_MAILMAP_BYTES,
            max_memory=MAX_GIT_MEMORY,
            check=lambda: check_size(clone, max_size),
        )
    except GitError as err:
        log.debug("reading without a mailmap: %s", err)  # most repositories have none
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="mailmap.blob", GIT_CONFIG_VALUE_0="")
    return env


def check_size(folder: Path, max_bytes: int) -> None:
    if tree_size(folder) > max_bytes:
        raise GitTooLargeError(f"the clone is larger than {max_bytes >> 20} MB")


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


def can_be_read(git: str, target: Target, stop: threading.Event) -> bool | None:
    """Whether anyone can read the repository. None if the host gave no clear answer.

    Hosts say the same about a private repository and one that does not exist.
    """

    def check() -> None:
        if stop.is_set():
            raise GitError("the server is shutting down")

    cmd = [*_network_git(git), "ls-remote", "--", target.clone_url, "HEAD"]
    try:
        run_capped(
            cmd,
            env=git_env(target.scheme),
            timeout=CHECK_TIMEOUT,
            max_bytes=MAX_MAILMAP_BYTES,
            max_memory=MAX_GIT_MEMORY,
            check=check,
        )
    except GitError as err:
        text = str(err)
        if "returned error: 30" in text:
            return True  # it has moved
        # Status 401, which GitHub, GitLab and Forgejo answer in both cases.
        if "fatal: could not read Username for " in text:
            return False
        # Status 404 is also what a proxy says when the host behind it is down, so the host
        # itself has to say what it did not find.
        if re.search(r"^fatal: repository '.*' not found", text, re.MULTILINE) and _GONE_RE.search(
            text
        ):
            return False
        log.debug("no clear answer about %s: %s", target.url, text)
        return None
    return True


class Fetcher:
    """Runs clone jobs one at a time in a background thread, and checks results in another."""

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
        # Result -> when it was last checked, since when it cannot be read (0: it can), and
        # whether the last answer said so.
        self._checks: dict[str, Check] = {}
        # The same moments by a clock that nobody sets, for those of this run.
        self._refused: dict[str, float] = {}
        self._started = time.monotonic()
        self._failed: queue.Queue[str | None] = queue.Queue()  # results to check now
        self._checker = threading.Thread(target=self._check_all, name="fetch-check", daemon=True)

    # --- called by the web server ------------------------------------------------

    def start(self) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=self.folder):
            pass  # raises OSError now, not on the first request, if we cannot write here
        self._remove_leftovers()
        self._checks = self._load_checks()
        self._thread.start()
        self._checker.start()

    def stop(self) -> None:
        self._stop.set()
        self._queue.put(None)
        if self._thread.is_alive():
            self._thread.join(timeout=8)
        self._failed.put(None)
        if self._checker.is_alive():
            self._checker.join(timeout=1)

    def submit(self, text: str, refresh: bool = False) -> Job:
        """Queue a repository, or return the job or recent result that already covers it."""
        target = parse_target(text, self.hosts)
        with self._lock:
            job = self._jobs.get(target.key)
            if job and job.state in _ACTIVE:
                return job
            age = self._age(target.key)
            if age is not None and age < REFRESH_AFTER and not refresh:
                return Job(target.key, target.url, "ready")
            waiting = sum(j.state in _ACTIVE for j in self._jobs.values())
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
            if state == "failed" and self._age(target.key) is not None:
                self._failed.put(target.key)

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
                    env=reading_env(self.git, clone, target.scheme, self.limits.max_bytes),
                    timeout=self.limits.timeout,
                    max_bytes=MAX_LOG_BYTES,
                    max_changes=MAX_CHANGES,
                    max_memory=MAX_GIT_MEMORY,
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
        with self._lock:
            self._checks[target.key] = (time.time(), 0.0, False)
            self._save_checks()
            self._expire()

    def _expire(self) -> None:
        metas = sorted(
            self.folder.glob(f"*{META_SUFFIX}"), key=lambda p: p.stat().st_mtime, reverse=True
        )
        for meta in metas[self.limits.keep :]:
            key = meta.name.removesuffix(META_SUFFIX)
            (self.folder / f"{key}.json").unlink(missing_ok=True)
            meta.unlink(missing_ok=True)

    # --- repositories that are no longer public ----------------------------------

    def _load_checks(self) -> dict[str, Check]:
        try:
            saved = json.loads((self.folder / CHECKS_NAME).read_text(encoding="utf-8"))
            return {
                str(key): (float(last), float(since), bool(refused))
                for key, (last, since, refused) in saved.items()
            }
        except FileNotFoundError:
            return {}
        except (OSError, ValueError, TypeError, AttributeError) as err:
            log.warning("starting the checks of results again: %s", err)
            return {}

    def _save_checks(self) -> None:
        self._checks = {k: v for k, v in self._checks.items() if self._age(k) is not None}
        try:
            write_bytes_atomic(json.dumps(self._checks).encode(), self.folder / CHECKS_NAME)
        except ExtractError as err:
            log.warning("%s", err)

    def _check_all(self) -> None:
        while not self._stop.is_set():
            try:
                try:
                    key = self._failed.get(timeout=CHECK_PAUSE)
                except queue.Empty:
                    key = self._next_check(time.time())
                if key is not None:
                    self._check(key)
            except Exception:
                log.exception("checking results: unexpected error")

    def _next_check(self, now: float) -> str | None:
        """The result whose check is due for longest."""
        due: list[tuple[float, str]] = []
        for path in self.folder.glob(f"*{META_SUFFIX}"):
            key = path.name.removesuffix(META_SUFFIX)
            age = self._age(key)
            if age is None or self._target_of(key) is None:
                continue
            last, _, refused = self._checks.get(key, (time.time() - age, 0.0, False))
            # A time in the future comes from a clock that was wrong.
            passed = now - last if last <= now else CHECK_AFTER
            over = passed - (CONFIRM_AFTER if refused else CHECK_AFTER)
            if over >= 0:
                due.append((over, key))
        return max(due)[1] if due else None

    def _target_of(self, key: str) -> Target | None:
        """The repository of a result. None if its host may not be contacted any more."""
        try:
            meta = json.loads((self.folder / f"{key}{META_SUFFIX}").read_text(encoding="utf-8"))
            target = parse_target(meta["url"], self.hosts)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, FetchError):
            return None
        return target if target.key == key else None

    def _check(self, key: str) -> None:
        """Ask the host about one result, and delete it when that is the second clear no."""
        target = self._target_of(key)
        if target is None:
            return
        file = self.folder / f"{key}.json"
        try:
            before = file.stat()
        except OSError:
            return
        readable = can_be_read(self.git, target, self._stop)
        with self._lock:
            job = self._jobs.get(key)
            try:
                changed = file.stat().st_mtime_ns != before.st_mtime_ns
            except OSError:
                return
            if changed or (job and job.state in _ACTIVE):
                return  # it is being read again, which tells more
            now = time.time()
            since = self._checks.get(key, (0.0, 0.0, False))[1]
            if readable or since > now or since < before.st_mtime:
                since = 0.0  # it can be read, or could after that answer
            if not since:
                self._refused.pop(key, None)
            gone = False
            if readable is False:
                # By both clocks, as one of them may have been set in between.
                passed = time.monotonic() - self._refused.setdefault(
                    key, self._started if since else time.monotonic()
                )
                gone = bool(since) and min(passed, now - since) >= CONFIRM_AFTER
                since = since or now
            self._checks[key] = (now, since, readable is False)
            self._save_checks()
            if gone:
                self._delete(key, target)

    def _delete(self, key: str, target: Target) -> None:
        # The result first: without it, the rest is neither listed nor served.
        (self.folder / f"{key}.json").unlink(missing_ok=True)
        (self.folder / f"{key}{META_SUFFIX}").unlink(missing_ok=True)
        job = self._jobs.get(key)
        if job and job.state == "ready":
            del self._jobs[key]
        self._refused.pop(key, None)
        if not any(j.state in _ACTIVE for j in self._jobs.values()):
            for path in self.folder.glob(".clone-*"):
                shutil.rmtree(path, ignore_errors=True)
        self._save_checks()
        log.info("deleted the history of %s, which is private or gone", target.url)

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

            limit_memory(proc.pid, MAX_GIT_MEMORY)

            def tail() -> bytes:
                # pread leaves alone the file position, which git's writes share.
                size = os.fstat(err_file.fileno()).st_size
                if size > MAX_STDERR_BYTES:
                    raise FetchError("The other server sent too many messages.")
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
