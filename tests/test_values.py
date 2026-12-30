"""Limits for single values."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from gitviz import extract as extract_module
from gitviz.extract import HistoryTooLargeError, extract, write_json
from gitviz.values import (
    LAST_SECOND,
    MAX_MESSAGE_BYTES,
    MAX_NAME_LEN,
    MAX_PATH_LEN,
    clean_label,
    clean_name,
    cut_message,
    read_time,
)

from .conftest import BASE_TIME, GitRepo


def raw_commit(repo: GitRepo, author: bytes, message: bytes = b"Work\n") -> None:
    """A commit whose header git itself would not write."""
    repo.commit("First", allow_empty=True)
    tree = repo.git("rev-parse", "HEAD^{tree}").strip().encode()
    parent = repo.git("rev-parse", "HEAD").strip().encode()
    raw = repo.path / "raw"
    who = b"C <c@example.invalid> %d +0000" % (BASE_TIME + 500)
    raw.write_bytes(
        b"tree %b\nparent %b\nauthor %b\ncommitter %b\n\n%b" % (tree, parent, author, who, message)
    )
    sha = repo.git("hash-object", "-t", "commit", "-w", "--literally", str(raw)).strip()
    repo.git("update-ref", "refs/heads/main", sha)
    raw.unlink()


def test_values_within_the_limits_stay() -> None:
    for text in ("src/a.py", "tab\there", "new\nline", "é" * MAX_PATH_LEN):
        assert clean_label(text, MAX_PATH_LEN) == text
    assert clean_name("Ann") == "Ann"
    assert cut_message(b"x" * MAX_MESSAGE_BYTES) == b"x" * MAX_MESSAGE_BYTES


def test_different_long_paths_stay_different() -> None:
    names = {clean_label("x" * 5000 + end, MAX_PATH_LEN) for end in ("1", "2")}
    names |= {clean_label(f"a{char}b", MAX_PATH_LEN) for char in "\x01\x02"}
    assert len(names) == 4
    assert max(map(len, names)) == MAX_PATH_LEN
    assert all(name.isprintable() for name in names)
    # Both read the same once the bytes that are not UTF-8 are replaced.
    raw = [b"x" * 5000 + end for end in (b"\xfe", b"\xff")]
    texts = [clean_label(r.decode(errors="replace"), MAX_PATH_LEN, r) for r in raw]
    assert texts[0] != texts[1]


def test_a_message_is_not_cut_within_a_character() -> None:
    for shift in range(4):
        cut = cut_message(b"x" * shift + "\U0001f331".encode() * MAX_MESSAGE_BYTES)
        assert MAX_MESSAGE_BYTES - 4 < len(cut) <= MAX_MESSAGE_BYTES
        cut.decode()


@pytest.mark.parametrize(
    ("text", "expected"),
    [("12", 12), ("-5", -5), ("9" * 5000, LAST_SECOND), ("", None), ("x", None), ("٣", None)],
)
def test_dates(text: str, expected: int | None) -> None:
    assert read_time(text) == expected


def test_a_date_beyond_all_limits_is_tolerated(repo: GitRepo) -> None:
    raw_commit(repo, b"Ann <ann@example.invalid> " + b"9" * 5000 + b" +0000")
    doc = extract(repo.path)
    assert [c["msg"] for c in doc["commits"]] == ["First", "Work"]
    assert len(doc["graph"]["commits"]) == 2


def test_a_name_with_a_separator_shows_nothing_else(repo: GitRepo) -> None:
    raw_commit(repo, b"Ann\x1fLee <ann@example.invalid> %d +0000" % (BASE_TIME + 500))
    doc = extract(repo.path)
    assert "example.invalid" not in json.dumps(doc)
    assert doc["authors"][-1]["name"] == "Ann\N{REPLACEMENT CHARACTER}Lee"
    assert doc["commits"][-1]["msg"] == doc["graph"]["commits"][-1]["msg"] == "Work"


def test_long_values_of_a_history_are_cut(repo: GitRepo) -> None:
    raw_commit(
        repo,
        b"A" * 5000 + b" <ann@example.invalid> %d +0000" % (BASE_TIME + 500),
        b"m" * 100_000 + b"\n",
    )
    doc = extract(repo.path)
    assert [a["name"] for a in doc["authors"]] == ["Default Author", "A" * MAX_NAME_LEN]
    assert len(json.dumps(doc)) < 5000


def test_json_is_written_in_pieces(
    repo: GitRepo, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for i in range(25):
        repo.write(f"ü{i}.txt", "x")
    repo.commit('Add "files"')
    repo.commit("Nothing", allow_empty=True)
    monkeypatch.setattr(extract_module, "_JSON_BATCH", 7)
    doc = extract(repo.path, now=datetime(2026, 1, 1, tzinfo=UTC))
    out = tmp_path / "o.json"
    write_json(doc, out)
    text = out.read_text(encoding="utf-8")
    assert text == json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n"

    with pytest.raises(HistoryTooLargeError):
        write_json(doc, out, max_bytes=100)
    assert out.read_text(encoding="utf-8") == text
    assert [p for p in tmp_path.iterdir() if p.name.startswith(".o.json")] == []
