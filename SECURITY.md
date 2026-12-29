# Security

## Report a problem

Please don't open a public issue for a security problem. On this repository's
GitHub page choose **Security**, then **Report a vulnerability**. Only the
maintainers can read the report.

Tell us the version (`/api/health` says it), what an attacker needs, and how to
repeat it. Leave out your Forgejo token and anything from private repositories.

This is a small project in our spare time, so we can't promise a time for an
answer. Fixes go into the newest version only.

## What to expect of the app

- It is made for a home network and has **no login**. Whoever reaches the page
  can read the authors, paths and commit messages of every repository it shows.
- Whoever reaches the page can also make the server clone public repositories
  from the hosts in `GITVIZ_FETCH_HOSTS`. If others can open your copy, limit
  that list or empty it, which turns the box for addresses off.
- With a Forgejo token it also shows the private repositories that the token
  can read. Give it a read-only one.

[DEPLOY.md](DEPLOY.md#security-notes) has the details.
