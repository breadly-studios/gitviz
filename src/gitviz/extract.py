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
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import IO, Any, NotRequired, TypedDict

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
    commit_time,
    order_by_time,
    read_nodes,
    read_tips,
)
from gitviz.logs import LogFormatter
from gitviz.values import (
    ELLIPSIS,
    MAX_PATH_LEN,
    clamp,
    clean_label,
    clean_name,
    cut_message,
    shown,
)

log = logging.getLogger("gitviz.extract")

SCHEMA_VERSION = 1
MAX_MSG_LEN = 120
# Far above what the limits on git's output leave possible for ordinary histories.
MAX_JSON_BYTES = 256 * 1024 * 1024
_JSON_BATCH = 1000

ENV_BRANCH = "GITVIZ_BRANCH"
ENV_SINCE = "GITVIZ_SINCE"
ENV_UNTIL = "GITVIZ_UNTIL"
ENV_GIT = "GITVIZ_GIT"
ENV_LOG_LEVEL = "GITVIZ_LOG_LEVEL"
DEFAULT_BRANCH = "HEAD"
DEFAULT_GIT = "git"
DEFAULT_LOG_LEVEL = "INFO"

# Every commit header starts with RS, and US splits the fields before the name. A name can
# hold any character except a newline, which ends it; the message follows. With -z, git ends
# the header and every name-status field with NUL, and paths are emitted raw (no quoting).
RECORD_SEP = b"\x1e"
FIELD_SEP = b"\x1f"
# Hash, parents, author and committer time (epoch), author name (after .mailmap), raw body.
# Without the email address: nothing needs it, so it is never read.
LOG_FORMAT = "%x1e%H%x1f%P%x1f%at%x1f%ct%x1f%aN%n%B"
LOG_FIELDS = 5

# Statuses git prints for --name-status with -M. R carries a similarity score. Copy
# detection (C) is never requested, so a C status is treated as unexpected output.
_SIMPLE_STATUS = re.compile(r"[AMDT]")
_RENAME_STATUS = re.compile(r"R\d*")
MAX_STATUS_BYTES = 16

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
    n: NotRequired[int]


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
    message: str
    changes: list[Change] = field(default_factory=list)
    parents: list[str] = field(default_factory=list)  # also those that were not read
    changed: int = 0  # files; a renamed one is one file and two changes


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
        # Parents before children, and the same commits at a limit as in the graph.
        "--date-order",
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

    def parse_header(token: bytes) -> Commit:
        head, newline, body = token[len(RECORD_SEP) :].partition(b"\n")
        fields = head.split(FIELD_SEP, LOG_FIELDS - 1)
        if len(fields) != LOG_FIELDS or not newline:
            raise ExtractError(f"malformed commit header in git output: {shown(token)}")
        sha, parents, *dates = (f.decode("ascii", errors="replace") for f in fields[:-1])
        return Commit(
            sha=sha,
            time=commit_time(dates),
            author_name=clean_name(decode(fields[-1])),
            message=decode(cut_message(body)),
            parents=parents.split(),
        )

    def take_path(status: str) -> str:
        nonlocal i
        if i >= len(tokens):
            sha = current.sha if current else "?"
            raise ExtractError(f"commit {sha[:64]}: missing path after status {shown(status)}")
        path = clean_label(decode(tokens[i]), MAX_PATH_LEN, tokens[i])
        i += 1
        return path

    while i < len(tokens):
        token = tokens[i]
        i += 1
        if token.startswith(RECORD_SEP):
            current = parse_header(token)
            commits.append(current)
            continue
        if current is None:
            raise ExtractError(f"unexpected git output before first commit: {shown(token)}")
        # git puts a newline between the header and the first name-status entry.
        status = token[:MAX_STATUS_BYTES].decode("ascii", errors="replace").lstrip("\n")
        current.changed += 1
        if _SIMPLE_STATUS.fullmatch(status):
            kind = "M" if status == "T" else status
            current.changes.append(Change(kind, take_path(status)))
        elif _RENAME_STATUS.fullmatch(status):
            old = take_path(status)
            new = take_path(status)
            current.changes.append(Change("D", old))
            current.changes.append(Change("A", new))
        else:
            raise ExtractError(f"commit {current.sha[:64]}: unknown change status {shown(status)}")
    if invalid:
        # Once, and without the text: a history can have a million of these, with addresses.
        log.warning("replaced invalid UTF-8 in %d paths and messages", invalid)
    return commits


def iso_time(epoch: int) -> str:
    """UTC time as text."""
    return datetime.fromtimestamp(clamp(epoch), UTC).isoformat().replace("+00:00", "Z")


# --- document -----------------------------------------------------------------


def first_line(message: str, limit: int = MAX_MSG_LEN) -> str:
    # Split on "\n" only: str.splitlines() also breaks on \x1c-\x1e, \x85 and U+2028.
    line = message.strip().split("\n", 1)[0].strip()
    if len(line) > limit:
        line = line[: limit - 1] + ELLIPSIS
    return line


def fit_to_tree(
    commits: Sequence[Commit], main_line: Sequence[str], older: Sequence[str] | None
) -> None:
    """Make the files that the viewer shows end up as those in git.

    The viewer applies the changes of all branches one after the other, but only the main line
    says which files there are: a branch may still edit a file that was renamed there, or
    delete one that its merge keeps. What the commits of a branch left different is put right
    in its merge. ``older`` are the files from before the first commit of ``main_line``, or None
    when they are unknown. Then only the files that the main line changed itself are put right.
    """
    on_main = set(main_line)
    known = {c.sha: c for c in commits}
    tree = set(older or ())
    seen = set(older or ())  # what the viewer shows
    certain: set[str] = set()  # paths of the main line itself
    merged: set[str] = set()

    def branch_of(merge: Commit) -> Iterator[Commit]:
        """The commits that this merge brings in, each only once."""
        waiting = merge.parents[1:]
        while waiting:
            commit = known.get(waiting.pop())
            if commit is None or commit.sha in merged or commit.sha in on_main:
                continue
            merged.add(commit.sha)
            yield commit
            waiting += commit.parents

    def replay(files: set[str], changes: Iterable[Change]) -> None:
        for change in changes:
            if change.kind == "D":
                files.discard(change.path)
            else:
                files.add(change.path)

    ordered = [commit for _, commit in order_by_time(commits)]
    for commit in ordered:
        replay(seen, commit.changes)
        if commit.sha not in on_main:
            continue
        replay(tree, commit.changes)
        certain.update(change.path for change in commit.changes)
        touched = {change.path for other in branch_of(commit) for change in other.changes}
        if older is None:
            touched &= certain
        for path in sorted(touched):
            if (path in tree) != (path in seen):
                fix = Change("A" if path in tree else "D", path)
                commit.changes.append(fix)
                replay(seen, [fix])
    if older and ordered:
        ordered[0].changes[:0] = [Change("A", path) for path in older]


def build_document(repo_name: str, commits: Sequence[Commit], now: datetime) -> Document:
    """Build the viewer document."""
    # Authors are identified by name only. Identities with the same name but different
    # emails therefore share one id.
    ids: dict[str, int] = {}
    authors: list[AuthorEntry] = []
    entries: list[CommitEntry] = []
    for time, commit in order_by_time(commits):
        author_id = ids.get(commit.author_name)
        if author_id is None:
            author_id = len(authors)
            ids[commit.author_name] = author_id
            authors.append({"id": author_id, "name": commit.author_name})
        entry: CommitEntry = {
            "t": clamp(time),
            "a": author_id,
            "msg": first_line(commit.message),
            "changes": [[c.kind, c.path] for c in commit.changes],
        }
        if commit.changed != len(commit.changes):
            entry["n"] = commit.changed
        entries.append(entry)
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
    changes = {c.sha: c.changed for c in commits}
    index: dict[str, int] = {}
    entries: list[GraphCommit] = []
    for time, node in order_by_time(nodes):
        author_id = ids.get(node.author)
        if author_id is None:
            author_id = ids[node.author] = len(authors)
            authors.append({"id": author_id, "name": node.author})
        entry: GraphCommit = {
            "t": clamp(time),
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


def _main_line(
    repo: Path,
    ref: str,
    git: str,
    commits: Sequence[Commit],
    room: int | None,
    run: Callable[[list[str]], bytes],
) -> tuple[list[str], list[str] | None]:
    """The commits of the main line, newest first, and the files from before the oldest of them.

    Those files are needed when a limit or a date leaves older commits out. When they are more
    than ``room``, the answer is None, and the document does without them, as if they came later.
    """
    known = {c.sha: c for c in commits}
    # Not from the parents alone: with an end date the newest commits are not among them.
    out = run([git, "-C", str(repo), "rev-list", "--first-parent", "--end-of-options", ref, "--"])
    line = [sha for sha in out.decode("ascii", errors="replace").split() if sha in known]
    before = known[line[-1]].parents[:1] if line else []
    if not before:
        return line, []
    names = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", "--end-of-options", *before]
    try:
        out = run([git, "-C", str(repo), *names])
    except GitTooLargeError:
        log.warning("%s has too many older files to show them", repo.name)
        return line, None
    raw = out.split(b"\0")[:-1]
    if room is not None and len(raw) > room:
        log.warning("%s has too many older files to show them", repo.name)
        return line, None
    paths = (clean_label(r.decode("utf-8", errors="replace"), MAX_PATH_LEN, r) for r in raw)
    return line, list(paths)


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
    max_memory: int | None = None,
) -> Document:
    """Read the history of ``ref`` and the graph of all branches in ``repo``.

    ``max_commits`` keeps only the most recent commits; the document then says so with
    ``truncated``. ``timeout`` (seconds) and ``max_bytes`` (of output) apply to each git
    command. ``max_changes`` limits the file changes of all commits together, because each
    takes far more memory here than in git's output. ``max_memory`` applies to each git.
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

    def run(cmd: list[str]) -> bytes:
        return run_capped(cmd, env=env, timeout=timeout, max_bytes=max_bytes, max_memory=max_memory)

    try:
        raw = run(cmd)
        # Every change ends in at least two NULs, one after its status and one after its path.
        if max_changes is not None and raw.count(b"\0") > 2 * max_changes:
            raise HistoryTooLargeError(f"more than {max_changes} file changes")
        commits = parse_log(raw)
        del raw
        room = None if max_changes is None else max_changes - sum(len(c.changes) for c in commits)
        fit_to_tree(commits, *_main_line(repo, ref, git, commits, room, run))
        tips, head = read_tips(repo, ref, git, env, timeout, max_bytes, max_memory)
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
            max_memory=max_memory,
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


def _json_pieces(value: Any) -> Iterator[str]:
    """The same text as from json.dumps, in pieces, so that it is never in memory as a whole."""
    if isinstance(value, dict):
        opening = "{"
        for key, item in value.items():
            yield f"{opening}{json.dumps(key, ensure_ascii=False)}:"
            yield from _json_pieces(item)
            opening = ","
        yield "{}" if opening == "{" else "}"
    elif isinstance(value, list) and value:
        opening = "["
        if isinstance(value[0], dict):
            for item in value:
                yield opening
                yield from _json_pieces(item)
                opening = ","
        else:
            for start in range(0, len(value), _JSON_BATCH):
                batch = value[start : start + _JSON_BATCH]
                text = json.dumps(batch, ensure_ascii=False, separators=(",", ":"))
                yield f"{opening}{text[1:-1]}"
                opening = ","
        yield "]"
    else:
        yield json.dumps(value, ensure_ascii=False)


def _json_bytes(doc: Document, max_bytes: int | None) -> Iterator[bytes]:
    size = 0
    # Encode explicitly: the file format is UTF-8 whatever the locale says.
    for piece in _json_pieces(doc):
        payload = piece.encode("utf-8")
        size += len(payload)
        if max_bytes is not None and size > max_bytes:
            raise HistoryTooLargeError(f"more than {max_bytes >> 20} MB of JSON")
        yield payload
    yield b"\n"


def write_json(doc: Document, out: Path, max_bytes: int | None = MAX_JSON_BYTES) -> None:
    """Write atomically so a failed run never leaves a half-written file behind."""
    pieces = _json_bytes(doc, max_bytes)
    if str(out) == "-":
        sys.stdout.flush()
        sys.stdout.buffer.writelines(pieces)
        sys.stdout.buffer.flush()
        return
    _write_atomic(pieces, out)


def write_bytes_atomic(payload: bytes, out: Path) -> None:
    """Replace ``out`` with ``payload`` in one rename; on error the old file stays."""
    _write_atomic([payload], out)


def _write_atomic(pieces: Iterable[bytes], out: Path) -> None:
    directory = out.parent if str(out.parent) else Path()
    tmp_name: str | None = None
    replaced = False
    try:
        tmp: IO[bytes]
        with tempfile.NamedTemporaryFile(
            "wb", dir=directory, prefix=f".{out.name}.", delete=False
        ) as tmp:
            tmp_name = tmp.name
            tmp.writelines(pieces)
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


def offline(repo: Path, git: str) -> tuple[dict[str, str], bool]:
    """Environment in which git never contacts a server, and whether file contents are missing.

    A repository can say from where, and with which program, git gets what it lacks. Reading
    one that somebody else made must not start that.
    """
    env = {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""}

    def works(*args: str) -> bool:
        try:
            run_capped([git, "-C", str(repo), *args], env=env)
        except GitError:
            return False
        return True

    partial = works("config", "--get-regexp", r"^(extensions\.partialclone|remote\..*\.promisor)$")
    if partial and not works("cat-file", "-e", "HEAD:.mailmap"):
        # git log would fail on a list of names that it knows of but doesn't have.
        env |= {
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "mailmap.blob",
            "GIT_CONFIG_VALUE_0": "",
        }
    return env, partial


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
    handler.setFormatter(LogFormatter("%(levelname)s %(name)s: %(message)s"))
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
            env, partial = offline(args.repo, git)
            doc = extract(
                args.repo,
                args.branch,
                args.since,
                args.until,
                git=git,
                exact_renames=partial,  # comparing contents needs all of them
                env=env,
            )
            write_json(doc, args.output, max_bytes=None)  # the caller's own repository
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
