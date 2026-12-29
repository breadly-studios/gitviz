# Contributing

Bug reports and small fixes are welcome. For something bigger please open an
issue first, so that nobody works for nothing.

## Report a bug

- The version (`/api/health` says it), your browser and your system
- For a problem with the picture or a video: the address of a public repository
  that shows it, or how many commits, authors and files yours has
- The log around the problem: `docker compose logs`. Set `GITVIZ_LOG_LEVEL=DEBUG`
  for more.

Read the log before you post it. It has no token, but it does have the names and
addresses of your repositories.

Security problems go a [different way](SECURITY.md).

## Change the code

The README has the [commands for the checks](README.md#development), and
[web/README.md](web/README.md) explains the viewer.

- Every change in behavior comes with a test.
- Use made-up names, and addresses such as `git.example.org`, in code and tests.
- The extractor needs nothing but Python and git, and the viewer has no packages
  and no build step. Please keep it that way.
- Leave the version numbers alone; the release sets them.

GitHub gets a copy of our own repository. So we take an accepted pull request
into ours, and it shows up on GitHub with the next release, with you named as
co-author. The pull request is then closed by hand instead of merged.

What you contribute is under the [GNU AGPL 3.0 or later](LICENSE), like the rest.
