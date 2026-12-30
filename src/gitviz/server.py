"""The recent commits of every repository on the server in one document.

The viewer draws it as one galaxy: organizations, their repositories, the branches of those
and the commits on them. It covers the last SERVER_DAYS days, so it stays small however
long the histories are; the viewer can show fewer days of it.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, NotRequired, TypedDict

from gitviz.extract import iso_time

SERVER_DAYS = 7
DAY = 86400
# The most recent ones are kept. A mirror of a busy project can bring thousands a week.
MAX_SERVER_COMMITS = 20000
# A clock may be a little ahead: such a commit is kept until its time has come.
CLOCK_AHEAD = 3600


@dataclass(frozen=True)
class RecentCommit:
    time: int
    author: str
    branch: str
    live: bool  # False if the branch no longer exists
    message: str
    changed: int | None  # number of changed files, where it is known


@dataclass
class Recent:
    """What one repository adds to the server's document."""

    commits: list[RecentCommit] = field(default_factory=list)
    # The time of the newest one that was left out because there were too many.
    left_out: int | None = None


class RepoEntry(TypedDict):
    name: str
    mirror: bool
    branches: list[dict[str, Any]]


class ServerCommit(TypedDict):
    t: int
    a: int
    r: int
    b: int
    msg: str
    n: NotRequired[int]


class ServerDocument(TypedDict):
    version: int
    kind: str
    generated: str
    days: int
    authors: list[dict[str, Any]]
    repos: list[RepoEntry]
    commits: list[ServerCommit]
    truncated: NotRequired[bool]


def recent_commits(doc: Mapping[str, Any], now: float) -> Recent:
    """The commits on all branches of a repository's document that are recent enough."""
    graph = doc.get("graph")
    if graph is None:
        return Recent()
    names = {author["id"]: author["name"] for author in doc["authors"]}
    branches = graph["branches"]
    oldest = now - SERVER_DAYS * DAY
    return Recent(
        [
            RecentCommit(
                time=c["t"],
                author=names[c["a"]],
                branch=branches[c["b"]]["name"],
                live=branches[c["b"]]["live"],
                message=c["msg"],
                changed=c.get("n"),
            )
            for c in graph["commits"]
            if oldest <= c["t"] <= now + CLOCK_AHEAD
        ]
    )


def _shares(counts: Mapping[str, int], total: int) -> dict[str, int]:
    """Divide ``total`` evenly. What a small repository doesn't need goes to the larger ones."""
    shares: dict[str, int] = {}
    ordered = sorted(counts.items(), key=lambda item: item[1])
    for i, (name, count) in enumerate(ordered):
        shares[name] = min(count, total // (len(ordered) - i))
        total -= shares[name]
    return shares


def keep_newest(
    repos: Mapping[str, Recent], now: float, max_commits: int = MAX_SERVER_COMMITS
) -> dict[str, Recent]:
    """The most recent commits of each repository, as many as fit for all of them together.

    Each gets the same share, so a very busy one does not push out the others.
    """
    if sum(len(r.commits) for r in repos.values()) <= max_commits:
        return dict(repos)
    past = {name: sum(c.time <= now for c in r.commits) for name, r in repos.items()}
    shown = _shares(past, max_commits)
    # One that cannot be shown yet must not push out one that can.
    ahead = _shares(
        {name: len(r.commits) - past[name] for name, r in repos.items()},
        max_commits - sum(shown.values()),
    )
    kept: dict[str, Recent] = {}
    for name, recent in repos.items():
        # Stable, so of two at the same time the one behind its parents counts as newer.
        ranked = sorted(recent.commits, key=lambda c: c.time)
        split = past[name]
        first = split - shown[name]
        chosen = {id(c) for c in ranked[first : split + ahead[name]]}
        left_out = recent.left_out
        if first:
            left_out = max(ranked[first - 1].time, left_out or ranked[first - 1].time)
        kept[name] = Recent([c for c in recent.commits if id(c) in chosen], left_out)
    return kept


def build_server(
    repos: Iterable[tuple[str, bool, Recent]],
    now: float,
    max_commits: int = MAX_SERVER_COMMITS,
) -> ServerDocument:
    """Put the recent commits of all repositories in one order of time.

    ``repos`` has ``owner/name``, whether it is a mirror, and its recent commits. They may have
    been collected a while ago, so the ones that have become too old are left out here. So are
    commits from the future, which a wrong clock makes: they would stretch the timeline.
    """
    end = int(now)
    start = end - SERVER_DAYS * DAY
    repos = list(repos)
    found = [
        (commit, name, mirror)
        for name, mirror, recent in repos
        for commit in recent.commits
        if start <= commit.time <= end
    ]
    # Stable, so the commits of one repository stay behind their parents.
    found.sort(key=lambda f: f[0].time)
    kept = found[-max_commits:]

    authors: dict[str, int] = {}
    entries: dict[str, tuple[int, RepoEntry]] = {}
    branches: dict[tuple[str, str, bool], int] = {}
    commits: list[ServerCommit] = []
    for commit, name, mirror in kept:
        repo_index, entry = entries.setdefault(
            name, (len(entries), {"name": name, "mirror": mirror, "branches": []})
        )
        key = (name, commit.branch, commit.live)
        if key not in branches:
            branches[key] = len(entry["branches"])
            entry["branches"].append({"name": commit.branch, "live": commit.live})
        item: ServerCommit = {
            "t": commit.time,
            "a": authors.setdefault(commit.author, len(authors)),
            "r": repo_index,
            "b": branches[key],
            "msg": commit.message,
        }
        if commit.changed is not None:
            item["n"] = commit.changed
        commits.append(item)

    doc: ServerDocument = {
        "version": 1,
        "kind": "server",
        "generated": iso_time(end),
        "days": SERVER_DAYS,
        "authors": [{"id": i, "name": name} for name, i in authors.items()],
        "repos": [entry for _, entry in entries.values()],
        "commits": commits,
    }
    if len(kept) < len(found) or any((r.left_out or start - 1) >= start for _, _, r in repos):
        doc["truncated"] = True
    return doc
