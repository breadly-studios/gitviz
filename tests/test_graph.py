"""Branches, merges and time order in the commit graph."""

from __future__ import annotations

import subprocess
import time
from pathlib import Path

import pytest

from gitviz import graph
from gitviz.extract import Document, extract
from gitviz.gitcmd import GitError, run_capped
from gitviz.graph import (
    MAX_BRANCH_NAME,
    Node,
    assign_branches,
    merged_branch_name,
    order_by_time,
    parse_graph_log,
)
from tests.conftest import BASE_TIME, GitRepo


def by_msg(doc: Document) -> dict[str, tuple[str, list[str]]]:
    """Message -> (branch name, parent messages)."""
    graph = doc["graph"]
    commits = graph["commits"]
    return {
        c["msg"]: (graph["branches"][c["b"]]["name"], [commits[p]["msg"] for p in c["p"]])
        for c in commits
    }


def commit(repo: GitRepo, message: str, **kwargs: object) -> None:
    repo.commit(message, allow_empty=True, **kwargs)  # type: ignore[arg-type]


def test_linear_history_is_one_branch(repo: GitRepo) -> None:
    commit(repo, "one")
    commit(repo, "two")
    doc = extract(repo.path)
    assert doc["graph"]["branches"] == [{"name": "main", "live": True}]
    assert by_msg(doc) == {"one": ("main", []), "two": ("main", ["one"])}


def test_live_merged_and_deleted_branches(repo: GitRepo) -> None:
    commit(repo, "base")
    repo.git("switch", "-q", "-c", "feature/gone")
    commit(repo, "gone 1")
    commit(repo, "gone 2")
    repo.git("switch", "-q", "main")
    commit(repo, "main 2")
    repo.git("merge", "-q", "--no-ff", "feature/gone", "-m", "Merge branch 'feature/gone'")
    repo.git("branch", "-q", "-D", "feature/gone")
    repo.git("switch", "-q", "-c", "feature/open")
    commit(repo, "open 1", author=("Only Here", "x@example.invalid"))
    repo.git("switch", "-q", "main")

    doc = extract(repo.path)

    found = by_msg(doc)
    assert found["gone 1"] == ("feature/gone", ["base"])
    assert found["Merge branch 'feature/gone'"] == ("main", ["main 2", "gone 2"])
    assert found["open 1"][0] == "feature/open"
    live = {b["name"]: b["live"] for b in doc["graph"]["branches"]}
    assert live == {"main": True, "feature/open": True, "feature/gone": False}
    # Someone who only worked on an unmerged branch is still an author.
    assert "Only Here" in {a["name"] for a in doc["authors"]}
    # The file history stays that of the default branch.
    assert "open 1" not in {c["msg"] for c in doc["commits"]}


def test_branch_without_own_commits_is_left_out(repo: GitRepo) -> None:
    commit(repo, "one")
    repo.git("branch", "stale")
    commit(repo, "two")
    assert [b["name"] for b in extract(repo.path)["graph"]["branches"]] == ["main"]


def test_parents_come_first_even_with_a_wrong_clock(repo: GitRepo) -> None:
    commit(repo, "one", when=BASE_TIME + 60)
    commit(repo, "two", when=BASE_TIME - 86400)
    commit(repo, "three")
    commits = extract(repo.path)["graph"]["commits"]
    assert [c["msg"] for c in commits] == ["one", "two", "three"]
    assert commits[1]["t"] == commits[0]["t"]
    assert all(p < i for i, c in enumerate(commits) for p in c["p"])


def test_change_counts_and_truncation(repo: GitRepo) -> None:
    for i in range(4):
        repo.write(f"f{i}.txt", "x\n")
        repo.commit(f"c{i}")
    full = extract(repo.path)
    assert "truncated" not in full
    assert [c["n"] for c in full["graph"]["commits"]] == [1, 1, 1, 1]
    cut = extract(repo.path, max_commits=2)
    assert cut["truncated"] is True
    assert [c["msg"] for c in cut["graph"]["commits"]] == ["c2", "c3"]
    assert cut["graph"]["commits"][0]["p"] == [], "the missing parent is dropped"


@pytest.mark.parametrize("stale", [False, True])
def test_commit_limit_keeps_the_main_branch(repo: GitRepo, stale: bool) -> None:
    commit(repo, "root")
    repo.git("branch", "dev")
    if stale:
        for i in range(12):
            commit(repo, f"main {i}")
        repo.git("checkout", "-q", "dev")
        for i in range(12):
            commit(repo, f"dev {i}")
    else:
        for i in range(12):
            repo.git("checkout", "-q", "main")
            commit(repo, f"main {i}")
            repo.git("checkout", "-q", "dev")
            commit(repo, f"dev {i}")
    repo.git("checkout", "-q", "main")
    graph = extract(repo.path, max_commits=8)["graph"]
    assert [b["name"] for b in graph["branches"]] == ["main", "dev"]
    names = [graph["branches"][c["b"]]["name"] for c in graph["commits"]]
    assert len(names) == 8
    assert names.count("main") == (2 if stale else 4)
    msgs = [c["msg"] for c in graph["commits"]]
    assert {"main 11", "dev 11"} <= set(msgs)


def test_main_branch_is_listed_first_even_without_commits(repo: GitRepo) -> None:
    commit(repo, "old")
    repo.git("checkout", "-q", "-b", "dev")
    for i in range(3):
        commit(repo, f"dev {i}")
    repo.git("checkout", "-q", "main")
    since = repo.git("log", "-1", "--format=%cI", "dev~1").strip()
    graph = extract(repo.path, since=since)["graph"]
    assert [b["name"] for b in graph["branches"]] == ["main", "dev"]


def test_branch_names_may_contain_unicode_line_separators(repo: GitRepo) -> None:
    commit(repo, "one")
    names = ["next\u0085line", "line\u2028separator"]
    for name in names:
        repo.git("switch", "-q", "-c", name, "main")
        commit(repo, f"on {name[:4]}")
    branches = extract(repo.path, "main")["graph"]["branches"]
    assert sorted(b["name"] for b in branches) == sorted(["main", *names])


def test_clone_uses_remote_branches(repo: GitRepo, tmp_path: Path) -> None:
    commit(repo, "one")
    repo.git("switch", "-q", "-c", "topic")
    commit(repo, "topic 1")
    repo.git("switch", "-q", "main")
    clone = tmp_path / "clone"
    subprocess.run(["git", "clone", "-q", str(repo.path), str(clone)], check=True)
    assert [b["name"] for b in extract(clone)["graph"]["branches"]] == ["main", "topic"]


def test_detached_head_works(repo: GitRepo) -> None:
    commit(repo, "one")
    commit(repo, "two")
    repo.git("checkout", "-q", "--detach", "HEAD~1")
    assert {c["msg"] for c in extract(repo.path)["graph"]["commits"]} == {"one", "two"}


@pytest.mark.parametrize(
    ("message", "name"),
    [
        ("Merge pull request 'Add x' (#4) from feature/x into main", "feature/x"),
        ("Merge pull request #12 from jo/fix-it\n\nFix it", "jo/fix-it"),
        ("Merge branch 'topic' into 'main'", "topic"),
        ("Merge branch topic", "topic"),
        ("Merge remote-tracking branch 'origin/topic'", "topic"),
        ("Merge tag '4.19.2' into 5.0", "4.19.2"),
        ("Merged in feature/y (pull request #3)", "feature/y"),
        ("Rewrite the parser (#3924)", "PR #3924"),
        ("Bring it in", "merged branch"),
        ("", "merged branch"),
    ],
)
def test_merged_branch_name(message: str, name: str) -> None:
    assert merged_branch_name(message) == name


def test_equal_times_keep_topological_order() -> None:
    nodes = [Node(s, [], 5, "a", s) for s in "abc"]
    assert [n.sha for _, n in order_by_time(nodes)] == ["a", "b", "c"]


@pytest.mark.parametrize("data", [b"only one field\0", b"a\x1f\x1f1\x1f1\nm\0"])
def test_malformed_graph_log_is_an_error(data: bytes) -> None:
    with pytest.raises(GitError):
        parse_graph_log(data)


def test_run_capped_limits() -> None:
    with pytest.raises(GitError, match="timed out"):
        run_capped(["sleep", "5"], timeout=0.1)
    with pytest.raises(GitError, match="too large"):
        run_capped(["sh", "-c", "yes | head -c 5000000"], max_bytes=1000)
    with pytest.raises(GitError, match="exit code 3: oops"):
        run_capped(["sh", "-c", "echo oops >&2; exit 3"])
    assert run_capped(["cat"], stdin=b"hi") == b"hi"


def test_time_limit_holds_when_only_a_helper_is_left() -> None:
    started = time.monotonic()
    with pytest.raises(GitError, match="timed out"):
        run_capped(["sh", "-c", "sleep 5 & exit 0"], timeout=0.2)
    assert time.monotonic() - started < 3


def test_a_merge_names_all_its_branches_once(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    def name(message: str) -> str:
        calls.append(message)
        return "topic"

    monkeypatch.setattr(graph, "merged_branch_name", name)
    nodes = [Node(sha, [], 1, "Ann", "Work") for sha in "abcd"]
    nodes.append(Node("m", list("abcd"), 2, "Ann", "Merge"))
    branches, owner = assign_branches(nodes, {"main": "m"}, "main")
    assert calls == ["Merge"]
    assert [b.name for b in branches] == ["main", "topic", "topic", "topic"]
    assert len(owner) == 5


def test_branch_names_have_a_limit() -> None:
    assert len(merged_branch_name(f"Fix it (#{'1' * 5000})")) <= MAX_BRANCH_NAME
    assert merged_branch_name(f"Fix it (#{'1' * 500})") == "PR #" + "1" * (MAX_BRANCH_NAME - 4)
    long = "x" * 5000
    nodes = [Node("a", [], 1, "Ann", "Work"), Node("b", ["a"], 2, "Ann", "Work")]
    branches, _ = assign_branches(nodes, {"main": "a", f"{long}1": "b"}, "main")
    assert len(branches[1].name) == 200


def test_only_the_newest_of_very_many_branches(
    repo: GitRepo, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo.commit("first", when=BASE_TIME - 100, allow_empty=True)
    for i in range(5):
        repo.git("switch", "-q", "-C", f"side{i}", "main")
        repo.commit(f"{i}", when=BASE_TIME + i * 100, allow_empty=True)
    monkeypatch.setattr(graph, "MAX_BRANCHES", 2)
    doc = extract(repo.path, "main")
    assert {b["name"] for b in doc["graph"]["branches"]} == {"main", "side3", "side4"}
