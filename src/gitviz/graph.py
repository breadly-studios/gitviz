"""Read the commit graph of a repository: every branch, its commits and its merges.

git does not record which branch a commit was made on. This module works it out from the
shape of the history, the way people read ``git log --graph``:

1. The default branch owns its first-parent chain.
2. Every other existing branch owns the commits on its first-parent chain that are left.
3. What remains was reached only through merges, so it belonged to a branch that has been
   deleted. Its name is taken from the merge message when the message says it.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import NotRequired, Protocol, TypedDict

from gitviz.gitcmd import MAX_OUTPUT_BYTES, GitError, run_capped
from gitviz.values import MAX_NAME_LEN, clean_label, clean_name, cut_message, read_time

log = logging.getLogger("gitviz.graph")

FIELD_SEP = b"\x1f"
# A newline ends the author's name, the only field here that can hold any other character.
GRAPH_FORMAT = "%H%x1f%P%x1f%at%x1f%ct%x1f%aN%n%B"
GRAPH_FIELDS = 5
MAX_BRANCH_NAME = 80  # of a branch that is gone
MAX_SUBJECT = 4096
MAX_BRANCHES = 10_000  # of one repository; the newest are kept
UNNAMED_BRANCH = "merged branch"

# When two branches share commits, the one that usually lives longest gets them.
_LONG_LIVED = ("main", "master", "trunk", "develop", "development", "dev")

_QUOTED = r"['\"]([^'\"]+)['\"]"
_MERGE_NAMES = (
    # Forgejo and Gitea: Merge pull request 'Title' (#4) from feature/x into main
    re.compile(r"^Merge pull request .*\(#\d+\) from (\S+) into \S+"),
    # GitHub: Merge pull request #12 from user/branch
    re.compile(r"^Merge pull request #\d+ from (\S+)"),
    re.compile(rf"^Merge remote-tracking branch {_QUOTED}"),
    re.compile(rf"^Merge (?:branch|tag) {_QUOTED}"),
    re.compile(r"^Merge branch (\S+)"),
    # Bitbucket: Merged in feature/x (pull request #3)
    re.compile(r"^Merged in (\S+)"),
)
# GitHub's "use the PR title" setting: Fix the parser (#12)
_PR_SUFFIX = re.compile(r"\(#(\d+)\)$")


class BranchEntry(TypedDict):
    name: str
    live: bool


class GraphCommit(TypedDict):
    t: int
    a: int
    b: int
    p: list[int]
    msg: str
    n: NotRequired[int]


class Graph(TypedDict):
    branches: list[BranchEntry]
    commits: list[GraphCommit]


class Dated(Protocol):
    """A commit that order_by_time() can sort."""

    sha: str
    parents: list[str]  # those that are not among the commits make no difference
    time: int


@dataclass
class Node:
    """One commit of the graph. ``parents`` holds only commits that are in the graph."""

    sha: str
    parents: list[str]
    time: int
    author: str
    message: str


@dataclass
class Branch:
    name: str
    live: bool
    commits: list[str] = field(default_factory=list)


def merged_branch_name(message: str) -> str:
    """The merged branch named in a merge commit's subject, or a generic name."""
    subject = message.strip().split("\n", 1)[0][:MAX_SUBJECT]
    for pattern in _MERGE_NAMES:
        match = pattern.match(subject)
        if match:
            name = match.group(1).removeprefix("origin/")
            return clean_name(name[:MAX_BRANCH_NAME])
    pull = _PR_SUFFIX.search(subject.rstrip())
    if pull:
        return f"PR #{pull.group(1)}"[:MAX_BRANCH_NAME]
    return UNNAMED_BRANCH


def parse_graph_log(data: bytes) -> list[Node]:
    """Parse ``git log -z`` output in GRAPH_FORMAT, parents before children."""
    nodes: list[Node] = []
    known: set[str] = set()
    for raw in data.split(b"\0"):
        if not raw:
            continue
        head, newline, body = raw.partition(b"\n")
        fields = head.split(FIELD_SEP, GRAPH_FIELDS - 1)
        if len(fields) != GRAPH_FIELDS or not newline:
            raise GitError("malformed commit in git output")
        sha, parents, *dates = (f.decode("ascii", errors="replace") for f in fields[:4])
        author = clean_name(fields[4].decode("utf-8", errors="replace"))
        message = cut_message(body).decode("utf-8", errors="replace")
        # Parents can be missing when the history was limited.
        kept = [p for p in parents.split() if p in known]
        known.add(sha)
        nodes.append(Node(sha, kept, commit_time(dates), author, message))
    return nodes


def assign_branches(
    nodes: Sequence[Node], tips: Mapping[str, str], head: str
) -> tuple[list[Branch], dict[str, int]]:
    """Give every commit one branch. Returns the branches and the branch index per commit."""
    by_sha = {n.sha: n for n in nodes}
    owner: dict[str, int] = {}
    branches: list[Branch] = []

    def claim(tip: str, name: str, live: bool) -> None:
        name = clean_label(name, MAX_NAME_LEN)
        chain: list[str] = []
        sha: str | None = tip
        while sha is not None and sha in by_sha and sha not in owner:
            owner[sha] = len(branches)
            chain.append(sha)
            parents = by_sha[sha].parents
            sha = parents[0] if parents else None
        if chain:
            branches.append(Branch(name, live, chain[::-1]))

    def order(name: str) -> tuple[int, int, str]:
        rank = _LONG_LIVED.index(name) if name in _LONG_LIVED else len(_LONG_LIVED)
        tip = by_sha.get(tips[name])
        return (rank, -(tip.time if tip else 0), name)

    if head in tips:
        claim(tips[head], head, True)
        if nodes and not branches:
            # Viewers draw the first branch as the main one, so it is listed even when a
            # date or commit limit left none of its commits.
            branches.append(Branch(clean_label(head, MAX_NAME_LEN), True))
    for name in sorted((n for n in tips if n != head), key=order):
        claim(tips[name], name, True)
    # Children come before parents here, so a merge is always owned before it is visited.
    for node in reversed(nodes):
        merged = [p for p in node.parents[1:] if p not in owner]
        if merged:
            name = merged_branch_name(node.message)
            for parent in merged:
                if parent not in owner:  # one of the others may have claimed it
                    claim(parent, name, False)
    # Reached by none of the tips we know: possible only if refs changed while reading.
    for node in reversed(nodes):
        if node.sha not in owner:
            claim(node.sha, UNNAMED_BRANCH, False)
    return branches, owner


def commit_time(dates: Iterable[str]) -> int:
    """The time that a commit is shown at, from the dates of its author and its committer.

    A commit cannot have been written after it was committed. Taking the earlier time keeps
    a wrong clock from moving the commit into the future. A commit without dates gets 0
    here, and its parent's time in order_by_time().
    """
    return min((t for t in map(read_time, dates) if t is not None), default=0)


def order_by_time[C: Dated](nodes: Sequence[C]) -> list[tuple[int, C]]:
    """Sort by time while keeping every commit after its parents.

    A commit whose clock was behind its parent's is shown at the parent's time.
    """
    times: dict[str, int] = {}
    for node in nodes:
        times[node.sha] = max([node.time, *(times[p] for p in node.parents if p in times)])
    return [(times[n.sha], n) for n in sorted(nodes, key=lambda n: times[n.sha])]


def _git(repo: Path, git: str) -> list[str]:
    return [git, "-C", str(repo), "-c", "log.showSignature=false"]


def read_tips(
    repo: Path,
    ref: str,
    git: str,
    env: Mapping[str, str] | None,
    timeout: float | None,
    max_bytes: int = MAX_OUTPUT_BYTES,
    max_memory: int | None = None,
) -> tuple[dict[str, str], str]:
    """Branch name to tip commit, plus the name of the branch that ``ref`` stands for."""

    def run(*args: str) -> bytes:
        cmd = [*_git(repo, git), *args]
        return run_capped(cmd, env=env, timeout=timeout, max_bytes=max_bytes, max_memory=max_memory)

    refs = ["for-each-ref", "--format=%(objectname) %(symref) %(refname)"]
    where = ["refs/heads", "refs/remotes/origin"]
    out = run(*refs, *where)
    if out.count(b"\n") > MAX_BRANCHES:
        log.warning("%s has too many branches, using the %d newest", repo.name, MAX_BRANCHES)
        out = run(*refs, "--sort=-committerdate", f"--count={MAX_BRANCHES}", *where)
    local: dict[str, str] = {}
    remote: dict[str, str] = {}
    # Not splitlines(): a branch name may contain U+0085 or U+2028, which it splits at.
    for line in out.decode("utf-8", errors="replace").split("\n"):
        if not line:
            continue
        sha, symref, refname = line.split(" ", 2)
        if symref:
            continue  # origin/HEAD
        if refname.startswith("refs/heads/"):
            local[refname.removeprefix("refs/heads/")] = sha
        else:
            remote[refname.removeprefix("refs/remotes/origin/")] = sha
    tips = {**remote, **local}
    ref_sha = run("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    name = ref
    if ref == "HEAD":
        try:
            out = run("symbolic-ref", "--short", "-q", "HEAD")
            name = out.decode("utf-8", errors="replace").strip() or ref
        except GitError:
            log.debug("HEAD of %s is detached", repo)
    tips[name] = ref_sha.decode().strip()
    return tips, name


def read_nodes(
    repo: Path,
    tips: Mapping[str, str],
    head: str,
    *,
    git: str,
    since: str | None,
    until: str | None,
    max_commits: int | None,
    env: Mapping[str, str] | None,
    timeout: float | None,
    max_bytes: int = MAX_OUTPUT_BYTES,
    max_memory: int | None = None,
) -> list[Node]:
    """Read the commits of all branches, parents first.

    With ``max_commits``, those are the most recent ones. If the main branch is so quiet
    that none of its commits is among them, a quarter of the limit is set aside for it.
    """
    # Unlike --topo-order, --date-order does not finish one branch before the next, so a
    # limit cuts all branches at about the same date.
    cmd = [*_git(repo, git), "log", "--date-order", "--reverse", "-z", "--no-color"]
    cmd += ["--encoding=UTF-8", f"--format={GRAPH_FORMAT}", "--stdin"]
    if since:
        cmd.append(f"--since={since}")
    if until:
        cmd.append(f"--until={until}")

    def read(shas: Iterable[str], limit: int | None) -> list[bytes]:
        # Object names only, through stdin: thousands of branches would not fit in an argv.
        stdin = "".join(f"{sha}\n" for sha in dict.fromkeys(shas)).encode()
        full = cmd if limit is None else [*cmd, f"--max-count={limit}"]
        out = run_capped(
            full,
            env=env,
            timeout=timeout,
            stdin=stdin,
            max_bytes=max_bytes,
            max_memory=max_memory,
        )
        return [record for record in out.split(b"\0") if record]

    records = read(tips.values(), max_commits)
    if max_commits is not None and len(records) >= max_commits:
        seen = {_record_sha(r) for r in records}
        if tips[head].encode() not in seen:
            quiet = read([tips[head]], max(1, max_commits // 4))
            quiet = [r for r in quiet if _record_sha(r) not in seen]
            # Everything on the main branch is older than what was kept, so it goes first.
            records = quiet + records[len(quiet) :]
    return parse_graph_log(b"\0".join(records))


def _record_sha(record: bytes) -> bytes:
    return record.split(FIELD_SEP, 1)[0]
