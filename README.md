# gitviz

Watch a git repository grow, in the manner of [Gource](https://gource.io). Paste a GitHub,
GitLab or Forgejo URL and its files light up like stars on floating, glowing branches while
the people who work on it fly around and beam at the files they change.

- **Galaxy** shows the files, folders and authors of the default branch.
- **Branches** shows every branch as a spider web: the first commit sits in the middle, time
  runs outwards, each branch gets a spoke, and forks and merges are the threads between them.
  Hover over a commit for its details; click it to jump to that moment.
- **Your own server:** point it at a Forgejo server and it lists every repository there, new
  ones too. **Play all** goes through them one after another.
- **The whole server:** every commit of the last 1 to 7 days in all repositories of your server
  as one galaxy of owners, repositories, branches and commits. Mirrors share one color and can
  be hidden.
- **Export MP4** renders either view to a video, in the browser.

![The galaxy of a small repository](docs/galaxy.png)

## Run it

With Docker, on <http://localhost:8080> (see [DEPLOY.md](DEPLOY.md) for Portainer and for
showing every repository of your Forgejo server):

```sh
mkdir -p data/gitviz/fetched && sudo chown 10001:10001 data/gitviz/fetched
docker compose up --build web
```

Without Docker, with Python 3.12+, `uv` and `git`:

```sh
GITVIZ_WEB_ROOT=web GITVIZ_FETCH_DIR=data/fetched uv run python -m gitviz.serve
```

A small Python extractor turns a repository's history into one JSON file, and the viewer
(plain JavaScript, no build step) animates it. The rest of this README covers the
extractor. It needs `git` 2.31 or newer, for `--diff-merges`, and has no dependencies
outside the standard library. The viewer has [its own README](web/README.md).

## Extractor usage

```sh
uv sync
uv run python -m gitviz.extract REPO_PATH -o OUT.json [--branch REF] [--since DATE] [--until DATE]
```

This never contacts a server. In a partial clone, where git would download missing file contents,
a renamed file is therefore only recognized when its content did not change.

| Option | Environment variable | Default | Meaning |
|---|---|---|---|
| `REPO_PATH` | | (required) | Path to a git working tree or bare repository. |
| `-o, --output` | | (required) | Output file. `-` writes to stdout. |
| `--branch` | `GITVIZ_BRANCH` | `HEAD` | Ref whose history is extracted. |
| `--since` | `GITVIZ_SINCE` | none | Passed to `git log --since` (any date git accepts). |
| `--until` | `GITVIZ_UNTIL` | none | Passed to `git log --until`. |
| | `GITVIZ_GIT` | `git` | git executable to run. |
| | `GITVIZ_LOG_LEVEL` | `INFO` | Log level (`DEBUG`, `INFO`, `WARNING`, `ERROR`). |

Command-line options override environment variables. Logs and errors go to stderr.
On any error the extractor exits with status 1 and does not write the output file.

`GITVIZ_GIT` is trusted operator configuration: the extractor runs whatever executable
it names. Set it only from your own deployment config, never from user input.

The output file gets normal permissions from the process umask (for example `0644`
with umask `022`), so a separate web server user can read it. Output is always UTF-8,
also on stdout, whatever the locale.

### Generate a sample file

Run the extractor on any local clone, for example this repository:

```sh
uv run python -m gitviz.extract . -o sample.json
```

Then load `sample.json` in the viewer. Do not commit generated files from private repos.

## Output schema (version 1)

The viewer depends on this format exactly. Any incompatible change needs a new `version`.

```json
{
  "version": 1,
  "repo": "gitviz",
  "generated": "2026-11-30T12:00:00Z",
  "authors": [{"id": 0, "name": "Jane"}],
  "commits": [
    {"t": 1700000060, "a": 0, "msg": "Add parser", "changes": [["A", "src/parser.py"], ["M", "README.md"]]}
  ],
  "graph": {
    "branches": [{"name": "main", "live": true}],
    "commits": [{"t": 1700000060, "a": 0, "b": 0, "p": [], "msg": "Add parser", "n": 2}]
  }
}
```

- `version`: always `1` for this format.
- `repo`: basename of the repository directory.
- `generated`: generation time, ISO 8601 in UTC.
- `authors`: one entry per author name. `id` is the index used by commits, assigned in
  order of first appearance.
- `commits`: sorted ascending by `t`, always after their parents.
  - `t`: Unix epoch seconds (integer): the earlier of author and committer time, but never before
    a parent. So a rebase or a wrong clock can't put a commit before the one that it builds on.
  - `a`: author `id`.
  - `msg`: first line of the commit message. Longer than 120 characters is cut to 119
    characters plus `…`.
  - `changes`: list of `[kind, path]`. `kind` is `"A"` (added), `"M"` (modified) or
    `"D"` (deleted). Paths are relative to the repository root and use `/`. May be empty.
  - `n` (optional): the number of changed files, where it isn't the number of `changes`.

- `graph` (optional): the commits of **all** branches, for the Branches view. Documents without
  it are shown as one branch.
  - `branches`: `name`, and `live`: `false` if the branch no longer exists.
  - `commits`: sorted by `t`, always after their parents. `b` is the index of the branch,
    `p` lists the indices of the parents in this list, and `n` is the number of changed
    files, left out for commits that are not on the extracted branch.
- `truncated` (optional): `true` if older commits were left out because of a limit.

git does not record which branch a commit was made on, so `b` is worked out: the default
branch owns its first-parent chain, other branches own what is left of theirs, and commits
reached only through a merge belong to a deleted branch named in the merge message.

### How git history maps to the schema

- Renames (`git log -M`) become a `D` of the old path followed by an `A` of the new path, with an
  `n` that counts them as one file.
- After the last commit the files are exactly those in git. A branch can still edit a file that was
  renamed on the main line, or delete one that its merge keeps; its merge then gets an extra `A` or
  `D` that puts this right.
- With a commit limit or `--since`, the first commit also gets an `A` for every file that was there
  before it, unless they are too many.
- Copy detection is not enabled, so a copied file is an `A` like any new file.
  Type changes (for example file to symlink) become `M`.
- Merge commits are included and show their diff against the **first parent**
  (`--diff-merges=first-parent`), that is, what the merge brought into the branch.
  Commits from the merged branch also appear on their own, so the same file change can
  appear twice: once on the branch commit and once on the merge.
- The root commit shows all its files as `A`. Empty commits have an empty `changes` list.
- `--since` and `--until` filter by committer date (git's behavior).
- Paths and messages are read as UTF-8. Invalid bytes are replaced with `U+FFFD` and a
  warning is logged. Such a path ends in a hash of the original, as below.
- Very long values are cut: author names after 200 characters, paths after 1024 and names of
  live branches after 200. Control characters without a short form in JSON become `U+FFFD`.
  A path or live branch name that was changed ends in `…` and a hash of the original, so
  that two of them stay apart.

### Privacy

Author emails are not read, so they are never in the output. Authors are identified by name after
applying the repository's `.mailmap`, so identities with the same name and different
emails share one `id`. Commit hashes are not written either.

## Development

```sh
uv sync
uv run ruff format --check .
uv run ruff check .
uv run mypy
uv run pytest -q
node --test web/test/*.test.js   # Node 22 or newer
```

Tests create throwaway git repositories under pytest's `tmp_path` with
`GIT_CONFIG_GLOBAL=/dev/null`, so they do not depend on your git configuration.

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) tells how to report a bug or change the code.
Please report security problems [in private](SECURITY.md).

## License

[GNU Affero General Public License 3.0 or later](LICENSE). In short: you may use,
change and pass on this app. If you pass on a changed version, or let others use
one over a network, give them its source code under the same license. For that,
put the address of your source in the two "Source code" links in
[web/index.html](web/index.html).

[THIRD-PARTY.md](THIRD-PARTY.md) lists what comes from others.
