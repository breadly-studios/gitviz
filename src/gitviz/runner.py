"""Keep JSON history files up to date for the repositories on a git server.

Every GITVIZ_INTERVAL seconds this runner asks the Forgejo server at GITVIZ_GIT_BASE_URL
for all of its repositories, or takes the ones named in GITVIZ_REPOS. It keeps a bare,
history-only clone of each in ``<data>/repos``, runs the extractor on those that changed
and atomically writes ``<data>/out/<name>.json``, ``<data>/out/index.json`` and
``<data>/out/_server.json``, the recent commits of all of them together. A failing
repository is logged and keeps its previous JSON.

Usage::

    python -m gitviz.runner              # run the loop (configured from the environment)
    python -m gitviz.runner --healthcheck

See DEPLOY.md for every environment variable.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import json
import logging
import os
import re
import shutil
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from types import FrameType
from typing import Any
from urllib.parse import urlsplit

from gitviz import __version__
from gitviz.extract import (
    DEFAULT_BRANCH,
    DEFAULT_GIT,
    DEFAULT_LOG_LEVEL,
    ENV_BRANCH,
    ENV_GIT,
    ENV_LOG_LEVEL,
    ENV_SINCE,
    ENV_UNTIL,
    Document,
    ExtractError,
    HistoryTooLargeError,
    HistoryTooSlowError,
    extract,
    iso_time,
    write_bytes_atomic,
    write_json,
)
from gitviz.fetch import (
    DEFAULT_MAX_COMMITS,
    MAILMAP_TIMEOUT,
    MAX_CHANGES,
    MAX_LOG_BYTES,
    MAX_MAILMAP_BYTES,
    check_size,
)
from gitviz.gitcmd import (
    MAX_OUTPUT_BYTES,
    GitDiskFullError,
    GitError,
    GitTimeoutError,
    GitTooLargeError,
    run_capped,
)
from gitviz.logs import LogFormatter
from gitviz.server import Recent, build_server, keep_newest, recent_commits

log = logging.getLogger("gitviz.runner")

ENV_REPOS = "GITVIZ_REPOS"
ENV_BASE_URL = "GITVIZ_GIT_BASE_URL"
ENV_OWNER = "GITVIZ_OWNER"
ENV_TOKEN = "GITVIZ_FORGEJO_TOKEN"  # name of the variable, not a secret
ENV_USERNAME = "GITVIZ_GIT_USERNAME"
ENV_INTERVAL = "GITVIZ_INTERVAL"
ENV_RUN_ONCE = "GITVIZ_RUN_ONCE"
ENV_DATA_DIR = "GITVIZ_DATA_DIR"
ENV_GIT_TIMEOUT = "GITVIZ_GIT_TIMEOUT"
ENV_MAX_COMMITS = "GITVIZ_MAX_COMMITS"
ENV_HEALTH_MAX_AGE = "GITVIZ_HEALTH_MAX_AGE"

ALL_REPOS = "*"
DEFAULT_INTERVAL = 3600
DEFAULT_DATA_DIR = "/data"
DEFAULT_GIT_TIMEOUT = 600
DEFAULT_HEALTH_MAX_AGE = 900
DEFAULT_USERNAME = "gitviz"

HEARTBEAT_NAME = "heartbeat"
INDEX_NAME = "index.json"
SERVER_NAME = "_server.json"  # no repository's file starts with "_", see _NAME_RE
# While sleeping, the heartbeat is refreshed this often (seconds).
HEARTBEAT_EVERY = 60.0
# After the server's repository list could not be read, try again this soon (seconds).
LIST_RETRY = 60
LIST_TIMEOUT = 30
LIST_PAGE_SIZE = 50  # the most that Forgejo returns by default
MAX_LIST_PAGES = 200  # together at most as many as the viewer accepts in index.json
MAX_LIST_BYTES = 16 * 1024 * 1024
# Limits for one repository, far above what a large project needs, and for the disk.
MAX_REFS_BYTES = 16 * 1024 * 1024
MAX_CLONE_BYTES = 5 * 1024**3
MIN_FREE_BYTES = 512 * 1024**2
MAX_GIT_MEMORY = 1024**3  # of each git process
MAX_PACKS = 50  # every fetch adds one; git reads slowly from very many
# A repository that took too long or was too large is tried again after two intervals, then
# four and so on, but at least this often, and at once when its branches change.
MAX_PAUSE = 24 * 3600

# Repository and owner names become path components and URL segments, so only allow a
# conservative set. "index" is reserved for index.json.
_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
_FULL_NAME_RE = re.compile(r"[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}")
# C0 controls, DEL and C1 controls. A newline in the token would break git's
# credential protocol, which is line based.
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"", "0", "false", "no", "off"}

# git runs this through the shell when it needs credentials. It reads the token from the
# environment at that moment, so the token is never part of any argv, URL or file.
# printf is a shell builtin, so the value does not show up in a process list either.
CREDENTIAL_HELPER = (
    '!f() { test "$1" = get || return 0; '
    f"printf 'username=%s\\n' \"${{{ENV_USERNAME}:-{DEFAULT_USERNAME}}}\"; "
    f"printf 'password=%s\\n' \"${{{ENV_TOKEN}}}\"; }}; f"
)


class ConfigError(Exception):
    """Invalid or missing configuration. The runner exits non-zero at startup."""


class RunnerError(Exception):
    """A single repository could not be synced. The loop logs it and continues."""


class RunnerTimeoutError(RunnerError):
    """git needed more time than it was given."""


class RunnerTooLargeError(RunnerError):
    """The clone or git's answer went over a limit."""


class DiskFullError(RunnerError):
    """Too little space is left to write anything more."""


class ListError(Exception):
    """The server's list of repositories could not be read."""


@dataclass(frozen=True)
class Repo:
    name: str  # file name of its clone and JSON
    path: str  # owner/name on the server
    title: str | None = None  # shown instead of ``name``
    mirror: bool = False  # the server copies it from elsewhere


@dataclass
class State:
    """What earlier cycles found out, so that an unchanged repository costs one request."""

    refs: dict[str, str] = field(default_factory=dict)  # as hashes
    entries: dict[str, dict[str, Any]] = field(default_factory=dict)
    recent: dict[str, Recent] = field(default_factory=dict)
    # Refs at which a clone was last replaced, so that this happens once and not every cycle.
    replaced: dict[str, str] = field(default_factory=dict)
    # Refs that took too long or were too large, how often, and when to try them again.
    paused: dict[str, tuple[str, int, float]] = field(default_factory=dict)
    # Number of packs at which a clone that could not be tidied is tried again.
    tidy_at: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class Config:
    repos: tuple[str, ...]  # empty: every repository on the server
    base_url: str
    owner: str | None = None
    data_dir: Path = Path(DEFAULT_DATA_DIR)
    interval: int = DEFAULT_INTERVAL
    run_once: bool = False
    token: str | None = field(default=None, repr=False)
    git_username: str = DEFAULT_USERNAME
    branch: str = DEFAULT_BRANCH
    since: str | None = None
    until: str | None = None
    git: str = DEFAULT_GIT
    git_timeout: int = DEFAULT_GIT_TIMEOUT
    max_commits: int = DEFAULT_MAX_COMMITS

    @property
    def repos_dir(self) -> Path:
        return self.data_dir / "repos"

    @property
    def out_dir(self) -> Path:
        return self.data_dir / "out"

    def repo_url(self, repo: Repo) -> str:
        return f"{self.base_url}/{repo.path}.git"


# --- configuration ----------------------------------------------------------


def _get(env: Mapping[str, str], name: str) -> str | None:
    value = env.get(name, "").strip()
    return value or None


def _required(env: Mapping[str, str], name: str, example: str) -> str:
    value = _get(env, name)
    if value is None:
        raise ConfigError(f"{name} is not set (example: {name}={example})")
    return value


def _positive_int(env: Mapping[str, str], name: str, default: int) -> int:
    text = _get(env, name)
    if text is None:
        return default
    try:
        value = int(text)
    except ValueError as err:
        raise ConfigError(f"{name} must be a whole number, got {text!r}") from err
    if value <= 0:
        raise ConfigError(f"{name} must be greater than 0, got {value}")
    return value


def _flag(env: Mapping[str, str], name: str) -> bool:
    text = (_get(env, name) or "").lower()
    if text in _TRUE:
        return True
    if text in _FALSE:
        return False
    raise ConfigError(f"{name} must be 1 or 0, got {text!r}")


def _check_name(value: str, var: str) -> None:
    if not _NAME_RE.fullmatch(value) or value.endswith(".git"):
        raise ConfigError(
            f"{var}: invalid name {value!r} (use letters, digits, '.', '_' and '-', "
            "start with a letter or digit, no .git suffix)"
        )


def _parse_repos(text: str) -> tuple[str, ...]:
    repos = tuple(part.strip() for part in text.split(",") if part.strip())
    if not repos:
        raise ConfigError(f"{ENV_REPOS} lists no repositories")
    for name in repos:
        _check_name(name, ENV_REPOS)
        if name.lower() == "index":
            raise ConfigError(f"{ENV_REPOS}: the name 'index' is reserved for {INDEX_NAME}")
    seen: set[str] = set()
    for name in repos:
        if name in seen:
            raise ConfigError(f"{ENV_REPOS}: duplicate repository {name!r}")
        seen.add(name)
    return repos


def load_config(env: Mapping[str, str]) -> Config:
    """Build the configuration from environment variables. Raises ConfigError."""
    base_url = _required(env, ENV_BASE_URL, "https://git.example.org").rstrip("/")
    repos_text = _get(env, ENV_REPOS) or ALL_REPOS
    owner = _get(env, ENV_OWNER)
    if owner is not None:
        _check_name(owner, ENV_OWNER)

    repos: tuple[str, ...] = ()
    if repos_text == ALL_REPOS:
        if urlsplit(base_url).scheme.lower() not in {"http", "https"}:
            raise ConfigError(
                f"{ENV_BASE_URL} must start with http:// or https:// to list all repositories"
            )
    else:
        repos = _parse_repos(repos_text)
        if owner is None:
            raise ConfigError(f"{ENV_OWNER} is not set (example: {ENV_OWNER}=homelab)")

    if base_url.startswith("-"):
        raise ConfigError(f"{ENV_BASE_URL} must not start with '-'")
    if "@" in urlsplit(base_url).netloc:
        raise ConfigError(
            f"{ENV_BASE_URL} must not contain credentials; set {ENV_TOKEN} for authentication"
        )
    token = _get(env, ENV_TOKEN)
    if token is not None and _CONTROL_RE.search(token):
        # Never echo the value: it is a secret, and the bad character could be anywhere.
        raise ConfigError(f"{ENV_TOKEN} contains control characters (for example a newline)")
    git_username = _get(env, ENV_USERNAME) or DEFAULT_USERNAME
    if _CONTROL_RE.search(git_username):
        raise ConfigError(f"{ENV_USERNAME} contains control characters: {git_username!r}")

    return Config(
        repos=repos,
        base_url=base_url,
        owner=owner,
        data_dir=Path(_get(env, ENV_DATA_DIR) or DEFAULT_DATA_DIR),
        interval=_positive_int(env, ENV_INTERVAL, DEFAULT_INTERVAL),
        run_once=_flag(env, ENV_RUN_ONCE),
        token=token,
        git_username=git_username,
        branch=_get(env, ENV_BRANCH) or DEFAULT_BRANCH,
        since=_get(env, ENV_SINCE),
        until=_get(env, ENV_UNTIL),
        git=_get(env, ENV_GIT) or DEFAULT_GIT,
        git_timeout=_positive_int(env, ENV_GIT_TIMEOUT, DEFAULT_GIT_TIMEOUT),
        max_commits=_positive_int(env, ENV_MAX_COMMITS, DEFAULT_MAX_COMMITS),
    )


def prepare_data_dir(cfg: Config) -> None:
    """Create the data layout and check it is writable. Raises ConfigError."""
    for path in (cfg.data_dir, cfg.repos_dir, cfg.out_dir):
        try:
            path.mkdir(parents=True, exist_ok=True)
        except OSError as err:
            raise ConfigError(f"cannot create {path}: {err}") from err
        if not os.access(path, os.W_OK | os.X_OK):
            raise ConfigError(
                f"{path} is not writable by uid {os.geteuid()}; "
                "fix the ownership of the data folder (see DEPLOY.md)"
            )


def remove_leftovers(cfg: Config) -> None:
    """Delete the half-made clones and JSON files of a runner that was killed."""
    for path in cfg.repos_dir.glob(".*.git.tmp"):
        _remove_tree(path)
    for path in cfg.out_dir.glob(".*.json.*"):
        try:
            path.unlink(missing_ok=True)
        except OSError as err:
            log.warning("could not remove %s: %s", path, err)


# --- which repositories -----------------------------------------------------


def file_name(path: str) -> str:
    """File name for ``owner/name``. Different repositories never share one."""
    owner, _, name = path.partition("/")
    plain = f"{owner}.{name}"
    if "." not in owner and _NAME_RE.fullmatch(plain) and not plain.endswith(".git"):
        return plain
    # Rare: a dot in the owner, or a long name. Without dots it cannot equal a plain one.
    slug = re.sub(r"[^A-Za-z0-9]+", "-", path)[:80].strip("-")
    return f"{slug or 'repo'}-{hashlib.sha256(path.lower().encode()).hexdigest()[:10]}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The token must not follow a redirect to another host."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def _list_page(cfg: Config, page: int) -> tuple[list[Any], int | None]:
    """One page of the server's repositories, and how many there are in all."""
    url = f"{cfg.base_url}/api/v1/repos/search?sort=id&limit={LIST_PAGE_SIZE}&page={page}"
    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    if cfg.token:
        request.add_header("Authorization", f"token {cfg.token}")
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=LIST_TIMEOUT) as response:
            raw = response.read(MAX_LIST_BYTES + 1)
            total = response.headers.get("X-Total-Count", "")
    except urllib.error.HTTPError as err:
        with err:
            raise ListError(f"{url} answered HTTP {err.code}") from err
    except (OSError, http.client.HTTPException) as err:
        raise ListError(f"could not reach {url}: {err}") from err
    if len(raw) > MAX_LIST_BYTES:
        raise ListError(f"{url} sent more than {MAX_LIST_BYTES >> 20} MB")
    try:
        items = json.loads(raw)["data"]
        count = int(total) if total.isdecimal() else None
    except (ValueError, KeyError, TypeError, RecursionError) as err:
        raise ListError(f"{url} did not answer like a Forgejo server") from err
    if not isinstance(items, list):
        raise ListError(f"{url} did not answer like a Forgejo server")
    return items, count


def _hidden(item: dict[str, Any]) -> bool:
    """Whether the server shows this repository only to people who sign in."""
    owner = item.get("owner")
    visibility = owner.get("visibility") if isinstance(owner, dict) else None
    return bool(
        item.get("private") or item.get("internal") or visibility not in {None, "", "public"}
    )


def list_repos(cfg: Config) -> list[Repo]:
    """Every public repository on the server that has commits, most recently changed first.

    The token may read private ones too, but everyone who can open the viewer would see them.
    They are shown only when GITVIZ_REPOS names them.
    """
    found: dict[str, tuple[str, Repo]] = {}
    seen = hidden = 0
    for page in range(1, MAX_LIST_PAGES + 1):
        items, total = _list_page(cfg, page)
        seen += len(items)
        for item in items:
            path = item.get("full_name") if isinstance(item, dict) else None
            if not isinstance(path, str) or not _FULL_NAME_RE.fullmatch(path):
                log.warning("skipping a repository with an unexpected name: %.200r", path)
                continue
            if _hidden(item):
                hidden += 1
                continue
            owner, _, name = path.partition("/")
            if {owner, name} & {".", ".."} or item.get("empty"):
                continue
            if cfg.owner is not None and owner.lower() != cfg.owner.lower():
                continue
            repo = Repo(file_name(path), path, path, mirror=item.get("mirror") is True)
            other = found.get(repo.name)
            if other and other[1].path.lower() != path.lower():
                # Almost impossible by chance. The older repository keeps the file.
                log.warning("skipping %s: %s has the same file name", path, other[1].path)
                continue
            found[repo.name] = (str(item.get("updated_at", "")), repo)
        if not items or (total is not None and seen >= total):
            break
    else:
        log.warning("the server has more repositories than are shown")
    if hidden:
        log.info("%d private repositories are left out. GITVIZ_REPOS can name them", hidden)
    elif not found:
        raise ListError(f"{cfg.base_url} lists no repositories with commits")
    return [repo for _, repo in sorted(found.values(), key=lambda f: f[0], reverse=True)]


def remove_others(cfg: Config, repos: Sequence[Repo]) -> None:
    """Delete the clones and JSON of repositories that are no longer on the server."""
    names = {repo.name for repo in repos}
    for path in cfg.out_dir.glob("*.json"):
        if path.name not in {INDEX_NAME, SERVER_NAME} and path.stem not in names:
            log.info("removing %s: its repository is no longer listed", path)
            try:
                path.unlink(missing_ok=True)
            except OSError as err:
                log.warning("could not remove %s: %s", path, err)
    for path in cfg.repos_dir.glob("*.git"):
        if path.name.removesuffix(".git") not in names:
            _remove_tree(path)


# --- git --------------------------------------------------------------------


def git_protocol(base_url: str) -> str:
    """What git calls the ways to reach ``base_url``."""
    scheme, sep, _ = base_url.partition("://")
    if sep:
        # The proxy in front of the server may send http on to https.
        return "http:https" if scheme.lower() == "http" else scheme.lower()
    return "ssh" if ":" in base_url.partition("/")[0] else "file"


def git_env(cfg: Config) -> dict[str, str]:
    """Environment for git clone and fetch. The token travels only in GITVIZ_FORGEJO_TOKEN."""
    env = {k: v for k, v in os.environ.items() if k not in {ENV_TOKEN, ENV_USERNAME}}
    for key in ("GIT_ASKPASS", "SSH_ASKPASS"):
        env.pop(key, None)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_ALLOW_PROTOCOL"] = git_protocol(cfg.base_url)
    if cfg.token:
        env[ENV_TOKEN] = cfg.token
        env[ENV_USERNAME] = cfg.git_username
        # An empty credential.helper clears helpers from other config files; ours is
        # scoped to the base URL so the token is never offered to another host.
        env["GIT_CONFIG_COUNT"] = "2"
        env["GIT_CONFIG_KEY_0"] = "credential.helper"
        env["GIT_CONFIG_VALUE_0"] = ""
        env["GIT_CONFIG_KEY_1"] = f"credential.{cfg.base_url}.helper"
        env["GIT_CONFIG_VALUE_1"] = CREDENTIAL_HELPER
    return env


def network_options(cfg: Config) -> list[str]:
    # What is left running after git has ended would have no limit.
    options = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"]
    if not cfg.repos:
        # The server has just listed the current names. A name in GITVIZ_REPOS may be an old
        # one, which the server answers with a redirect to the new one.
        options += ["-c", "http.followRedirects=false"]
    return options


def check_disk(cfg: Config) -> None:
    if shutil.disk_usage(cfg.data_dir).free < MIN_FREE_BYTES:
        raise DiskFullError(
            f"less than {MIN_FREE_BYTES >> 20} MB are free in {cfg.data_dir}, so nothing is written"
        )


def run_git(
    cfg: Config,
    args: Sequence[str],
    *,
    folder: Path | None = None,
    max_size: int | None = None,
    max_bytes: int = MAX_OUTPUT_BYTES,
) -> bytes:
    """Run git. ``folder`` is the clone that it writes to, which is watched."""
    cmd = [cfg.git, *network_options(cfg), *args]

    def check() -> None:
        if folder is None:
            return
        check_size(folder, max_size or MAX_CLONE_BYTES)
        try:
            check_disk(cfg)
        except DiskFullError as err:
            raise GitDiskFullError(str(err)) from err

    log.debug("running %s", cmd)
    try:
        # Unlike subprocess.run, this also kills the helpers of a git that times out. They
        # would wait for a server that hangs forever, and add up until no process can start.
        out = run_capped(
            cmd,
            env=git_env(cfg),
            timeout=cfg.git_timeout,
            max_bytes=max_bytes,
            max_memory=MAX_GIT_MEMORY,
            check=check,
        )
        check()  # git may have been done before the first look
        return out
    except GitTimeoutError as err:
        raise RunnerTimeoutError(f"git {args[-3:]}: {err}") from err
    except GitTooLargeError as err:
        raise RunnerTooLargeError(f"git {args[-3:]}: {err}") from err
    except GitDiskFullError as err:
        raise DiskFullError(str(err)) from err
    except GitError as err:
        raise RunnerError(f"git: {err}") from err


def _remove_tree(path: Path) -> None:
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        pass
    except OSError as err:
        log.warning("could not remove %s: %s", path, err)


def remote_refs(cfg: Config, repo: Repo) -> str:
    """The server's branches and default branch. Any push to a branch changes this text."""
    ls_remote = ["ls-remote", "--symref", "--", cfg.repo_url(repo), "HEAD", "refs/heads/*"]
    out = run_git(cfg, ls_remote, max_bytes=MAX_REFS_BYTES)
    return out.decode("utf-8", errors="replace")


def remove_partial_packs(mirror: Path) -> None:
    """Delete what a git that was killed had received so far. No other git may be running."""
    pack = mirror / "objects" / "pack"
    for path in (*pack.glob("tmp_*"), *pack.glob(".tmp-*")):
        with contextlib.suppress(OSError):
            path.unlink()
    for path in (mirror / "objects").glob("tmp_objdir-*"):
        _remove_tree(path)


def tidy(cfg: Config, repo: Repo, state: State) -> None:
    """Put many small packs into one, which git would otherwise do unwatched."""
    mirror = cfg.repos_dir / f"{repo.name}.git"
    packs = sum(1 for _ in (mirror / "objects" / "pack").glob("*.pack"))
    if packs <= max(MAX_PACKS, state.tidy_at.get(repo.name, 0)):
        return
    touch_heartbeat(cfg.data_dir)
    state.tidy_at[repo.name] = packs + MAX_PACKS
    try:
        # The old packs stay until the new one is complete.
        gc = ["-C", str(mirror), "gc", "--quiet", "--force"]
        run_git(cfg, gc, folder=mirror, max_size=3 * MAX_CLONE_BYTES)
        del state.tidy_at[repo.name]
    except RunnerError as err:
        log.warning("could not tidy %s: %s", mirror.name, err)
        remove_partial_packs(mirror)


def sync_mirror(cfg: Config, repo: Repo, refs: str, fresh: bool = False) -> Path:
    """Clone or update the bare, history-only clone of ``repo`` and return its path.

    ``fresh`` replaces an existing clone, once the new one is complete.
    """
    url = cfg.repo_url(repo)
    mirror = cfg.repos_dir / f"{repo.name}.git"
    if mirror.is_dir() and not fresh:
        log.info("fetching %s", url)
        git = ["-C", str(mirror)]
        run_git(cfg, [*git, "remote", "set-url", "origin", url])
        branches = "+refs/heads/*:refs/heads/*"
        fetch = [*git, "fetch", "--prune", "--no-tags", "--quiet", "origin", branches]
        remove_partial_packs(mirror)  # of a runner that was killed
        try:
            run_git(cfg, fetch, folder=mirror)
        except RunnerError:
            remove_partial_packs(mirror)
            raise
        default = re.search(r"^ref: (refs/heads/\S+)\tHEAD$", refs, re.MULTILINE)
        if default:  # it may have been changed on the server since the clone
            run_git(cfg, [*git, "symbolic-ref", "HEAD", default.group(1)])
        return mirror
    # Clone next to the target and rename, so an interrupted clone never looks complete.
    tmp = cfg.repos_dir / f".{repo.name}.git.tmp"
    _remove_tree(tmp)
    log.info("cloning %s", url)
    clone = ["clone", "--bare", "--no-tags", "--filter=blob:none", "--quiet", "--", url, str(tmp)]
    try:
        run_git(cfg, clone, folder=tmp)
        _remove_tree(mirror)
        tmp.rename(mirror)
    finally:
        if tmp.exists():
            _remove_tree(tmp)
    return mirror


def reading_env(cfg: Config, mirror: Path) -> dict[str, str]:
    """Environment for git log, after getting the one file that it needs.

    The clone has no file contents, but git looks up author names in ``HEAD:.mailmap``.
    Download that, or tell git to do without it: git log fails otherwise.
    """
    cmd = [cfg.git, *network_options(cfg), "-C", str(mirror), "cat-file", "blob", "HEAD:.mailmap"]
    env = {k: v for k, v in os.environ.items() if k not in {ENV_TOKEN, ENV_USERNAME}}
    env["GIT_NO_LAZY_FETCH"] = "1"
    try:
        run_capped(
            cmd,
            env=git_env(cfg),
            timeout=MAILMAP_TIMEOUT,
            max_bytes=MAX_MAILMAP_BYTES,
            max_memory=MAX_GIT_MEMORY,
            check=lambda: check_size(mirror, MAX_CLONE_BYTES),
        )
    except GitError as err:
        log.debug("reading without a mailmap: %s", err)  # most repositories have none
        remove_partial_packs(mirror)
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="mailmap.blob", GIT_CONFIG_VALUE_0="")
    return env


# --- one cycle --------------------------------------------------------------


def read_history(cfg: Config, mirror: Path) -> Document:
    """Extract the history; of one that is too large, fewer of the most recent commits."""
    env = reading_env(cfg, mirror)
    limit = cfg.max_commits
    while True:
        try:
            return extract(
                mirror,
                cfg.branch,
                cfg.since,
                cfg.until,
                git=cfg.git,
                max_commits=limit,
                exact_renames=True,
                env=env,
                timeout=cfg.git_timeout,
                max_bytes=MAX_LOG_BYTES,
                max_changes=MAX_CHANGES,
                max_memory=MAX_GIT_MEMORY,
            )
        except HistoryTooLargeError as err:
            if limit < 100:
                raise
            limit //= 4
            log.warning("%s: %s; trying the last %d commits", mirror.name, err, limit)


def process_repo(cfg: Config, repo: Repo, state: State) -> bool:
    """Bring the JSON of ``repo`` up to date. False if there was nothing to do."""
    out = cfg.out_dir / f"{repo.name}.json"
    refs = remote_refs(cfg, repo)
    digest = hashlib.sha256(refs.encode()).hexdigest()
    # A date such as "1 year ago" selects other commits every day.
    fixed = cfg.since is None and cfg.until is None
    if fixed and state.refs.get(repo.name) == digest and out.is_file():
        log.debug("%s has not changed", repo.path)
        return False
    paused, times, until = state.paused.get(repo.name, ("", 0, 0.0))
    if paused != digest:
        times = 0
    elif time.monotonic() < until:
        log.info("%s is paused, because it took too long or was too large", repo.path)
        return False
    check_disk(cfg)
    try:
        doc = read_repo(cfg, repo, state, refs, digest)
        doc["repo"] = repo.title or repo.name
        write_json(doc, out)
    except (RunnerTimeoutError, RunnerTooLargeError, HistoryTooSlowError, HistoryTooLargeError):
        pause = min(cfg.interval * 2 ** min(times + 1, 20), max(MAX_PAUSE, cfg.interval))
        # A little less, so that it is the cycle at that time and not the one after it.
        state.paused[repo.name] = (digest, times + 1, time.monotonic() + pause - cfg.interval / 2)
        raise
    state.paused.pop(repo.name, None)
    remember(repo, doc, state)
    state.refs[repo.name] = digest
    log.info("wrote %s (%d commits)", out, len(doc["commits"]))
    tidy(cfg, repo, state)
    return True


def read_repo(cfg: Config, repo: Repo, state: State, refs: str, digest: str) -> Document:
    """The history of ``repo`` as it is on the server now."""
    had_clone = (cfg.repos_dir / f"{repo.name}.git").is_dir()
    try:
        return read_history(cfg, sync_mirror(cfg, repo, refs))
    except (RunnerError, ExtractError) as err:
        slow = isinstance(
            err,
            RunnerTimeoutError | DiskFullError | HistoryTooSlowError | HistoryTooLargeError,
        )
        if not had_clone or slow or state.replaced.get(repo.name) == digest:
            raise
        # The server just answered, so the clone may be damaged: a git that was killed leaves
        # lock files or half-written objects behind, and those never go away by themselves.
        # One that is too large may hold much that is no longer needed.
        log.warning("%s: %s; cloning it again", repo.path, err)
        check_disk(cfg)
        state.replaced[repo.name] = digest
        return read_history(cfg, sync_mirror(cfg, repo, refs, fresh=True))


def summarize(repo: Repo, doc: Mapping[str, Any]) -> dict[str, Any]:
    commits = doc["commits"]
    entry = {
        "name": repo.name,
        "commits": len(commits),
        "first": iso_time(int(commits[0]["t"])) if commits else None,
        "last": iso_time(int(commits[-1]["t"])) if commits else None,
        "generated": doc["generated"],
    }
    if repo.title is not None:
        entry["title"] = repo.title
    return entry


def remember(repo: Repo, doc: Mapping[str, Any], state: State) -> None:
    now = time.time()
    state.recent[repo.name] = recent_commits(doc, now)
    state.recent = keep_newest(state.recent, now)
    state.entries[repo.name] = summarize(repo, doc)


def write_index(cfg: Config, repos: Sequence[Repo], state: State) -> None:
    """List every one of ``repos`` that has a JSON file, in the given order.

    Also writes the recent commits of the same repositories to one file.
    """
    entries: list[dict[str, Any]] = []
    listed: list[Repo] = []
    for repo in repos:
        path = cfg.out_dir / f"{repo.name}.json"
        if not path.is_file():
            continue
        try:
            if repo.name not in state.entries:  # written before this process started
                doc = json.loads(path.read_text(encoding="utf-8"))
                remember(repo, doc, state)
            entries.append(state.entries[repo.name])
            listed.append(repo)
        except (OSError, ValueError, KeyError, TypeError, IndexError) as err:
            log.warning("leaving %s out of the index: %s", path, err)
    # Only now, because each one that was read can shorten what is kept of the others.
    recent = [(repo.path, repo.mirror, state.recent[repo.name]) for repo in listed]
    # The index last: the viewer looks for the other file only when there is an index.
    for value, name in ((build_server(recent, time.time()), SERVER_NAME), (entries, INDEX_NAME)):
        payload = (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        write_bytes_atomic(payload, cfg.out_dir / name)


def touch_heartbeat(data_dir: Path) -> None:
    try:
        (data_dir / HEARTBEAT_NAME).touch()
    except OSError as err:
        log.warning("could not update heartbeat: %s", err)


def run_cycle(cfg: Config, stop: threading.Event, state: State | None = None) -> list[str]:
    """Bring every repository up to date once. Returns the names that failed.

    Raises ListError, with all previous output left in place, if the server's list of
    repositories is needed and cannot be read.
    """
    state = state or State()
    touch_heartbeat(cfg.data_dir)
    if cfg.repos:
        repos = [Repo(name, f"{cfg.owner}/{name}") for name in cfg.repos]
    else:
        repos = list_repos(cfg)
        log.info("%s has %d repositories", cfg.base_url, len(repos))
        remove_others(cfg, repos)
        names = {repo.name for repo in repos}
        state.recent = {name: r for name, r in state.recent.items() if name in names}
        state.entries = {name: e for name, e in state.entries.items() if name in names}
        state.refs = {name: r for name, r in state.refs.items() if name in names}
        state.replaced = {name: r for name, r in state.replaced.items() if name in names}
        state.paused = {name: p for name, p in state.paused.items() if name in names}
        state.tidy_at = {name: n for name, n in state.tidy_at.items() if name in names}
    failed: list[str] = []
    for repo in repos:
        if stop.is_set():
            log.info("stop requested, skipping the remaining repositories")
            break
        touch_heartbeat(cfg.data_dir)
        try:
            cfg.repos_dir.mkdir(parents=True, exist_ok=True)
            cfg.out_dir.mkdir(parents=True, exist_ok=True)
            if process_repo(cfg, repo, state):
                # After each one, so that a long first cycle fills the page as it goes.
                write_index(cfg, repos, state)
        except (RunnerError, ExtractError, OSError) as err:
            log.error("%s failed, keeping its previous output: %s", repo.path, err)
            failed.append(repo.name)
        except Exception:
            # One strange repository must not keep all the others from being read.
            log.exception("%s failed unexpectedly, keeping its previous output", repo.path)
            failed.append(repo.name)
    try:
        write_index(cfg, repos, state)
    except (ExtractError, OSError) as err:
        log.error("could not write %s: %s", INDEX_NAME, err)
    touch_heartbeat(cfg.data_dir)
    return failed


def wait(cfg: Config, stop: threading.Event, seconds: float) -> None:
    """Sleep for ``seconds`` or until stop is set, refreshing the heartbeat."""
    deadline = time.monotonic() + seconds
    while not stop.is_set():
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        stop.wait(min(remaining, HEARTBEAT_EVERY))
        touch_heartbeat(cfg.data_dir)


def run(cfg: Config, stop: threading.Event) -> int:
    state = State()
    while not stop.is_set():
        pause = cfg.interval
        try:
            failed = run_cycle(cfg, stop, state)
        except ListError as err:
            log.error("could not list the repositories, keeping the previous output: %s", err)
            if cfg.run_once:
                return 1
            pause = min(pause, LIST_RETRY)
        else:
            if failed:
                log.warning("cycle finished, %d failed: %s", len(failed), ", ".join(failed))
            elif state.paused:
                log.info(
                    "cycle finished, %d paused: %s", len(state.paused), ", ".join(state.paused)
                )
            else:
                log.info("cycle finished, everything is up to date")
            if cfg.run_once:
                return 1 if failed else 0
        if not stop.is_set():
            log.info("next run in %d s", pause)
            wait(cfg, stop, pause)
    log.info("stopping")
    return 0


# --- health -----------------------------------------------------------------


def check_health(data_dir: Path, max_age: float) -> bool:
    """True if the heartbeat file was touched within ``max_age`` seconds."""
    try:
        mtime = (data_dir / HEARTBEAT_NAME).stat().st_mtime
    except OSError:
        return False
    return time.time() - mtime <= max_age


# --- CLI --------------------------------------------------------------------


def _setup_logging(env: Mapping[str, str]) -> tuple[logging.Logger, logging.Handler, Any]:
    level_name = (_get(env, ENV_LOG_LEVEL) or DEFAULT_LOG_LEVEL).upper()
    level = logging.getLevelNamesMapping().get(level_name, logging.INFO)
    pkg_logger = logging.getLogger("gitviz")
    saved = (pkg_logger.level, pkg_logger.propagate)
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(LogFormatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    pkg_logger.addHandler(handler)
    pkg_logger.setLevel(level)
    pkg_logger.propagate = False
    return pkg_logger, handler, saved


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m gitviz.runner",
        description="Mirror repositories and keep their gitviz JSON up to date.",
    )
    parser.add_argument(
        "--healthcheck",
        action="store_true",
        help=f"exit 0 if the heartbeat is recent (env {ENV_HEALTH_MAX_AGE})",
    )
    args = parser.parse_args(argv)
    if env is None:
        env = dict(os.environ)
        # Keep the token out of the environment of every child except git clone/fetch.
        os.environ.pop(ENV_TOKEN, None)

    if args.healthcheck:
        data_dir = Path(_get(env, ENV_DATA_DIR) or DEFAULT_DATA_DIR)
        try:
            max_age = _positive_int(env, ENV_HEALTH_MAX_AGE, DEFAULT_HEALTH_MAX_AGE)
        except ConfigError as err:
            print(f"gitviz.runner: {err}", file=sys.stderr)
            return 1
        return 0 if check_health(data_dir, max_age) else 1

    pkg_logger, handler, saved = _setup_logging(env)
    stop = threading.Event()

    def _on_signal(signum: int, frame: FrameType | None) -> None:
        stop.set()

    previous = {sig: signal.signal(sig, _on_signal) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        try:
            cfg = load_config(env)
            prepare_data_dir(cfg)
            remove_leftovers(cfg)
        except ConfigError as err:
            log.error("configuration error: %s", err)
            return 1
        if cfg.token and cfg.base_url.lower().startswith("http://"):
            log.warning("%s uses plain http: the token is sent unencrypted", ENV_BASE_URL)
        log.info(
            "starting gitviz %s: %s from %s%s every %d s",
            __version__,
            f"{len(cfg.repos)} repositories" if cfg.repos else "all repositories",
            cfg.base_url,
            f"/{cfg.owner}" if cfg.owner else "",
            cfg.interval,
        )
        return run(cfg, stop)
    finally:
        for sig, handler_before in previous.items():
            signal.signal(sig, handler_before)
        pkg_logger.removeHandler(handler)
        pkg_logger.setLevel(saved[0])
        pkg_logger.propagate = saved[1]


if __name__ == "__main__":
    sys.exit(main())
