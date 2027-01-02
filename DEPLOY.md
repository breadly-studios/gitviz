# Deploying gitviz (Portainer)

Only want to look at public repositories on your own computer? The few lines under
[Run it](README.md#run-it) are enough. **Without Portainer**, do step 1 below, copy `.env.example`
to `.env`, set the variables there, and run `docker compose up -d --build` in this folder.

The stack in `docker-compose.yml` has two services, built from the one `Dockerfile`:

| Service | What it does | Ports |
|---|---|---|
| `extract` | Every `GITVIZ_INTERVAL` seconds, asks the Forgejo server for its repositories, clones or fetches the history of those that changed and writes `out/<name>.json`, `out/index.json` and `out/_server.json`. | none (outbound to the git server) |
| `web` | Serves the viewer and, read-only, the generated JSON under `/data/`. Clones public repositories that users open by URL (outbound HTTPS to the hosts in `GITVIZ_FETCH_HOSTS`). | container `8080`, published on `127.0.0.1:${GITVIZ_PORT:-8080}` of the host |

Both containers run as the non-root user **uid 10001, gid 10001**, with a read-only root
filesystem, all capabilities dropped and `no-new-privileges`.

## Quick start: every repository on your Forgejo server

1. On the Docker host, create the data folders (step 1 below).
2. In Portainer, *Stacks > Add stack > Repository*: this repository, reference
   `refs/heads/main`, compose path `docker-compose.yml`.
3. Set three environment variables and deploy:

   ```
   DATA_DIR=/srv
   GITVIZ_PORT=8080
   GITVIZ_GIT_BASE_URL=http://git-server:3000
   ```

4. Add a proxy host for it (see [The proxy](#the-proxy)) and open its address. Repositories appear one by one as they are read.
   New ones are picked up by themselves within `GITVIZ_INTERVAL` (an hour).

`GITVIZ_GIT_BASE_URL` has to work from inside a container: `localhost` is the container
itself, so use the server's LAN address or its domain name.

## 1. Create the data folders

Create these on the host **before** the first deploy. If they are missing, Docker creates
them owned by root and the `extract` service cannot write to them (it exits with
`... is not writable by uid 10001`).

```sh
sudo mkdir -p /srv/gitviz/repos /srv/gitviz/out /srv/gitviz/fetched
sudo chown -R 10001:10001 /srv/gitviz
sudo chmod 0750 /srv/gitviz
```

| Path on the host | Mounted in | Contents |
|---|---|---|
| `${DATA_DIR}/gitviz` | `extract` at `/data` (read-write) | `repos/` clones without file contents, `out/` JSON, `heartbeat` |
| `${DATA_DIR}/gitviz/out` | `web` at `/app/web/data` (read-only) | `<name>.json`, `index.json`, `_server.json` |
| `${DATA_DIR}/gitviz/fetched` | `web` at `/fetched` (read-write) | JSON of repositories opened by URL; a clone lives here only while it is being read |

If `fetched/` is not writable, `web` logs `opening repositories by URL is off` and the rest
of the viewer keeps working.

## 2. Create a Forgejo token

Use a **read-only** token: in Forgejo, *Settings > Applications > Generate new token*,
select only **repository: Read** (`read:repository`) and no other scope. The token's
user must be able to read every repository that should be shown. Public repositories need
no token. `GITVIZ_REPOS=*` leaves private repositories out, also when the token can read them.
**To show one, name it in `GITVIZ_REPOS`**: then everyone who can open the viewer sees it.

The token is sent to `GITVIZ_GIT_BASE_URL` only. git gets it through a credential helper
that reads it from the environment at the moment git asks for it. It is never put in a URL, in a command line,
in a log line or in a file. Never put credentials in `GITVIZ_GIT_BASE_URL`; the runner
refuses such a URL.

## 3. Set the environment variables

Set these as Portainer stack environment variables. `.env.example` lists them with
placeholder values. Never commit real values.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `GITVIZ_GIT_BASE_URL` | yes | | Base URL of the Forgejo server, for example `https://git.example.org` or `http://host:3000`. It must not redirect. Repositories are fetched from `<base>/<owner>/<name>.git`. |
| `GITVIZ_REPOS` | no | `*` | `*` is every public repository on the server that has commits, of all owners, including mirrors, forks and archived ones. Or comma-separated names, for example `website,tools`: letters, digits, `.`, `_`, `-`; `index` is reserved. |
| `GITVIZ_OWNER` | with a list of names | empty | User or organization that owns the repositories, for example `example`. With `*`, shows only that owner's. |
| `GITVIZ_FORGEJO_TOKEN` | for private repos that you name | empty | Read-only Forgejo access token (see step 2). Secret. |
| `GITVIZ_INTERVAL` | no | `3600` | Seconds to wait between two refresh cycles. A repository without new commits costs one small request. |
| `GITVIZ_MAX_COMMITS` | no | `20000` | Of a longer history only the most recent commits are shown. If the changed files of those are still too many, a quarter of them is tried, and so on. |
| `GITVIZ_BRANCH` | no | `HEAD` | Main branch of the picture; the Galaxy view shows only this ref. `HEAD` is each repository's default branch. It does **not** hide other branches: the Branches view shows the commits of all of them. |
| `GITVIZ_LOG_LEVEL` | no | `INFO` | `DEBUG`, `INFO`, `WARNING` or `ERROR`. |
| `GITVIZ_FETCH_HOSTS` | no | `github.com,gitlab.com,codeberg.org` | Hosts whose **public** repositories can be opened by URL. Add your Forgejo as `git.example.org`, or `http://host:3000` if it has no HTTPS. Set it to an empty value to turn the URL box off. |
| `GITVIZ_ALLOWED_HOSTS` | with private repos | empty | Comma-separated names under which the viewer is opened, without port, for example `gitviz.example.org,nas`. Requests for other names are refused, which keeps a hostile website from reading the histories through a visitor's browser (DNS rebinding). IP addresses and `localhost` always work. Empty accepts any name. Behind a proxy, use the name that the proxy sends as `Host`. |
| `GITVIZ_PORT` | no | `8080` | Port on `127.0.0.1` of the host for the web viewer. The container always listens on 8080. |
| `DATA_DIR` | no | `./data` | Host folder for runtime data; gitviz uses `${DATA_DIR}/gitviz`. In Portainer always `/srv`. |

If a required variable is missing or one is invalid, `extract` logs `configuration error: ...` and exits with status 1.

Advanced settings, read by the `extract` container but not passed through by
`docker-compose.yml` (add them under `environment:` if you need them):
`GITVIZ_GIT_TIMEOUT` (default `600`, seconds per git clone or fetch),
`GITVIZ_HEALTH_MAX_AGE` (default `900`, seconds before the heartbeat counts as stale),
`GITVIZ_GIT_USERNAME` (default `gitviz`; Forgejo checks only the token),
`GITVIZ_SINCE` and `GITVIZ_UNTIL` (passed to `git log`).

For the `web` container, in the same way: `GITVIZ_FETCH_TIMEOUT` (default `300`, seconds per
clone), `GITVIZ_FETCH_MAX_MB` (default `1024`, size of a clone), `GITVIZ_FETCH_MAX_COMMITS`
(default `20000`; of a longer history only the most recent commits are shown; histories with
more than a million file changes are refused) and
`GITVIZ_FETCH_KEEP` (default `50`, results kept before the oldest is deleted).

`GITVIZ_RUN_ONCE=1` makes `extract` run one cycle and exit (status 1 if any repository
failed). It is for local testing only. **Do not set it on the stack in Portainer**: with
`restart: unless-stopped` Docker restarts the container after every exit, so it loops
with no pause between cycles and ignores `GITVIZ_INTERVAL`. For a manual refresh in
production, restart the `extract` container instead (see "Deploy and first run" below).

## 4. Deploy and first run

Deploy the stack from the repository in Portainer (it builds both images). `extract`
starts its first cycle immediately; check its logs for lines like
`wrote /data/out/<name>.json (123 commits)` and `cycle finished`.

Open the viewer at the address of its proxy host: it lists the generated repositories
from `/data/index.json` (a JSON list of `{name, commits, first, last, generated}`) and
opens one at `?data=data/<name>.json`. Until the first cycle has written the index, the
page shows the bundled sample.

The start page also offers the whole server: the commits of the last 7 days in all listed
repositories, from `/data/_server.json`. Every cycle writes it anew, so it is at most
`GITVIZ_INTERVAL` seconds old. It holds at most the 20,000 most recent commits, and only
of repositories that the viewer lists anyway. Which repositories are mirrors is only known
with `GITVIZ_REPOS=*`; with a list of names their commits count as the owner's.

To refresh now instead of waiting for the next cycle, restart the `extract` container
(in Portainer: *Containers > the stack's extract container > Restart*). Each start runs a
cycle at once.

A repository that fails (unreachable, wrong token, deleted) is logged as
`<name> failed, keeping its previous output: ...`; its last good JSON stays in place and
the other repositories are still refreshed. If the list of repositories cannot be read
(for example because Forgejo is still starting), everything stays as it is and `extract`
tries again after a minute.

## Add or remove a repository

With `GITVIZ_REPOS=*` there is nothing to do. A repository that is created on the server
appears after the next cycle, and one that is deleted there (or made private) disappears,
together with its files in `out/` and `repos/`. Everything in those two folders is made by
`extract` and can be made again; do not keep anything else there.

With a list of names, edit `GITVIZ_REPOS` in Portainer and update the stack. `extract`
restarts and fetches the new repository straight away.
Removing a name from the list drops it from `index.json` and `_server.json` but does **not** delete
its files: `out/<name>.json` stays reachable at `/data/<name>.json` and the mirror stays
in `repos/<name>.git`. Delete both by hand on the host if the history should no longer
be served.

## Rotate the token

1. In Forgejo, generate a new token with the same single scope (`read:repository`).
2. Set the new value in `GITVIZ_FORGEJO_TOKEN` in Portainer and update the stack.
3. Check the `extract` logs: the cycle should finish without `failed` lines.
4. Delete the old token in Forgejo.

No token is stored in the data folder, so nothing else needs cleaning up.

## Health checks

- `web`: `GET /` on the container's port 8080 must return 200. For checks from outside, `/api/health` answers
  `{"ok": true, "version": "0.7.0"}`, with the version that runs, and says nothing about the repositories.
- `extract`: the runner touches `/data/heartbeat` before every repository, after every
  cycle and every minute while it sleeps. The container is unhealthy when the heartbeat
  is older than `GITVIZ_HEALTH_MAX_AGE` (900 s). Keep that value above
  `GITVIZ_GIT_TIMEOUT` plus the time the slowest extraction takes.

## The proxy

The port is published on `127.0.0.1` only, so nothing else in the network reaches it, also not at the server's address.
Nginx Proxy Manager has to run on the same server with host networking (`network_mode: host`). Its proxy host for
gitviz forwards to scheme `http`, address `127.0.0.1`, port `GITVIZ_PORT`. This way every visit goes through the proxy, with
HTTPS and whatever login is set there. Without a proxy, open
`http://127.0.0.1:<GITVIZ_PORT>/` on the host itself.

## A login in front of it

GitViz has no login of its own, so let the proxy ask for one: an access list, or `auth_request` in nginx with the
login that you use. Nothing in this stack changes for that. Everybody whom the proxy lets in sees every repository here.

For status checks, leave only `/api/health` open. It says that GitViz works, and its version:

```nginx
location = /api/health {
    auth_request off;
    if ($request_uri !~ "^/api/health(\?|$)") { return 404; }
    include conf.d/include/proxy.conf;
}
```

The last line is for Nginx Proxy Manager. With plain nginx, use the `proxy_pass` line of your site instead.

## Limits

These keep one unusual repository from using up the server. A repository that goes over one
keeps its last history, and the log of the container says why.

- A clone may have 5 GB, and one that is opened by URL `GITVIZ_FETCH_MAX_MB`.
- With less than 512 MB free in the data folder, `extract` writes no new histories. It never
  deletes any to make room.
- Each git process may use 1 GB of memory in `extract` and 768 MB in `web`.
- A repository that took too long or was too large is tried again after two intervals, then four
  and so on, at least once a day, and at once when its branches change.
- Of a repository with more than 10,000 branches, the newest ones are shown. In the view of the
  whole server the 200 branches with the newest commits of a repository get a disc of their own.

## Security notes

- The web viewer has **no authentication**. Anyone who can reach its proxy host can read
  the author names, file paths and commit messages of every configured repository. That
  includes branch names and commit messages on **all** branches, also unmerged ones,
  whatever `GITVIZ_BRANCH` is set to.
  Keep the proxy host inside the LAN or behind a login, see [A login in front of it](#a-login-in-front-of-it).
- **Opening repositories by URL** lets anyone who can reach the viewer make this server
  clone public repositories, one at a time. Only hosts in `GITVIZ_FETCH_HOSTS` are
  contacted, redirects are not followed, and no credentials are ever sent, so private
  repositories cannot be opened this way. The `web` container does not have the Forgejo
  token. Everyone who can reach the viewer sees the list of opened repositories.
  About once a day, and when someone refreshes it, `web` asks the host whether each of them can
  still be read without signing in. When the host says no twice, at least an hour apart, the
  stored history is deleted. Hosts give the same answer for a private repository and a deleted
  one, so both go. An outage, a rate limit, a redirect or any unclear answer never deletes
  anything, and neither does taking a host off `GITVIZ_FETCH_HOSTS`: its histories stay and are
  no longer checked. The repositories that `extract` reads are not part of this.
- Listing your own Forgejo in `GITVIZ_FETCH_HOSTS` makes `web` connect to it on the LAN.
  That exposes only what Forgejo already shows without a login.
- Author emails and commit hashes are never written to the JSON.
- `GITVIZ_GIT_BASE_URL` should use `https://`. With `http://` and a token, the runner
  logs a warning because the token would travel unencrypted.
- git in the image connects over HTTPS with a classical key exchange such as X25519, because
  the TLS library of Debian 13 that it uses has no quantum-safe one yet.
- Without `GITVIZ_ALLOWED_HOSTS`, `web` logs a warning at the start.
- Outside the container, `python -m gitviz.serve` listens on `127.0.0.1` only. Set `GITVIZ_HOST`
  for another address.

## Version

Portainer shows the version as the tag of the image, such as `gitviz-web:0.1.1`. The newest
version tag in this repository is what `main` has. When the two differ, the update is
still on its way. Every push to `main` is a version of its own.

Each version leaves its image on the server. Remove old ones in Portainer now and then:
*Images*, filter on unused.
