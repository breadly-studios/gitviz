"""The recent commits of all repositories in one document."""

from __future__ import annotations

import json
from pathlib import Path

from gitviz.extract import extract
from gitviz.server import DAY, Recent, RecentCommit, build_server, keep_newest, recent_commits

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


def test_all_repositories_share_one_limit() -> None:
    repos = {
        "busy": Recent([commit(3 - i / 10, f"busy {i}") for i in range(5)]),
        "ahead": Recent([commit(-0.01, "ahead")]),
        "quiet": Recent([commit(1, "quiet")]),
    }
    assert keep_newest(repos, NOW, max_commits=7) == repos
    kept = keep_newest(repos, NOW, max_commits=3)
    assert {name: [c.message for c in r.commits] for name, r in kept.items()} == {
        "busy": ["busy 3", "busy 4"],
        "ahead": [],
        "quiet": ["quiet"],
    }
    doc = build_server([(name, False, r) for name, r in kept.items()], NOW)
    assert doc["truncated"] is True
    # What was left out is too old for the document by then.
    later = NOW + 5 * DAY
    doc = build_server([(name, False, r) for name, r in kept.items()], later)
    assert "truncated" not in doc


def test_commits_far_ahead_are_not_kept(repo: GitRepo) -> None:
    for minutes in (0, 30, 90):
        repo.commit(f"{minutes}", when=BASE_TIME + minutes * 60, allow_empty=True)
    # The earlier of both dates counts, so both have to be ahead.
    doc = extract(repo.path)
    for entry, minutes in zip(doc["graph"]["commits"], (0, 30, 90), strict=True):
        entry["t"] = BASE_TIME + minutes * 60
    assert [c.message for c in recent_commits(doc, BASE_TIME).commits] == ["0", "30"]


def test_a_busy_repository_leaves_room_for_the_others() -> None:
    repos = {
        "busy": Recent([commit(1 - i / 100, f"busy {i}") for i in range(50)]),
        "old": Recent([commit(3 - i / 10, f"old {i}") for i in range(4)]),
        "older": Recent([commit(5, "older")]),
    }
    kept = keep_newest(repos, NOW, max_commits=9)
    assert {name: [c.message for c in r.commits] for name, r in kept.items()} == {
        "busy": ["busy 46", "busy 47", "busy 48", "busy 49"],
        "old": ["old 0", "old 1", "old 2", "old 3"],
        "older": ["older"],
    }
    assert kept["old"].left_out is None
