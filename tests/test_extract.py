"""Behavior tests for the git history extractor."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from gitviz.extract import ExtractError, extract, main, parse_log, write_json

from .conftest import BASE_TIME, GitRepo


def changes_of(doc: Any, index: int) -> list[list[str]]:
    result: list[list[str]] = doc["commits"][index]["changes"]
    return result


def messages(doc: Any) -> list[str]:
    return [c["msg"] for c in doc["commits"]]


# --- document shape ---------------------------------------------------------


def test_document_has_fixed_top_level_schema(repo: GitRepo) -> None:
    repo.write("a.txt", "a\n")
    repo.commit("first")
    now = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)

    doc = extract(repo.path, now=now)

    assert set(doc) == {"version", "repo", "generated", "authors", "commits", "graph"}
    assert doc["version"] == 1
    assert doc["repo"] == "sample-repo"
    assert doc["generated"] == "2026-01-02T03:04:05Z"
    assert doc["authors"] == [{"id": 0, "name": "Default Author"}]
    assert doc["commits"] == [
        {"t": BASE_TIME + 60, "a": 0, "msg": "first", "changes": [["A", "a.txt"]]}
    ]


def test_commit_entries_have_exact_keys_and_types(repo: GitRepo) -> None:
    repo.write("a.txt", "a\n")
    repo.commit("first")

    commit = extract(repo.path)["commits"][0]

    assert set(commit) == {"t", "a", "msg", "changes"}
    assert isinstance(commit["t"], int)
    assert isinstance(commit["a"], int)


# --- change kinds -----------------------------------------------------------


def test_add_modify_delete(repo: GitRepo) -> None:
    repo.write("keep.txt", "1\n")
    repo.write("gone.txt", "1\n")
    repo.commit("add")
    repo.write("keep.txt", "2\n")
    (repo.path / "gone.txt").unlink()
    repo.commit("modify and delete")

    doc = extract(repo.path)

    assert changes_of(doc, 0) == [["A", "gone.txt"], ["A", "keep.txt"]]
    assert sorted(changes_of(doc, 1)) == [["D", "gone.txt"], ["M", "keep.txt"]]


def test_nested_paths_use_forward_slashes(repo: GitRepo) -> None:
    repo.write("src/pkg/mod.py", "x = 1\n")
    repo.commit("nested")

    assert changes_of(extract(repo.path), 0) == [["A", "src/pkg/mod.py"]]


def test_rename_becomes_delete_plus_add(repo: GitRepo) -> None:
    repo.write("old name.txt", "same content for rename detection\n" * 5)
    repo.commit("add")
    (repo.path / "dir").mkdir()
    repo.git("mv", "old name.txt", "dir/new name.txt")
    repo.commit("rename")

    assert changes_of(extract(repo.path), 1) == [["D", "old name.txt"], ["A", "dir/new name.txt"]]


def test_type_change_maps_to_modify(repo: GitRepo) -> None:
    repo.write("target.txt", "t\n")
    repo.write("link", "plain file\n")
    repo.commit("add")
    (repo.path / "link").unlink()
    (repo.path / "link").symlink_to("target.txt")
    repo.commit("file becomes symlink")

    assert changes_of(extract(repo.path), 1) == [["M", "link"]]


@pytest.mark.parametrize(
    "path",
    [
        "with space.txt",
        "ünïcødé/日本語.txt",
        'quote"and\\backslash.txt',
        "tab\there.txt",
        "new\nline.txt",
        "emoji-🚀.md",
    ],
)
def test_unusual_paths_are_kept_verbatim(repo: GitRepo, path: str) -> None:
    repo.write(path, "content\n")
    repo.commit("odd path")

    assert changes_of(extract(repo.path), 0) == [["A", path]]


def test_non_utf8_paths_are_replaced_and_stay_apart(repo: GitRepo) -> None:
    for name in (b"/bad\xfe.txt", b"/bad\xff.txt"):
        raw = os.fsencode(str(repo.path)) + name
        with open(raw, "wb") as fh:  # noqa: PTH123 - pathlib cannot open undecodable bytes paths
            fh.write(b"x\n")
    repo.commit("bad bytes")

    paths = [path for _, path in changes_of(extract(repo.path), 0)]
    assert len(set(paths)) == 2
    assert all(path.startswith("bad�.txt…") for path in paths)


def test_invalid_utf8_is_logged_once_without_the_text(
    repo: GitRepo, caplog: pytest.LogCaptureFixture
) -> None:
    for i in range(20):
        with open(os.fsencode(repo.path) + b"/secret\xff%d" % i, "wb"):  # noqa: PTH123
            pass
    repo.commit("bad bytes")
    extract(repo.path)
    assert len(caplog.records) == 1
    assert "20" in caplog.text
    assert "secret" not in caplog.text


@pytest.mark.parametrize(
    ("dates", "expected"),
    [
        ("", BASE_TIME + 60),  # written without a date: at the time of the commit before it
        (" 99999999999999999999 +0000", 253402300799),  # the end of the year 9999
    ],
)
def test_commit_with_a_broken_date_is_kept(repo: GitRepo, dates: str, expected: int) -> None:
    repo.commit("fine", allow_empty=True)
    tree = repo.git("rev-parse", "HEAD^{tree}").strip()
    parent = repo.git("rev-parse", "HEAD").strip()
    raw = repo.path / "raw"
    who = f"Old Tool <old@example.invalid>{dates}"
    raw.write_text(f"tree {tree}\nparent {parent}\nauthor {who}\ncommitter {who}\n\nbroken\n")
    sha = repo.git("hash-object", "-t", "commit", "-w", "--literally", str(raw)).strip()
    repo.git("update-ref", "refs/heads/main", sha)

    doc = extract(repo.path)
    assert [(c["msg"], c["t"]) for c in doc["commits"]] == [
        ("fine", BASE_TIME + 60),
        ("broken", expected),
    ]
    assert [c["msg"] for c in doc["graph"]["commits"]] == ["fine", "broken"]
    assert max(c["t"] for c in doc["graph"]["commits"]) <= 253402300799


def test_empty_commit_has_no_changes(repo: GitRepo) -> None:
    repo.write("a.txt", "a\n")
    repo.commit("first")
    repo.commit("nothing", allow_empty=True)

    doc = extract(repo.path)

    assert messages(doc) == ["first", "nothing"]
    assert changes_of(doc, 1) == []


def test_empty_root_commit(repo: GitRepo) -> None:
    repo.commit("root", allow_empty=True)
    repo.write("a.txt", "a\n")
    repo.commit("second")

    doc = extract(repo.path)

    assert changes_of(doc, 0) == []
    assert changes_of(doc, 1) == [["A", "a.txt"]]


# --- merges -----------------------------------------------------------------


def test_merge_commit_uses_first_parent_diff(repo: GitRepo) -> None:
    repo.write("base.txt", "base\n")
    repo.commit("base")
    repo.git("switch", "-q", "-c", "side")
    repo.write("side.txt", "side\n")
    repo.commit("side work")
    repo.git("switch", "-q", "main")
    repo.write("main.txt", "main\n")
    repo.commit("main work")
    repo.git(
        "merge",
        "-q",
        "--no-ff",
        "side",
        "-m",
        "merge side",
        env={"GIT_AUTHOR_DATE": f"@{BASE_TIME + 3600} +0000"},
    )

    doc = extract(repo.path)

    assert messages(doc) == ["base", "side work", "main work", "merge side"]
    # Merge shows what it brought into the first parent (main), not main's own work.
    assert changes_of(doc, 3) == [["A", "side.txt"]]


# --- the files at the end -----------------------------------------------------


def files_shown(doc: Any) -> set[str]:
    """The files after the last commit, as the viewer works them out."""
    files: set[str] = set()
    for commit in doc["commits"]:
        for kind, path in commit["changes"]:
            if kind == "D":
                files.discard(path)
            else:
                files.add(path)
    return files


def files_in_git(repo: GitRepo, ref: str = "HEAD") -> set[str]:
    return set(repo.git("ls-tree", "-r", "--name-only", ref).split())


def merge(repo: GitRepo, branch: str, *args: str) -> None:
    repo._tick += 1
    when = f"@{BASE_TIME + repo._tick * 60} +0000"
    dates = {"GIT_AUTHOR_DATE": when, "GIT_COMMITTER_DATE": when}
    repo.git("merge", "-q", "--no-ff", *args, branch, "-m", f"merge {branch}", env=dates)


def test_an_edit_on_an_older_branch_does_not_bring_a_renamed_file_back(repo: GitRepo) -> None:
    text = "".join(f"line {i}\n" for i in range(30))
    repo.write("old.txt", text)
    repo.commit("base")
    repo.git("switch", "-q", "-c", "side")
    repo.git("switch", "-q", "main")
    repo.git("mv", "old.txt", "new.txt")
    repo.commit("rename")
    repo.git("switch", "-q", "side")
    repo.write("old.txt", text + "more\n")
    repo.commit("edit")
    repo.git("switch", "-q", "main")
    merge(repo, "side")

    doc = extract(repo.path)

    assert files_in_git(repo) == {"new.txt"}
    assert files_shown(doc) == {"new.txt"}
    assert doc["graph"]["commits"][-1]["n"] == doc["commits"][-1]["n"] == 1  # what git says


def test_a_file_that_only_a_branch_deleted_comes_back_with_its_merge(repo: GitRepo) -> None:
    repo.write("a.txt", "a\n")
    repo.write("b.txt", "b\n")
    repo.commit("base")
    repo.git("switch", "-q", "-c", "side")
    repo.git("rm", "-q", "a.txt")
    repo.write("c.txt", "c\n")
    repo.commit("without a")
    repo.git("switch", "-q", "main")
    merge(repo, "side", "-s", "ours")

    assert files_in_git(repo) == {"a.txt", "b.txt"}
    assert files_shown(extract(repo.path)) == {"a.txt", "b.txt"}


def test_a_deleted_file_stays_away_after_a_rebase(repo: GitRepo) -> None:
    day = 86400
    repo.write("a.txt", "a\n")
    repo.write("b.txt", "b\n")
    repo._tick = 20 * day
    repo.commit("add", when=BASE_TIME + 5 * day)
    repo.git("rm", "-q", "a.txt")
    repo.commit("delete", when=BASE_TIME + 3 * day)

    doc = extract(repo.path)

    assert messages(doc) == ["add", "delete"]
    assert files_shown(doc) == {"b.txt"}
    times = [c["t"] for c in doc["commits"]]
    assert times == sorted(times)


def test_a_limit_keeps_the_files_from_before_it(repo: GitRepo) -> None:
    for i in range(10):
        repo.write(f"f{i}.txt", f"{i}\n")
        repo.commit(f"c{i}")

    doc = extract(repo.path, max_commits=3)

    assert messages(doc) == ["c7", "c8", "c9"]
    assert doc["truncated"] is True
    assert files_shown(doc) == files_in_git(repo)
    assert doc["commits"][0]["n"] == 1
    assert "n" not in doc["commits"][1]


def test_older_files_are_left_out_when_they_are_too_many(repo: GitRepo) -> None:
    for i in range(10):
        repo.write(f"f{i}.txt", f"{i}\n")
        repo.commit(f"c{i}")

    doc = extract(repo.path, max_commits=3, max_changes=9)

    assert files_shown(doc) == {"f7.txt", "f8.txt", "f9.txt"}


def test_without_the_older_files_a_merge_removes_none_that_it_does_not_know(repo: GitRepo) -> None:
    for i in range(10):
        repo.write(f"f{i}.txt", f"{i}\n")
        repo.commit(f"c{i}")
    repo.git("switch", "-q", "-c", "side")
    repo.write("f0.txt", "other\n")
    repo.commit("edit")
    repo.write("f0.txt", "0\n")
    repo.commit("back")
    repo.git("switch", "-q", "main")
    repo.write("f9.txt", "new\n")
    repo.commit("main")
    merge(repo, "side")

    doc = extract(repo.path, max_commits=5, max_changes=9)

    assert "f1.txt" not in files_shown(doc)  # too many to show
    assert "f0.txt" in files_shown(doc)


def test_a_period_starts_with_the_files_of_that_time(repo: GitRepo) -> None:
    for i in range(5):
        repo.write(f"f{i}.txt", f"{i}\n")
        repo.commit(f"c{i}")

    doc = extract(repo.path, since=f"@{BASE_TIME + 150}", until=f"@{BASE_TIME + 250}")

    assert messages(doc) == ["c2", "c3"]
    assert files_shown(doc) == {"f0.txt", "f1.txt", "f2.txt", "f3.txt"}


# --- authors ----------------------------------------------------------------


def test_multiple_authors_get_ids_in_order_of_first_appearance(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("c1", author=("Bob", "bob@example.invalid"))
    repo.write("a", "2\n")
    repo.commit("c2", author=("Alice", "alice@example.invalid"))
    repo.write("a", "3\n")
    repo.commit("c3", author=("Bob", "bob@example.invalid"))

    doc = extract(repo.path)

    assert doc["authors"] == [{"id": 0, "name": "Bob"}, {"id": 1, "name": "Alice"}]
    assert [c["a"] for c in doc["commits"]] == [0, 1, 0]


def test_same_name_different_email_merges_to_one_author(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("c1", author=("Jane", "jane@example.com"))
    repo.write("a", "2\n")
    repo.commit("c2", author=("Jane", "jane@example.org"))

    doc = extract(repo.path)

    assert doc["authors"] == [{"id": 0, "name": "Jane"}]
    assert [c["a"] for c in doc["commits"]] == [0, 0]


def test_mailmap_is_respected(repo: GitRepo) -> None:
    repo.write(".mailmap", "Jane Doe <jane@example.com> <jd@example.net>\n")
    repo.commit("mailmap", author=("Jane Doe", "jane@example.com"))
    repo.write("a", "1\n")
    repo.commit("old identity", author=("jd", "jd@example.net"))

    doc = extract(repo.path)

    assert doc["authors"] == [{"id": 0, "name": "Jane Doe"}]


def test_output_never_contains_emails(repo: GitRepo, tmp_path: Path) -> None:
    repo.write("a", "1\n")
    repo.commit("c1", author=("Jane", "secret-jane@example.invalid"))
    repo.write("a", "2\n")
    repo.commit("c2", author=("Joe", "secret-joe@example.invalid"))
    out = tmp_path / "out.json"

    assert main([str(repo.path), "-o", str(out)]) == 0

    text = out.read_text(encoding="utf-8")
    assert "@" not in text
    assert "secret" not in text
    assert "example.invalid" not in text


# --- messages ---------------------------------------------------------------


def test_message_is_first_line_only(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("Subject line\n\nBody text that must not appear.")

    assert messages(extract(repo.path)) == ["Subject line"]


def test_long_message_is_truncated_to_120_chars(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("x" * 300)

    msg = messages(extract(repo.path))[0]

    assert len(msg) == 120
    assert msg.startswith("x" * 119)


def test_message_of_exactly_120_chars_is_untouched(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("y" * 120)

    assert messages(extract(repo.path)) == ["y" * 120]


def test_message_with_separator_like_characters(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("weird \x1e record \x1f unit")

    assert messages(extract(repo.path)) == ["weird \x1e record \x1f unit"]


# --- ordering and filters ---------------------------------------------------


def test_commits_sorted_by_time_after_their_parents(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("written after it was committed", when=BASE_TIME + 1000)
    repo.write("a", "2\n")
    repo.commit("early", when=BASE_TIME + 10)
    repo.write("a", "3\n")
    repo.commit("middle", when=BASE_TIME + 500)

    doc = extract(repo.path)

    assert messages(doc) == ["written after it was committed", "early", "middle"]
    assert [c["t"] for c in doc["commits"]] == [BASE_TIME + 60, BASE_TIME + 60, BASE_TIME + 180]
    assert [c["t"] for c in doc["graph"]["commits"]] == [c["t"] for c in doc["commits"]]


def test_equal_times_keep_history_order(repo: GitRepo) -> None:
    for i in range(5):
        repo.write("a", f"{i}\n")
        repo.commit(f"c{i}", when=BASE_TIME)

    assert messages(extract(repo.path)) == [f"c{i}" for i in range(5)]


def test_branch_selects_ref(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("base")
    repo.git("switch", "-q", "-c", "feature")
    repo.write("b", "1\n")
    repo.commit("feature only")
    repo.git("switch", "-q", "main")

    assert messages(extract(repo.path)) == ["base"]
    assert messages(extract(repo.path, ref="feature")) == ["base", "feature only"]


def test_since_and_until_filter_by_commit_date(repo: GitRepo) -> None:
    for i in range(4):
        repo.write("a", f"{i}\n")
        repo.commit(f"c{i}")

    # Committer dates are BASE_TIME + 60, +120, +180, +240.
    doc = extract(repo.path, since=f"@{BASE_TIME + 100}", until=f"@{BASE_TIME + 200}")

    assert messages(doc) == ["c1", "c2"]


# --- errors -----------------------------------------------------------------


def test_empty_repo_is_an_error(repo: GitRepo) -> None:
    with pytest.raises(ExtractError):
        extract(repo.path)


def test_missing_path_is_an_error(tmp_path: Path) -> None:
    with pytest.raises(ExtractError, match="not a directory"):
        extract(tmp_path / "does-not-exist")


def test_non_repo_is_an_error(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    with pytest.raises(ExtractError):
        extract(plain)


def test_unknown_ref_is_an_error(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("c")
    with pytest.raises(ExtractError):
        extract(repo.path, ref="no-such-branch")


def test_ref_that_looks_like_an_option_is_rejected(repo: GitRepo) -> None:
    repo.write("a", "1\n")
    repo.commit("c")
    with pytest.raises(ExtractError, match="ref"):
        extract(repo.path, ref="--output=/tmp/x")


@pytest.mark.parametrize(
    "data",
    [
        b"garbage without header\x00",
        b"\x1eabc\x1f\x1f123\x1f123\nsubject\x00",
        b"\x1eabc\x1f\x1f123\x1f123\x1fName\x00",
        b"\x1eabc\x1f\x1f1\x1f1\x1fName\ns\x00\nQ\x00path\x00",
        b"\x1eabc\x1f\x1f1\x1f1\x1fName\ns\x00\nR100\x00only-old\x00",
        # Copies are never requested (-M only), so a C status is unexpected output.
        b"\x1eabc\x1f\x1f1\x1f1\x1fName\ns\x00\nC100\x00old\x00new\x00",
    ],
)
def test_malformed_log_output_raises(data: bytes) -> None:
    with pytest.raises(ExtractError):
        parse_log(data)


# --- CLI --------------------------------------------------------------------


def test_cli_writes_json_file(repo: GitRepo, tmp_path: Path) -> None:
    repo.write("a", "1\n")
    repo.commit("c")
    out = tmp_path / "nested" / "out.json"
    out.parent.mkdir()

    assert main([str(repo.path), "-o", str(out)]) == 0

    doc = json.loads(out.read_text(encoding="utf-8"))
    assert doc["version"] == 1
    assert messages(doc) == ["c"]


@pytest.mark.parametrize("umask", [0o022, 0o077, 0o002])
def test_output_file_mode_honors_umask(repo: GitRepo, tmp_path: Path, umask: int) -> None:
    repo.write("a", "1\n")
    repo.commit("c")
    out = tmp_path / "out.json"
    old = os.umask(umask)
    try:
        assert main([str(repo.path), "-o", str(out)]) == 0
    finally:
        os.umask(old)

    assert out.stat().st_mode & 0o777 == 0o666 & ~umask


def test_failed_write_leaves_no_temp_file(
    repo: GitRepo, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo.write("a", "1\n")
    repo.commit("c")
    doc = extract(repo.path)
    outdir = tmp_path / "outdir"
    outdir.mkdir()

    def boom(self: Path, target: Path) -> Path:
        raise KeyboardInterrupt

    monkeypatch.setattr(Path, "replace", boom)
    with pytest.raises(KeyboardInterrupt):
        write_json(doc, outdir / "out.json")

    assert list(outdir.iterdir()) == []


def test_stdout_output_is_utf8_regardless_of_locale(
    repo: GitRepo, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo.write("ü.txt", "1\n")
    repo.commit("café \U0001f680")
    doc = extract(repo.path)
    buffer = io.BytesIO()
    ascii_stdout = io.TextIOWrapper(buffer, encoding="ascii", errors="strict")
    monkeypatch.setattr(sys, "stdout", ascii_stdout)

    write_json(doc, Path("-"))

    assert json.loads(buffer.getvalue().decode("utf-8"))["commits"][0]["msg"] == "café 🚀"


def test_cli_dash_writes_to_stdout(repo: GitRepo, capsys: pytest.CaptureFixture[str]) -> None:
    repo.write("a", "1\n")
    repo.commit("c")

    assert main([str(repo.path), "-o", "-"]) == 0

    assert messages(json.loads(capsys.readouterr().out)) == ["c"]


def test_cli_reads_branch_from_env(
    repo: GitRepo, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo.write("a", "1\n")
    repo.commit("base")
    repo.git("switch", "-q", "-c", "feature")
    repo.write("b", "1\n")
    repo.commit("feature only")
    repo.git("switch", "-q", "main")
    monkeypatch.setenv("GITVIZ_BRANCH", "feature")
    out = tmp_path / "out.json"

    assert main([str(repo.path), "-o", str(out)]) == 0

    assert messages(json.loads(out.read_text(encoding="utf-8"))) == ["base", "feature only"]


def test_cli_error_exits_nonzero_and_leaves_no_output(
    repo: GitRepo, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "out.json"

    assert main([str(repo.path), "-o", str(out)]) != 0

    assert not out.exists()
    assert "error" in capsys.readouterr().err.lower()


def test_module_entry_point(repo: GitRepo, tmp_path: Path) -> None:
    repo.write("a", "1\n")
    repo.commit("c")
    out = tmp_path / "out.json"

    result = subprocess.run(
        [sys.executable, "-m", "gitviz.extract", str(repo.path), "-o", str(out)],
        capture_output=True,
        text=True,
        env={**os.environ},
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout == ""
    assert json.loads(out.read_text(encoding="utf-8"))["repo"] == "sample-repo"


def test_command_line_never_contacts_a_server(repo: GitRepo, tmp_path: Path) -> None:
    """A repository can name a program for that, which must not run."""
    repo.write("a.txt", "a\n" * 50)
    repo.write(".mailmap", "New Name <default@example.invalid>\n")
    repo.commit("One")
    repo.git("mv", "a.txt", "b.txt")
    repo.write("b.txt", "a\n" * 50 + "b\n")
    repo.commit("Two")
    repo.git("config", "uploadpack.allowFilter", "true")
    clone = tmp_path / "partial.git"
    repo.git("clone", "-q", "--bare", "--filter=blob:none", repo.path.as_uri(), str(clone))
    mark = tmp_path / "mark"
    program = tmp_path / "program"
    program.write_text(f"#!/bin/sh\ntouch {mark}\n")
    program.chmod(0o755)
    repo.git("--git-dir", str(clone), "config", "remote.origin.url", f"ext::{program}")
    repo.git("--git-dir", str(clone), "config", "protocol.ext.allow", "always")
    out = tmp_path / "out.json"
    assert main([str(clone), "-o", str(out)]) == 0
    assert len(json.loads(out.read_text())["commits"]) == 2
    assert not mark.exists()
