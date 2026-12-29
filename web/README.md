# gitviz viewer

An in-browser, interactive view of a repository's history, in two forms:

- **Galaxy** (the start view): the files of the default branch as stars, in the
  manner of [Gource](https://gource.io). Folders are discs that hang on glowing
  branches and push each other away, so the tree floats and makes room as it
  grows. Authors fly in and send beams to the files they add (green), change
  (orange) or delete (red). The camera follows the action. Star colors stand for
  file types; the key at the bottom left names the most common ones. This view is
  always dark. It is written from scratch and contains no Gource code.
- **Branches** (`&view=web`): all commits of all branches as a spider web that is
  spun from its centre outwards, with authors moving from commit to commit.

Both share a timeline you can scrub in both directions.

Plain HTML, ES modules, CSS and canvas. No packages, no bundler, no CDN. The
page makes no requests except for the repository lists, the data file and the
URL box, and only to its own origin (enforced by a Content-Security-Policy in `index.html`).

## Run it

Browsers do not run ES modules from `file://`, so serve this folder over HTTP.
Any static file server works, for example:

```sh
cd web
python3 -m http.server 8000
# open http://localhost:8000/
```

## Loading data

- Without `?data=`, the page fetches `data/index.json` (the list the `extract`
  service writes, see `DEPLOY.md`) and shows a **repository picker** (below).
- If `data/index.json` does not exist (HTTP 404, for example in local
  development) or is an empty list, the page loads `sample.json` as before and
  says so in a small notice.
- `?data=<url>` loads another file, for example `index.html?data=data/myrepo.json`.
  The URL may be relative or absolute but must be on the same origin as the page.
- **Open JSON** or drag and drop a `.json` file anywhere on the page to load a local file.

Bad input is never ignored: the page shows what is wrong (HTTP status,
JSON syntax error, or up to 20 schema problems with their location, such as
`commits[3].changes[1] op must be "A", "M" or "D"`).

### Opening a repository by URL

When the page is served by `python -m gitviz.serve` with `GITVIZ_FETCH_DIR` set,
the start page has a box for the URL of a public repository. The page posts it to
`api/fetch`, follows the job at `api/fetch/<key>` and opens
`?data=fetched/<key>.json`; that link can be shared. Opening the same URL again
after a minute fetches the latest commits. With any other file server the box
stays hidden.

### The whole server

- The start page offers **The whole server**: every commit of the last 1 to 7 days in
  all repositories of this server, as one galaxy. The section is only there when
  `data/_server.json` exists (the `extract` service writes it, see `DEPLOY.md`) and has
  commits.
- Owners are ringed planets, their repositories small ones, and each branch is a disc with
  a star for every commit. Each owner has a color of its own.
- Everything that came in through mirrors counts as one type, "mirror sync", with one
  color, the way all `.py` files have one. A mirror has one disc for all its branches,
  because a busy project has hundreds of them a week. **Mirrors** in the toolbar hides
  them, which leaves only what was made on this server.
- A commit counts once, on the default branch if it is there. Commits of a branch that no
  longer exists are under "merged branch".
- The link `?data=data/_server.json&days=3&mirrors=0` keeps both choices. There is no
  Branches view of the whole server, because it shows how the branches of one repository join.
- MP4 export, author filters and playback work as they do for one repository.
- `js/server.js` turns the file into the same shape as one repository's history, so the
  galaxy, the player and the export need to know little about it.

### Repository picker

- Each repository shows its name, commit count, first and last commit date and
  when its data was generated. The list is sorted by last commit, newest
  first; the **Sort** menu switches to name order.
- Type in **Filter** to narrow the list by name (case-insensitive, plain text).
  **Up** / **Down** (and **Page Up** / **Page Down**) choose a repository,
  **Enter** opens it, **Escape** clears the filter. Clicking or tapping an
  entry opens it too. At most 200 entries are listed at once; typing narrows
  the rest.
- **Play all** plays the repositories of this server that match the filter one
  after another, the one with the newest commit first, and starts over after the
  last. Each finished history stays on the screen for five seconds; **N** skips
  to the next one. The link (`?data=...&playall=<filter>`) can be bookmarked,
  for example for a screen on the wall. Pausing or seeking back stops it.
- Opening a repository changes the URL to `?data=data/<name>.json`, so the
  browser's Back button returns to the list and the link can be shared.
- **Repos** in the toolbar (shown when the list has repositories) and the
  GitViz logo at the top left return to the list. Leaving a history stops playback; a running MP4 export is
  cancelled (its encoder closed) and the dialog closed.
- `index.json` is untrusted: it must be a JSON array of
  `{name, commits, first, last, generated}` (dates as ISO 8601 UTC strings,
  `first` and `last` null when there are no commits) and an optional `title`
  that is shown instead of the name, with at most 10000
  entries. Names must be plain file names: a letter or digit, then letters,
  digits, `.`, `_` or `-` (at most 100), not `index` and not ending in
  `.git` (case-sensitive), the same rule the runner applies to `GITVIZ_REPOS`. Anything else,
  such as `../x`, `a/b` or `%2e%2e`, rejects the whole list with the
  problems shown on the page; nothing is fetched for it. If the list cannot be
  loaded (network error, HTTP error, bad JSON or shape), the error is shown and
  **Open JSON**, drag and drop and **open the sample** still work.
- Names and dates are only ever shown as text, never as HTML.
- The list comes from "sources" (`js/sources.js`); today the only one is the
  local `data/index.json`. No other site is contacted.

#### Manual test checklist (picker)

The picker logic and the page wiring are tested in Node with a stub DOM, but
not in a real browser. Please check:

1. Deployed stack: `/` shows the list; filter, arrow keys, Enter, click and
   the Sort menu work; a repository opens and the URL shows
   `?data=data/<name>.json`; Back returns to the list with focus in Filter;
   Forward opens the repository again; **Repos** returns to the list.
2. A screen reader announces the filter as a combobox, the active option on
   Up / Down and the result count after typing.
3. Start an MP4 export, then press the browser's Back button: the export
   stops, the dialog closes and the list is shown. Open a repository again:
   it plays and exporting works.
4. `python3 -m http.server` in `web/` (no `data/` folder): the sample loads
   with the notice. Light and dark themes, reduced motion and phone width
   (about 375 px) look right.

### Format (version 1)

```json
{
  "version": 1, "repo": "name", "generated": "ISO8601",
  "authors": [{"id": 0, "name": "Jane"}],
  "commits": [{"t": 1700000000, "a": 0, "msg": "first line",
               "changes": [["A", "path/to/file"], ["M", "..."], ["D", "..."]]}]
}
```

`commits` must be sorted ascending by `t` (epoch seconds, at most 8.64e12 in
absolute value, the range of a JavaScript date). Paths are relative,
`/`-separated and have no empty segments. Avatars are generated (colored
circle with initials); no email or image is needed or fetched.

## Controls

| Key / action           | Effect                                        |
|------------------------|-----------------------------------------------|
| Space                  | Play or pause                                 |
| Left / Right           | Previous or next commit                       |
| Shift + Left / Right   | Jump 10% of the history                       |
| Up / Down              | Faster or slower (1 to 1000 commits/second)   |
| Home / End             | First or last commit                          |
| + / -                  | Zoom in or out                                |
| F                      | Fit everything in view and follow it again    |
| V                      | Switch between the galaxy and the branches    |
| Click a commit         | Jump to the moment it was made (Branches)     |
| N                      | Next repository, after **Play all**           |
| ?                      | Show the shortcut help                        |
| Drag, wheel, pinch     | Pan and zoom (stops auto-fit until F / Fit)   |
| Timeline click or drag | Seek; bar height shows commit density         |
| Date field             | Jump to the end of that day (UTC)             |
| Author legend          | Click to hide or show an author               |
| Export MP4             | Render the history into a video (see below)   |

Hiding an author removes their avatar, beams and flashes and their commits
from the density bar. The galaxy itself always shows the real repository
state.

### Accessibility

- With `prefers-reduced-motion: reduce` the history does not autoplay, nodes,
  avatars and the camera jump straight to their positions instead of easing,
  and there are no beams or flashes.
- The commit panel is announced to screen readers (`aria-live="polite"`) only
  while paused, for example after stepping or seeking; during playback it is
  silent.
- If drawing ever fails, playback pauses and the error is shown on the page;
  the render loop keeps running.

## Export MP4

**Export MP4** renders the history into an H.264 MP4 file, entirely in the
browser: nothing is uploaded and no library is loaded. Options:

- **Range**: the whole history, or from the current commit to the end.
- **Resolution**: 480p (854x480), 720p (default) or 1080p.
- **Frame rate**: 30 (default) or 60 fps.
- **Commits per second**: defaults to a pace that gives a video of about
  45 seconds (at least 0.5 commits per second, so tiny histories give short
  videos). The dialog shows the resulting length and an estimated file size.
  Videos are limited to 30 minutes; above that the dialog says which pace is
  needed.
- **Overlay**: repository, date, commit counter, current commit message and
  author, author legend and a progress line.

The video uses the current light or dark theme. Hidden authors stay hidden
(no avatar, beams, flashes, legend entry or commit message). The overlay
always shows the latest commit by a visible author.

`prefers-reduced-motion` does **not** turn off the video's animation:
exporting is an explicit request for an animated video, and the page itself
does not move while it encodes (the live view stops drawing). The dialog says
so when reduced motion is on.

How it works:

- Rendering is offline and deterministic. Frame *i* is drawn after stepping
  the scene by exactly 1/fps seconds, with the same code as the live view
  (`js/player.js`, `js/galaxy.js`, `js/camera.js`, `js/galaxyrender.js`), so the
  output does not depend on how fast the machine is.
- Encoding uses WebCodecs `VideoEncoder` with H.264 High, then Main, then
  Constrained Baseline (the first one the browser supports, at the lowest
  level that fits the size and frame rate), AVCC output (`avc.format = "avc"`),
  `latencyMode: "quality"`, no hardware preference, a keyframe every
  2 seconds and 2.5 / 5 / 8 Mbps for 480p / 720p / 1080p (x1.5 at 60 fps).
  The loop waits when more than 8 frames are queued in the encoder and yields
  to the page every 30 ms, so progress (frame, percent, time left) updates and
  **Cancel export** works. Progress has a clock of its own, because an encoder
  that is slower than the drawing (Firefox) makes the loop wait at almost every frame. Cancel and errors close the encoder and every frame.
  Yields use a `MessageChannel`, not `setTimeout`, which background tabs
  throttle to once a second or less. Browsers may still slow down or suspend
  hidden tabs, so **keep this tab in front while exporting** (the dialog says
  so too).
- Encoders may reorder frames (B-frames), and some do (Firefox on Windows,
  for example). Chunks arrive in decode order; each chunk's timestamp is
  mapped to its frame slot `round(timestamp * fps / 1e6)` (1 microsecond of
  rounding is tolerated) and the muxer writes a `ctts` box plus an edit list
  (`edts/elst`), so the first frame is shown at 0 and the order is right. The
  slots must be exactly the rendered frames: a dropped, duplicated or invalid
  timestamp stops the export. The message then describes the whole stream:
  chunks received, frames submitted, the slot range, the missing,
  duplicated, out-of-range, off-boundary and invalid timestamps, and the
  gaps inside the run of slots. That also keeps the fixed per-sample
  duration (1/fps) valid; `chunk.duration` is not used.
- A constant offset is accepted. Firefox on Windows 11 stamps every chunk
  exactly one frame late: input timestamp plus the frame duration, so slots
  1 to N instead of 0 to N-1 (for example 47066666 µs for the last of 1412
  frames at 30 fps). The loop submits exactly frames 0 to N-1 (checked in
  the code and in tests). If the slots are exactly base to base+N-1, each
  once, they are shifted down by base (any whole number, also negative).
  The console logs a warning and the status says "encoder timestamps offset
  by +1 frame, normalized". The file then has the same bytes as from a
  correctly stamping encoder: presentation starts at 0 and lasts N/fps.
  Gaps, duplicates, a wrong count or a stream that is only partly shifted
  still fail.
- We do not ask for `latencyMode: "realtime"` to avoid B-frames, because it
  can lower quality; the muxer handles them instead.
- The encoder is asked for AVCC (`avc.format = "avc"`). If it still returns
  Annex B (start codes), the samples are converted (`js/avc.js`). The `avcC`
  record comes from the first `decoderConfig.description`; if there is none,
  it is built from the SPS and PPS in the first keyframe. If neither exists,
  the export fails and says what was missing.
- The status shows the codec string (for example `avc1.640028`), the sample
  format and whether B-frames were used. On failure, the page shows the error
  name, the message and the codec, so a retest report can quote them.
- Closing the dialog, or loading another file, while the encoder support
  check runs does not start the export. Loading another file (by drag and
  drop) during an export cancels it cleanly, and the status says why.
- `js/mp4.js` is a small in-house MP4 muxer: `ftyp`, then `moov` (index
  first, so players can start and seek at once), then `mdat`. It switches to
  64-bit offsets (`co64`) and a 64-bit `mdat` size above 4 GiB, although the
  30 minute cap keeps files under about 2.7 GB. Encoded chunks are kept as
  separate buffers and handed to a `Blob`, never copied into one big buffer.
  The dialog warns above 1 GiB, because the whole video stays in memory until
  it is saved.
- When the export finishes, the download starts through a temporary blob URL
  (revoked after 10 seconds) named `<repo>-history.mp4`. **Save MP4** saves
  it again; where the browser has the File System Access API it opens a save
  dialog, otherwise it downloads. Closing the dialog frees the video.
- If the browser has no WebCodecs or cannot encode H.264, the button stays
  disabled and a note next to it says why.
- The Content-Security-Policy is unchanged. Downloads through a blob URL are
  not fetches, no worker is used, and WebCodecs needs no CSP source.

### Manual test checklist

Automated tests cover the muxer, planning, the encode loop (with a fake
encoder), frame drawing (with a fake canvas) and the dialog's state handling
(with a stub DOM). The muxer's output for real H.264 streams, without and
with B-frames (libx264 `-bf 2`, as Annex B without a description, as AVCC,
and with every timestamp one frame late), was checked once during
development in a throwaway ffmpeg container (not part of the test suite).
The browser parts cannot be tested without a browser; please check:

1. Chrome and Edge (desktop): export `sample.json` at 720p 30 fps with the
   default pace. Progress, time left and percentage update; the page stays
   responsive; a `sample-app-history.mp4` download starts.
2. Repeat at 1080p 60 fps and at 480p; without the overlay; with an author
   hidden (they must not appear anywhere); with "From the current commit"
   after seeking; in light and dark mode.
3. Press **Cancel export** halfway: the status says "Export cancelled" and
   nothing is downloaded. Press Escape once during an export: the dialog stays
   open (if the browser closes it anyway, the export is cancelled).
4. **Save MP4** in Chrome or Edge opens a save dialog; cancelling it does
   nothing; saving writes a playable file.
5. Safari 17 or newer and Firefox (130 or newer): the export works, or
   the button is disabled with the note explaining why. Firefox's H.264
   encoder depends on the platform.
6. Firefox on Windows 11 (its encoder emits B-frames and stamps every
   chunk one frame late): export at 720p 30 fps and 1080p 60 fps. The status
   should say "Export finished" with the codec string, ", B-frames" and
   "encoder timestamps offset by +1 frame, normalized". Copy that status line
   and the `MP4 export: the encoder's timestamps are offset ...` warning from
   the browser console (F12). If it fails, copy the whole red error text. It
   has the error name, the codec, the chunks received, the frames submitted,
   the slot range, the offending timestamps and the gaps. Play the file in
   Firefox, the Windows Media Player / Films & TV app and VLC. Check that
   motion is smooth (no frames jumping back and forth), that the very first
   frame is the start of the history (an empty or nearly empty tree), that
   the last frame shows the final tree, and that seeking works.
7. Play the files in QuickTime Player and VLC (and the browser itself):
   correct length, smooth motion, colors match the theme, and seeking to the
   middle and near the end works at once.
8. Automatic download after a long encode (several minutes, for example
   1080p 60 fps with a slow pace) in Safari and Chrome: the download should
   start by itself. If the browser blocks or asks about it, **Save MP4** must
   still save the file.
9. Switch to another tab during an export and come back: it keeps going
   (possibly slower). Drop another JSON file on the page during an export:
   the export is cancelled and the status says why.
10. Phone width (about 375 px): the dialog fits, all controls work by touch
   and keyboard, and a screen reader announces only "Export started" and
   "Export finished" (or cancelled or failed), not every frame.

## Look

`breadly/` is an unchanged copy of `dist/` from our design language,
and `style.css` builds the frame from its colors: Night Shift, or its light version when the system asks for light.
To update it, copy the folder of a newer tag over it. The picture keeps its own sky, threads and file colors.

## Design

### The web

`js/weblayout.js` places every commit once, when a history is loaded:

- The radius is the square root of the commit's number, so every commit gets about
  the same area. Rings mark dates; unlabeled rings only fill gaps.
- Branches get spokes. A spoke is reused once its branch is merged, and a new branch
  goes near the one it forks from, so that threads stay short.
- With many commits the spokes are twisted (at most three quarters of a turn), so the
  main branch has room. A history without branches winds into a spiral instead.

`js/webscene.js` holds what moves (new commits, authors, the camera's target) and
`js/webrender.js` draws it. The eight authors with the most commits get a color of
their own; everyone else is gray, because more hues could not be told apart. Names,
initials and the hover card identify the rest. A still picture is not drawn again.

### The galaxy

- **Model** (`js/model.js`): the state after N commits is a pure function of
  N. `buildHistory` replays once and keeps about 64 snapshots; `stateAt(N)`
  clones the nearest snapshot and replays the rest. Seeking anywhere, including
  backwards, costs about 0.5 ms on a 20k-commit, 5k-file history. Playing
  forward applies commits incrementally.
- **Physics** (`js/galaxy.js`): each folder is a body on a spring to its parent
  that pushes all other folders away (a quadtree keeps that at n log n). The
  files of a folder pack into a slowly turning sunflower disc around it.
  Authors are pulled to the folder they work on, at most 14 at a time. Jumping
  through the history unfolds the tree out of sight, so it never starts as a
  knot. All variation comes from hashes of paths, so the same steps give the
  same picture, which the export relies on.
- **Drawing** (`js/galaxyrender.js`): everything that glows is painted with
  adding colors on a canvas of a quarter of the size, which is then stretched
  over the picture; that blurs it at almost no cost.
- **Colors** (`js/color.js`): the ten commonest file types of a history get
  fixed bright colors, the others a hue from a hash of the extension.
- **Player** (`js/player.js`): moves a view (file state plus scene) to a commit
  index and adds the flashes and beams. Shared by the live view and the export.
- `js/schema.js`, `js/timeline.js`, `js/camera.js` and `js/source.js` hold
  validation, timeline math, pan and zoom math and `?data=` handling.
- **Picker**: `js/repoindex.js` (index validation, safe names, data URLs),
  `js/picker.js` (filter, sort, keys, display text) and `js/sources.js`
  (the source interface and the landing decision) are DOM-free;
  `picker-ui.js` wires the list.
- **Export**: `js/exportplan.js` (pacing, caps, bitrate, codec choice),
  `js/exportframes.js` (draws frame *i*), `js/encode.js` (encode loop with
  injected WebCodecs classes, plus `finishStream`, which checks timestamps and
  builds the samples), `js/avc.js` (Annex B, AVCC and avcC helpers) and
  `js/mp4.js` (muxer, including `ctts` and the edit list for B-frames) are
  DOM-free and tested in Node.
- `js/galaxyrender.js`, `js/webrender.js`, `js/render.js`, `canvas.js`, `app.js`, `export-ui.js` and `picker-ui.js` are the only
  files that touch the canvas or DOM.

## Tests

The logic modules have no DOM access and are tested with Node's built-in runner
(Node 22 or newer, no packages):

```sh
cd web
node --test
```

`package.json` exists only to mark the folder as ES modules and to hold the
test script. It has no dependencies.
