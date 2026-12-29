"""The recent commits of all repositories in one document."""

from __future__ import annotations

import json
from pathlib import Path

from gitviz.extract import extract
from gitviz.server import DAY, Recent, RecentCommit, build_server, recent_commits

from .conftest import BASE_TIME, GitRepo

NOW = BASE_TIME + 30 * DAY


def commit(
    days_ago: float, message: str = "Work", *, author: str = "Ann", branch: str = "main"
) -> RecentCommit:
    return RecentCommit(int(NOW - days_ago * DAY), author, branch, True, message, 1)


def test_commits_of_all_repositories_are_in_one_order() -> None:
    app = Recent([commit(3, "one"), commit(1, "three", branch="feature/x")])
    copy = Recent([commit(2, "two", author="Zoe")])

    doc = build_server([("org/app", False, app), ("me/copy", True, copy)], NOW)

    assert [c["msg"] for c in doc["commits"]] == ["one", "two", "three"]
    assert doc["repos"] == [
        {
            "name": "org/app",
            "mirror": False,
            "branches": [{"name": "main", "live": True}, {"name": "feature/x", "live": True}],
        },
        {"name": "me/copy", "mirror": True, "branches": [{"name": "main", "live": True}]},
    ]
    assert [(c["r"], c["b"], c["a"]) for c in doc["commits"]] == [(0, 0, 0), (1, 0, 1), (0, 1, 0)]
    assert doc["authors"] == [{"id": 0, "name": "Ann"}, {"id": 1, "name": "Zoe"}]
    assert (doc["kind"], doc["days"], "truncated" in doc) == ("server", 7, False)


def test_only_the_last_seven_days_count() -> None:
    recent = Recent([commit(7.01, "old"), commit(6.99, "first"), commit(0), commit(-1, "future")])
    doc = build_server([("org/app", False, recent), ("org/quiet", False, Recent())], NOW)
    assert [c["msg"] for c in doc["commits"]] == ["first", "Work"]
    assert [r["name"] for r in doc["repos"]] == ["org/app"]


def test_the_most_recent_commits_are_kept() -> None:
    recent = Recent([commit(3 - i / 10, str(i)) for i in range(5)])
    doc = build_server([("org/app", False, recent)], NOW, max_commits=2)
    assert [c["msg"] for c in doc["commits"]] == ["3", "4"]
    assert doc["truncated"] is True


def test_no_commits_at_all() -> None:
    doc = build_server([], NOW)
    assert (doc["commits"], doc["repos"], doc["authors"]) == ([], [], [])


def test_recent_commits_come_from_all_branches(repo: GitRepo) -> None:
    repo.write("a.txt", "a")
    repo.commit("Base")
    repo.git("switch", "-q", "-c", "feature/x")
    repo.write("b.txt", "b")
    repo.commit("Side work", author=("Bob", "bob@example.invalid"))
    doc = json.loads(json.dumps(extract(Path(repo.path), "main")))

    recent = recent_commits(doc, BASE_TIME + DAY)

    assert [(c.message, c.branch, c.author) for c in recent.commits] == [
        ("Base", "main", "Default Author"),
        ("Side work", "feature/x", "Bob"),
    ]
    assert recent_commits(doc, BASE_TIME + 8 * DAY).commits == []
    assert recent_commits({"authors": [], "commits": []}, NOW).commits == []
