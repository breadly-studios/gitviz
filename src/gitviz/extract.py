"""Turn a git repository's history into one JSON document for the gitviz viewer.

Usage::

    python -m gitviz.extract REPO_PATH -o OUT.json [--branch REF] [--since DATE] [--until DATE]

The output schema (version 1) is a fixed contract with the browser viewer; see README.md.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import NotRequired, TypedDict

from gitviz.gitcmd import (
    MAX_OUTPUT_BYTES,
    GitError,
    GitTimeoutError,
    GitTooLargeError,
    run_capped,
)
from gitviz.graph import (
    Graph,
    GraphCommit,
    Node,
    assign_branches,
    order_by_time,
    read_nodes,
    read_tips,
)

log = logging.getLogger("gitviz.extract")

SCHEMA_VERSION = 1
MAX_MSG_LEN = 120
ELLIPSIS = "…"
_FIRST_SECOND = int(datetime(1, 1, 1, tzinfo=UTC).timestamp())
_LAST_SECOND = int(datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC).timestamp())

ENV_BRANCH = "GITVIZ_BRANCH"
ENV_SINCE = "GITVIZ_SINCE"
ENV_UNTIL = "GITVIZ_UNTIL"
ENV_GIT = "GITVIZ_GIT"
ENV_LOG_LEVEL = "GITVIZ_LOG_LEVEL"
DEFAULT_BRANCH = "HEAD"
DEFAULT_GIT = "git"
DEFAULT_LOG_LEVEL = "INFO"

# Every commit header starts with RS and its fields are split by US. With -z, git
# ends the header and every name-status field with NUL, and paths are emitted raw
# (no quoting), so NUL is the only byte that can never appear inside a field.
RECORD_SEP = "\x1e"
FIELD_SEP = "\x1f"
# Hash, author time (epoch), author name and email (both after .mailmap), raw body.
LOG_FORMAT = "%x1e%H%x1f%at%x1f%aN%x1f%aE%x1f%B"
HEADER_FIELDS = 5

# Statuses git prints for --name-status with -M. R carries a similarity score. Copy
# detection (C) is never requested, so a C status is treated as unexpected output.
_SIMPLE_STATUS = re.compile(r"[AMDT]")
_RENAME_STATUS = re.compile(r"R\d*")

# Commits, branch tips by name, and the name of the main branch.
type GraphInput = tuple[Sequence[Node], Mapping[str, str], str]


class ExtractError(Exception):
    """Raised for any failure that should stop the extraction with a non-zero exit."""


class HistoryTooLargeError(ExtractError):
    """The history is over the limit on output size or file changes."""


class HistoryTooSlowError(ExtractError):
    """git needed more time than it was given."""


class AuthorEntry(TypedDict):
    id: int
    name: str


class CommitEntry(TypedDict):
    t: int
    a: int
    msg: str
    changes: list[list[str]]


class Document(TypedDict):
    version: int
    repo: str
    generated: str
    authors: list[AuthorEntry]
    commits: list[CommitEntry]
    graph: NotRequired[Graph]
    truncated: NotRequired[bool]


@dataclass(frozen=True)
class Change:
    kind: str  # "A", "M" or "D"
    path: str


@dataclass
class Commit:
    sha: str
    time: int
    author_name: str
    author_email: str
    message: str
    changes: list[Change] = field(default_factory=list)


# --- git ----------------------------------------------------------------------


def git_log_command(
    repo: Path,
    ref: str,
    since: str | None,
    until: str | None,
    git: str = DEFAULT_GIT,
    *,
    max_commits: int | None = None,
    exact_renames: bool = False,
) -> list[str]:
    """Build the git log argv. Config overrides keep user settings from changing the output."""
    cmd = [
        git,
        "-C",
        str(repo),
        "-c",
        "log.showSignature=false",
        "-c",
        "log.showRoot=true",
        "-c",
        "diff.relative=false",
        "log",
        "--reverse",
        "--name-status",
        # A clone without file contents can only tell exact renames apart.
        "-M100%" if exact_renames else "-M",
        "-z",
        # Merges are diffed against their first parent only: the merge shows what it
        # brought into the mainline. Commits on merged branches still appear on their own.
        "--diff-merges=first-parent",
        "--no-color",
        "--no-ext-diff",
        "--encoding=UTF-8",
        f"--format={LOG_FORMAT}",
    ]
    if since:
        cmd.append(f"--since={since}")
    if until:
        cmd.append(f"--until={until}")
    if max_commits is not None:
        cmd.append(f"--max-count={max_commits}")
    cmd += ["--end-of-options", ref, "--"]
    return cmd


# --- parsing ------------------------------------------------------------------


def _clamp(epoch: int) -> int:
    """Broken clocks can put a commit outside the years 1 to 9999, which no viewer can show."""
    return min(max(epoch, _FIRST_SECOND), _LAST_SECOND)


def _parse_header(token: str, previous: int) -> Commit:
    fields = token[len(RECORD_SEP) :].split(FIELD_SEP, HEADER_FIELDS - 1)
    if len(fields) != HEADER_FIELDS:
        raise ExtractError(f"malformed commit header in git output: {token[:80]!r}")
    sha, time_text, name, email, body = fields
    try:
        # Old tools wrote commits without a date. git prints nothing for it then, and the
        # commit is shown at the time of the one before it.
        time = int(time_text) if time_text else previous
    except ValueError as err:
        raise ExtractError(f"commit {sha}: bad author time {time_text!r}") from err
    return Commit(sha=sha, time=_clamp(time), author_name=name, author_email=email, message=body)


def parse_log(data: bytes) -> list[Commit]:
    """Parse ``git log -z --name-status`` output produced with LOG_FORMAT."""
    tokens = data.split(b"\0")
    if tokens and tokens[-1] == b"":
        tokens.pop()

    commits: list[Commit] = []
    current: Commit | None = None
    i = 0
    invalid = 0

    def decode(raw: bytes) -> str:
        nonlocal invalid
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            invalid += 1
            return raw.decode("utf-8", errors="replace")

    def take_path(status: str) -> str:
        nonlocal i
        if i >= len(tokens):
            sha = current.sha if current else "?"
            raise ExtractError(f"commit {sha}: missing path after status {status!r}")
        path = decode(tokens[i])
        i += 1
        return path

    while i < len(tokens):
        token = decode(tokens[i])
        i += 1
        if token.startswith(RECORD_SEP):
            current = _parse_header(token, current.time if current else 0)
            commits.append(current)
            continue
        if current is None:
            raise ExtractError(f"unexpected git output before first commit: {token[:80]!r}")
        # git puts a newline between the header and the first name-status entry.
        status = token.lstrip("\n")
        if _SIMPLE_STATUS.fullmatch(status):
            kind = "M" if status == "T" else status
            current.changes.append(Change(kind, take_path(status)))
        elif _RENAME_STATUS.fullmatch(status):
            old = take_path(status)
            new = take_path(status)
            current.changes.append(Change("D", old))
            current.changes.append(Change("A", new))
        else:
            raise ExtractError(f"commit {current.sha}: unknown change status {status!r}")
    if invalid:
        # Once, and without the text: a history can have a million of these, with addresses.
        log.warning("replaced invalid UTF-8 in %d paths and messages", invalid)
    return commits


def iso_time(epoch: int) -> str:
    """UTC time as text."""
    return datetime.fromtimestamp(_clamp(epoch), UTC).isoformat().replace("+00:00", "Z")


# --- document -----------------------------------------------------------------


def first_line(message: str, limit: int = MAX_MSG_LEN) -> str:
    # Split on "\n" only: str.splitlines() also breaks on \x1c-\x1e, \x85 and U+2028.
    line = message.strip().split("\n", 1)[0].strip()
    if len(line) > limit:
        line = line[: limit - 1] + ELLIPSIS
    return line


def build_document(repo_name: str, commits: Sequence[Commit], now: datetime) -> Document:
    """Build the viewer document. Emails are used only to know identities and never emitted."""
    ordered = sorted(commits, key=lambda c: c.time)  # sorted() is stable
    # Authors are identified by name only in the output. Identities with the same name
    # but different emails therefore share one id; emails never leave this function.
    ids: dict[str, int] = {}
    authors: list[AuthorEntry] = []
    entries: list[CommitEntry] = []
    for commit in ordered:
        author_id = ids.get(commit.author_name)
        if author_id is None:
            author_id = len(authors)
            ids[commit.author_name] = author_id
            authors.append({"id": author_id, "name": commit.author_name})
        entries.append(
            {
                "t": commit.time,
                "a": author_id,
                "msg": first_line(commit.message),
                "changes": [[c.kind, c.path] for c in commit.changes],
            }
        )
    generated = now.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return {
        "version": SCHEMA_VERSION,
        "repo": repo_name,
        "generated": generated,
        "authors": authors,
        "commits": entries,
    }


def build_graph(
    doc: Document, commits: Sequence[Commit], branch_input: GraphInput
) -> tuple[Graph, list[AuthorEntry]]:
    """Build the commit graph. Returns it with ``doc``'s authors plus any new ones."""
    nodes, tips, head = branch_input
    branches, owner = assign_branches(nodes, tips, head)
    authors = list(doc["authors"])
    ids = {a["name"]: a["id"] for a in authors}
    changes = {c.sha: len(c.changes) for c in commits}
    index: dict[str, int] = {}
    entries: list[GraphCommit] = []
    for time, node in order_by_time(nodes):
        author_id = ids.get(node.author)
        if author_id is None:
            author_id = ids[node.author] = len(authors)
            authors.append({"id": author_id, "name": node.author})
        entry: GraphCommit = {
            "t": _clamp(time),
            "a": author_id,
            "b": owner[node.sha],
            "p": [index[p] for p in node.parents],
            "msg": first_line(node.message),
        }
        if node.sha in changes:
            entry["n"] = changes[node.sha]
        index[node.sha] = len(entries)
        entries.append(entry)
    graph: Graph = {
        "branches": [{"name": b.name, "live": b.live} for b in branches],
        "commits": entries,
    }
    return graph, authors


def extract(
    repo: Path,
    ref: str = DEFAULT_BRANCH,
    since: str | None = None,
    until: str | None = None,
    now: datetime | None = None,
    git: str = DEFAULT_GIT,
    *,
    max_commits: int | None = None,
    exact_renames: bool = False,
    env: Mapping[str, str] | None = None,
    timeout: float | None = None,
    max_bytes: int = MAX_OUTPUT_BYTES,
    max_changes: int | None = None,
) -> Document:
    """Read the history of ``ref`` and the graph of all branches in ``repo``.

    ``max_commits`` keeps only the most recent commits; the document then says so with
    ``truncated``. ``timeout`` (seconds) and ``max_bytes`` (of output) apply to each git
    command. ``max_changes`` limits the file changes of all commits together, because each
    takes far more memory here than in git's output.
    """
    if not ref or ref.startswith("-"):
        raise ExtractError(f"invalid ref {ref!r}: must be non-empty and not start with '-'")
    if not repo.is_dir():
        raise ExtractError(f"repository path is not a directory: {repo}")
    repo_name = repo.resolve().name
    cmd = git_log_command(
        repo, ref, since, until, git, max_commits=max_commits, exact_renames=exact_renames
    )
    log.debug("running %s", cmd)
    try:
        raw = run_capped(cmd, env=env, timeout=timeout, max_bytes=max_bytes)
        # Every change ends in at least two NULs, one after its status and one after its path.
        if max_changes is not None and raw.count(b"\0") > 2 * max_changes:
            raise HistoryTooLargeError(f"more than {max_changes} file changes")
        commits = parse_log(raw)
        del raw
        tips, head = read_tips(repo, ref, git, env, timeout, max_bytes)
        nodes = read_nodes(
            repo,
            tips,
            head,
            git=git,
            since=since,
            until=until,
            max_commits=max_commits,
            env=env,
            timeout=timeout,
            max_bytes=max_bytes,
        )
    except GitTooLargeError as err:
        raise HistoryTooLargeError(f"git: {err}") from err
    except GitTimeoutError as err:
        raise HistoryTooSlowError(f"git: {err}") from err
    except GitError as err:
        raise ExtractError(f"git: {err}") from err
    if not commits:
        log.warning("no commits matched in %s (ref %s)", repo_name, ref)
    doc = build_document(repo_name, commits, now or datetime.now(UTC))
    doc["graph"], doc["authors"] = build_graph(doc, commits, (nodes, tips, head))
    if max_commits is not None and max(len(nodes), len(commits)) >= max_commits:
        doc["truncated"] = True
    return doc


def write_json(doc: Document, out: Path) -> None:
    """Write atomically so a failed run never leaves a half-written file behind."""
    text = json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n"
    # Encode once, explicitly: the file format is UTF-8 whatever the locale says.
    payload = text.encode("utf-8")
    if str(out) == "-":
        sys.stdout.flush()
        sys.stdout.buffer.write(payload)
        sys.stdout.buffer.flush()
        return
    write_bytes_atomic(payload, out)


def write_bytes_atomic(payload: bytes, out: Path) -> None:
    """Replace ``out`` with ``payload`` in one rename; on error the old file stays."""
    directory = out.parent if str(out.parent) else Path()
    tmp_name: str | None = None
    replaced = False
    try:
        with tempfile.NamedTemporaryFile(
            "wb", dir=directory, prefix=f".{out.name}.", delete=False
        ) as tmp:
            tmp_name = tmp.name
            tmp.write(payload)
            # NamedTemporaryFile creates 0600; give the final file normal umask permissions
            # so other users (for example a web server) can read it.
            os.fchmod(tmp.fileno(), 0o666 & ~_current_umask())
        Path(tmp_name).replace(out)
        replaced = True
    except OSError as err:
        raise ExtractError(f"could not write {out}: {err}") from err
    finally:
        if not replaced and tmp_name is not None:
            Path(tmp_name).unlink(missing_ok=True)


def _current_umask() -> int:
    """Return the process umask. os.umask can only be read by setting it, so restore it."""
    mask = os.umask(0)
    os.umask(mask)
    return mask


# --- CLI ----------------------------------------------------------------------


def _env(name: str, default: str | None = None) -> str | None:
    value = os.environ.get(name, "").strip()
    return value or default


def parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="python -m gitviz.extract",
        description="Extract git history into a JSON file for the gitviz viewer.",
    )
    parser.add_argument("repo", type=Path, help="path to the git repository")
    parser.add_argument(
        "-o", "--output", type=Path, required=True, help="output JSON file ('-' for stdout)"
    )
    parser.add_argument(
        "--branch",
        default=_env(ENV_BRANCH, DEFAULT_BRANCH),
        help=f"ref to read history from (env {ENV_BRANCH}, default {DEFAULT_BRANCH})",
    )
    parser.add_argument(
        "--since",
        default=_env(ENV_SINCE),
        help=f"only commits after DATE, passed to git log --since (env {ENV_SINCE})",
    )
    parser.add_argument(
        "--until",
        default=_env(ENV_UNTIL),
        help=f"only commits before DATE, passed to git log --until (env {ENV_UNTIL})",
    )
    return parser.parse_args(argv)


def _stderr_handler() -> logging.Handler:
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    return handler


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    level_name = (_env(ENV_LOG_LEVEL, DEFAULT_LOG_LEVEL) or DEFAULT_LOG_LEVEL).upper()
    level = logging.getLevelNamesMapping().get(level_name, logging.INFO)
    pkg_logger = logging.getLogger("gitviz")
    saved = (pkg_logger.level, pkg_logger.propagate)
    handler = _stderr_handler()
    pkg_logger.addHandler(handler)
    pkg_logger.setLevel(level)
    pkg_logger.propagate = False
    try:
        git = _env(ENV_GIT, DEFAULT_GIT) or DEFAULT_GIT
        try:
            doc = extract(args.repo, args.branch, args.since, args.until, git=git)
            write_json(doc, args.output)
        except ExtractError as err:
            log.error("%s", err)
            return 1
        log.info(
            "wrote %d commits by %d authors to %s",
            len(doc["commits"]),
            len(doc["authors"]),
            args.output,
        )
        return 0
    finally:
        pkg_logger.removeHandler(handler)
        pkg_logger.setLevel(saved[0])
        pkg_logger.propagate = saved[1]


if __name__ == "__main__":
    sys.exit(main())
