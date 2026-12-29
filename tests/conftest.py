"""Fixtures that build tiny throwaway git repositories for the extractor tests."""

from __future__ import annotations

import os
import subprocess
from collections.abc import Iterator, Mapping
from pathlib import Path

import pytest

BASE_TIME = 1_700_000_000


def isolated_git_env(extra: Mapping[str, str] | None = None) -> dict[str, str]:
    """Environment that keeps git away from the user's and the system's config."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        {
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Default Author",
            "GIT_AUTHOR_EMAIL": "default@example.invalid",
            "GIT_COMMITTER_NAME": "Default Committer",
            "GIT_COMMITTER_EMAIL": "committer@example.invalid",
            "LC_ALL": "C.UTF-8",
        }
    )
    if extra:
        env.update(extra)
    return env


class GitRepo:
    """Small helper around a temporary git repository."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._tick = 0
        self.git("init", "-q", "-b", "main")

    def git(self, *args: str, env: Mapping[str, str] | None = None) -> str:
        result = subprocess.run(
            ["git", "-C", str(self.path), *args],
            check=True,
            capture_output=True,
            text=True,
            env=isolated_git_env(env),
        )
        return result.stdout

    def write(self, relpath: str, content: str) -> None:
        target = self.path / relpath
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    def commit(
        self,
        message: str,
        *,
        author: tuple[str, str] = ("Default Author", "default@example.invalid"),
        when: int | None = None,
        allow_empty: bool = False,
    ) -> None:
        """Stage everything and commit with a deterministic author and date."""
        self._tick += 1
        timestamp = when if when is not None else BASE_TIME + self._tick * 60
        env = {
            "GIT_AUTHOR_NAME": author[0],
            "GIT_AUTHOR_EMAIL": author[1],
            "GIT_AUTHOR_DATE": f"@{timestamp} +0000",
            "GIT_COMMITTER_DATE": f"@{BASE_TIME + self._tick * 60} +0000",
        }
        self.git("add", "-A")
        args = ["commit", "-q", "-m", message]
        if allow_empty:
            args.append("--allow-empty")
        self.git(*args, env=env)


@pytest.fixture
def repo(tmp_path: Path) -> Iterator[GitRepo]:
    path = tmp_path / "sample-repo"
    path.mkdir()
    yield GitRepo(path)


@pytest.fixture(autouse=True)
def _isolate_git(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make the extractor under test see the same isolated git config."""
    for key in list(os.environ):
        if key.startswith(("GIT_", "GITVIZ_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
