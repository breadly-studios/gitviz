// gitviz viewer: DOM wiring, playback loop and input handling.
// Logic lives in ./js/*.js (pure, tested with node --test).

import { parseData, DataError } from "./js/schema.js";
import { buildHistory } from "./js/model.js";
import { rankedColors, initials } from "./js/color.js";
import { countAtTime, density, formatDate, formatMoment, parseDate, advance } from "./js/timeline.js";
import { createScene, dropAuthor, fitGalaxy, settle, starAt, step } from "./js/galaxy.js";
import { createPainter, drawGalaxy } from "./js/galaxyrender.js";
import { makeCanvas } from "./canvas.js";
import { screenToWorld, zoomAt, panBy, followCam, GALAXY_FOLLOW, FOLLOW_RATE } from "./js/camera.js";
import { createView, goTo as moveView } from "./js/player.js";
import { resolveDataUrl } from "./js/source.js";
import { drawTimeline } from "./js/render.js";
import { dateRings, layoutWeb, linearGraph } from "./js/weblayout.js";
import { createWebScene, fitWeb, nearestCommit, showCommits, stepWeb } from "./js/webscene.js";
import { drawWeb } from "./js/webrender.js";
import { initExport } from "./export-ui.js";
import { initPicker } from "./picker-ui.js";
import { nextInPlaylist, playlist, searchFor } from "./js/picker.js";
import { initFetch } from "./fetch-ui.js";
import { daysFrom, isServerDoc, mirrorsFrom, reposShown, serverHistory, serverSearch } from "./js/server.js";
import { initServer, fillDays } from "./server-ui.js";
import { IndexMissing, collectSources, fetchServer, fetchedSearch, fetchedSource, landing, localIndexSource, signedInFetch } from "./js/sources.js";

const SPEEDS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];
const DEFAULT_SPEED = 5;
const NEXT_AFTER_MS = 5000; // how long "Play all" shows a finished history before the next one
const PLAY_SECONDS = 120; // a history plays in about this time or less at the speed picked for it

const $ = (id) => document.getElementById(id);
const el = {
  view: $("view"),
  timeline: $("timeline"),
  play: $("play"),
  back: $("back"),
  fwd: $("fwd"),
  speed: $("speed"),
  date: $("date"),
  fit: $("fit"),
  file: $("file"),
  repo: $("repo"),
  info: $("info"),
  msg: $("msg"),
  meta: $("meta"),
  counter: $("counter"),
  curdate: $("curdate"),
  legend: $("legend"),
  error: $("error"),
  errorTitle: $("error-title"),
  errorList: $("error-list"),
  errorClose: $("error-close"),
  boot: $("boot"),
  help: $("help"),
  helpBtn: $("help-btn"),
  helpClose: $("help-close"),
  drop: $("drop"),
  home: $("home"),
  reposBtn: $("repos-btn"),
  controls: $("controls"),
  legendPanel: $("legend-panel"),
  notice: $("notice"),
  noticeText: $("notice-text"),
  noticeClose: $("notice-close"),
  pickerSample: $("picker-sample"),
  views: $("views"),
  viewWeb: $("view-web"),
  viewGalaxy: $("view-galaxy"),
  daysField: $("days-field"),
  days: $("days"),
  mirrors: $("mirrors"),
  tip: $("tip"),
  tipMsg: $("tip-msg"),
  tipMeta: $("tip-meta"),
};

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

const st = {
  data: null,
  mode: "galaxy", // "galaxy" (files, folders, authors) or "web" (commits, authors, branches)
  commits: [], // what the playhead moves through: all branches in the web, the default branch in the galaxy
  graph: null, // {branches, commits}
  web: null, // positions from layoutWeb()
  rings: [],
  webScene: createWebScene(),
  hoverCommit: -1,
  history: null,
  files: new Map(),
  applied: 0, // commits applied to `files`
  pos: 0, // fractional playhead in commits
  playing: false,
  speed: DEFAULT_SPEED,
  hidden: new Set(),
  authors: new Map(), // id -> {name, initials, color, ink, count}
  scene: createScene(),
  painter: createPainter(makeCanvas),
  cam: { x: 0, y: 0, scale: 1 },
  autoFit: true,
  hover: null,
  bars: [],
  dark: darkQuery.matches,
  reduced: motionQuery.matches, // prefers-reduced-motion: no autoplay, no easing, no beams or flashes
  palette: null,
  infoDirty: true,
  drawn: "", // what the canvas shows; a still picture is not drawn again
  exporting: false, // the MP4 export is encoding; the live view stops drawing to leave it the CPU
};

// ---------- errors ----------

function showError(title, errors = []) {
  el.errorTitle.textContent = title;
  el.errorList.replaceChildren(
    ...errors.map((m) => {
      const li = document.createElement("li");
      li.textContent = m;
      return li;
    }),
  );
  el.error.hidden = false;
  console.error(title, errors);
}

function clearError() {
  el.error.hidden = true;
}

function reportLoadFailure(source, e) {
  if (e instanceof DataError) showError(`${source}: ${e.message}`, e.errors);
  else showError(`${source}: ${e.message || String(e)}`);
}

// ---------- loading ----------

function load(data) {
  // Build everything that can fail first; the current view stays intact
  // until the new history is fully prepared.
  if (isServerDoc(data)) data = serverHistory(data, daysFrom(location.search), mirrorsFrom(location.search));
  const history = buildHistory(data.commits, data.server);
  const graph = data.graph ?? linearGraph(data.commits);
  // The whole server is a galaxy only: the web shows how the branches of one repository join.
  const web = data.server ? null : layoutWeb(graph);
  const rings = web ? dateRings(graph.commits, web) : [];
  const authors = new Map(data.authors.map((a) => [a.id, { name: a.name, initials: initials(a.name), color: "", ink: "", count: 0 }]));

  st.data = data;
  st.history = history;
  st.graph = graph;
  st.web = web;
  st.rings = rings;
  st.authors = authors;
  st.hidden.clear();
  st.pos = 0;
  colorAuthors();
  enterMode(web && new URLSearchParams(location.search).get("view") === "web" ? "web" : "galaxy", 0);
  const n = st.commits.length;
  setSpeed(SPEEDS.find((v) => v >= DEFAULT_SPEED && n / v <= PLAY_SECONDS) ?? SPEEDS[SPEEDS.length - 1]);
  showTitle(data.repo || "(unnamed repository)");
  clearError();
  showViewer();
  setPlaying(n > 0 && !st.reduced);
  exportUi.refresh();
}

/** Name the repository in the header and, first, in the browser tab; "" on the start page. */
function showTitle(repo) {
  const cut = repo.lastIndexOf("/") + 1;
  const owner = document.createElement("span");
  owner.className = "owner";
  owner.textContent = repo.slice(0, cut);
  el.repo.replaceChildren(...(cut ? [owner] : []), repo.slice(cut));
  document.title = repo ? `${repo.slice(cut) || repo} · GitViz` : "GitViz · Watch repositories grow";
}

/** Give the authors with the most commits, over all branches, their own colors. */
function colorAuthors() {
  const counts = new Map();
  for (const c of st.graph.commits) counts.set(c.a, (counts.get(c.a) ?? 0) + 1);
  const ranked = [...st.authors.keys()].sort((x, y) => (counts.get(y) ?? 0) - (counts.get(x) ?? 0) || x - y);
  for (const [id, c] of rankedColors(ranked, st.dark)) Object.assign(st.authors.get(id), c);
}

/** Switch what is drawn and what the playhead counts, showing the first n commits. */
function enterMode(mode, n) {
  st.mode = mode;
  applyTheme();
  st.commits = mode === "web" ? st.graph.commits : st.data.commits;
  st.hover = null;
  setHoverCommit(-1);
  if (mode === "web") {
    st.webScene = createWebScene();
    showCommits(st.webScene, st.web, st.commits, n, { hidden: st.hidden, effects: false });
    stepWeb(st.webScene, st.web, 0, true);
    st.applied = st.webScene.shown;
  } else {
    const view = createView(st.history, n);
    st.files = view.files;
    st.applied = view.applied;
    st.scene = view.scene;
  }
  st.pos = st.applied;
  for (const a of st.authors.values()) a.count = 0;
  for (const c of st.commits) st.authors.get(c.a).count++;
  const total = st.commits.length;
  el.date.min = total > 0 ? formatDate(st.commits[0].t) : "";
  el.date.max = total > 0 ? formatDate(st.commits[total - 1].t) : "";
  el.viewWeb.setAttribute("aria-pressed", String(mode === "web"));
  el.viewGalaxy.setAttribute("aria-pressed", String(mode === "galaxy"));
  st.autoFit = true;
  fitNow();
  buildLegend();
  updateBars();
  st.infoDirty = true;
}

/** The user picked the other view: stay at the same moment in time. */
function switchView(mode) {
  if (!st.data || st.data.server || mode === st.mode || st.exporting) return;
  const at = st.applied > 0 ? st.commits[st.applied - 1].t : null;
  const atEnd = st.applied >= st.commits.length;
  const next = mode === "web" ? st.graph.commits : st.data.commits;
  enterMode(mode, atEnd ? next.length : at === null ? 0 : countAtTime(next, at));
  exportUi.refresh();
  const q = new URLSearchParams(location.search);
  if (mode === "web") q.set("view", "web");
  else q.delete("view");
  const search = q.toString().replaceAll("%2F", "/");
  history.replaceState(null, "", search ? `?${search}` : pickerTarget());
}

/** Drop the current history, so nothing keeps playing, drawing or exporting behind the picker. */
function unload() {
  setPlaying(false);
  exportUi.leave("Export cancelled because you left this history.");
  if (el.help.open) el.help.close();
  st.data = null;
  st.commits = [];
  st.graph = null;
  st.web = null;
  st.rings = [];
  st.webScene = createWebScene();
  setHoverCommit(-1);
  st.history = null;
  st.files = new Map();
  st.applied = 0;
  st.pos = 0;
  st.hidden.clear();
  st.authors = new Map();
  st.scene = createScene();
  applyTheme();
  st.hover = null;
  st.bars = [];
  showTitle("");
  el.legend.replaceChildren();
  el.msg.textContent = "";
  el.meta.replaceChildren();
  el.counter.textContent = "";
  el.curdate.textContent = "";
  exportUi.refresh();
}

/** Nothing takes the place of the history: its last picture must not stay either. */
function leaveViewer() {
  unload();
  setViewerHidden(true);
}

async function loadFromUrl(token) {
  let url;
  try {
    url = resolveDataUrl(location.search, location.href);
  } catch (e) {
    if (st.data) leaveViewer();
    showError(e.message);
    return;
  }
  try {
    const res = await request(url, { cache: "no-cache", credentials: "same-origin" }); // not a secret
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
    const text = await res.text();
    if (token !== nav.token) return; // the user went elsewhere meanwhile
    load(parseData(text));
  } catch (e) {
    if (token !== nav.token) return;
    if (st.data) leaveViewer(); // not the picture of one repository under the address of another
    reportLoadFailure(`Could not load ${url}`, e);
    nextRepoSoon();
  }
}

async function loadFromFile(file) {
  if (!file) return;
  nav.token++; // a dropped file wins over a URL that is still loading
  hideNotice();
  try {
    load(parseData(await file.text()));
    // The address of the repository from before would bring that one back on a reload.
    if (new URLSearchParams(location.search).has("data")) history.pushState(null, "", pickerTarget());
  } catch (e) {
    reportLoadFailure(`Could not load ${file.name}`, e);
  }
}

// ---------- repository picker and navigation ----------
//
// Without ?data= the page shows the repositories listed in data/index.json
// (written by the extract service). Choosing one pushes ?data=data/<name>.json,
// so Back returns to the list and the link can be shared. With no index (404)
// or an empty one, the bundled sample is shown as before.

const request = signedInFetch((url, init) => fetch(url, init));
const sources = [localIndexSource({ fetch: request }), fetchedSource({ fetch: request })];
const nav = {
  token: 0, // bumped on every navigation; stale loads compare and give up
  index: null, // promise of {items, failures}, fetched once per page load
  hasIndex: false, // the index has at least one repository: show the Repos button
};

/** Failures other than "there is no index", which is normal in local development. */
const brokenSources = (r) => r.failures.filter((f) => !(f.error instanceof IndexMissing));

function getIndex() {
  nav.index ??= collectSources(sources).then((r) => {
    nav.hasIndex = r.items.length > 0;
    // Logged once here; the landing view also shows them on the page.
    for (const f of brokenSources(r)) console.warn(`Repository list from ${f.source.label} is unavailable:`, f.error);
    return r;
  });
  return nav.index;
}

function showNotice(text) {
  el.noticeText.textContent = text;
  el.notice.hidden = false;
}

function hideNotice() {
  el.notice.hidden = true;
}

/** Is there anything to do on the start page? */
const canPick = () => nav.hasIndex || fetchUi.available;

function setViewerHidden(hidden) {
  for (const e of [el.view, el.info, el.legendPanel, el.controls]) e.hidden = hidden;
  const server = st.data?.server;
  el.views.hidden = hidden || !!server;
  el.daysField.hidden = hidden || !server;
  if (!server) return;
  el.days.value = String(server.days);
  el.mirrors.checked = server.mirrors;
}

function showViewer() {
  const fromPicker = picker.visible;
  picker.hide();
  setViewerHidden(false);
  el.reposBtn.hidden = !canPick();
  if (fromPicker) el.play.focus();
}

function showPicker(items) {
  unload();
  hideNotice();
  setViewerHidden(true);
  el.reposBtn.hidden = true;
  picker.show(items);
  serverUi.show();
  fetchUi.focus();
}

/** Show whatever the current URL asks for. Called at start, on Back/Forward and after pushState. */
async function route() {
  const token = ++nav.token;
  clearError();
  hideNotice();
  if (new URLSearchParams(location.search).has("data")) {
    if (picker.visible) unload();
    else {
      // Another history replaces this one: stop playback and any export first.
      setPlaying(false);
      exportUi.leave("Export cancelled because you left this history.");
    }
    showViewer();
    if (!st.data) el.msg.textContent = "Loading…";
    Promise.all([getIndex(), fetchUi.ready]).then(() => {
      el.reposBtn.hidden = picker.visible || !canPick();
    });
    return loadFromUrl(token);
  }
  const [r] = await Promise.all([getIndex(), fetchUi.ready]);
  if (token !== nav.token) return;
  const kind = landing(r);
  if (kind === "sample" && !fetchUi.available) {
    showViewer();
    showNotice("No repositories have been generated on this server yet (data/index.json is missing or empty), so this is the bundled sample.");
    return loadFromUrl(token);
  }
  showPicker(r.items);
  const broken = brokenSources(r);
  if (broken.length) reportLoadFailure(`Could not load the repository list from ${broken[0].source.label}`, broken[0].error);
}

function navigate(search) {
  history.pushState(null, "", search);
  route();
}

const fetchUi = initFetch({
  fetch: request,
  onReady: (key) => {
    nav.index = null; // the list has a new entry
    // The user may have opened something else meanwhile; it is in the list then.
    if (picker.visible) navigate(fetchedSearch(key));
  },
});
const serverUi = initServer({
  load: () => fetchServer({ fetch: request }),
  onOpen: (days) => navigate(serverSearch(days)),
});
const picker = initPicker({
  onOpen: (item) => navigate(item.search),
  onPlayAll: (item, query) => navigate(searchFor(item, "", query)),
});

// ---------- play all ----------
//
// ?playall=<filter> next to ?data= goes on to the next matching repository when one ends.
// It lives in the URL, so a screen on the wall can be pointed at it.

async function nextRepo() {
  const token = nav.token;
  const query = new URLSearchParams(location.search).get("playall");
  if (query === null || st.exporting) return;
  nav.index = null; // a playlist runs for days; pick up repositories that are new
  const found = await getIndex();
  if (token !== nav.token) return;
  const next = nextInPlaylist(playlist(found.items, query), location.search);
  if (!next) {
    // A list that can't be read now may be there again in a moment.
    if (found.items.length === 0 || brokenSources(found).length > 0) nextRepoSoon();
    return;
  }
  // Replaced, not pushed: Back leaves the playlist.
  history.replaceState(null, "", searchFor(next, location.search));
  route();
}

/** Go on to the next repository in a moment, unless the user does something first. */
function nextRepoSoon() {
  if (!new URLSearchParams(location.search).has("playall")) return;
  const token = nav.token;
  setTimeout(() => {
    const idle = token === nav.token && !st.playing && (!st.data || st.applied >= st.commits.length);
    if (idle && !document.querySelector("dialog[open]")) nextRepo();
  }, NEXT_AFTER_MS);
}

/** This page without query or hash, as a same-origin path that pushState cannot misread. */
function pickerTarget() {
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  // A path such as "//host/x" would be read as a protocol-relative URL on
  // another origin; "/./" keeps the same path and origin.
  return u.pathname.startsWith("//") ? `/.${u.pathname}` : u.pathname;
}

el.reposBtn.addEventListener("click", () => navigate(pickerTarget()));
/** Follow a link inside this page. The browser handles new-tab and new-window clicks on it. */
function onPlainClick(link, go) {
  link.addEventListener("click", (e) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go();
  });
}
onPlainClick(el.home, () => {
  // Nothing to go back to on the start page itself, and no second entry in the browser's history.
  if (!picker.visible) navigate(pickerTarget());
});
onPlainClick(el.pickerSample, () => navigate("?data=sample.json"));
el.noticeClose.addEventListener("click", hideNotice);
window.addEventListener("popstate", () => route());

// ---------- model / scene sync ----------

/** Move the model to `n` applied commits, animating effects for forward steps. */
function goTo(n) {
  if (st.mode === "web") {
    if (showCommits(st.webScene, st.web, st.commits, n, { hidden: st.hidden, effects: !st.reduced })) st.infoDirty = true;
    st.applied = st.webScene.shown;
    return;
  }
  // st carries the view fields {files, applied, scene} itself.
  if (moveView(st, st.history, n, { hidden: st.hidden, effects: !st.reduced })) st.infoDirty = true;
}

function seek(n) {
  if (!st.data) return;
  st.pos = Math.max(0, Math.min(st.commits.length, n));
  goTo(st.pos);
}

function setPlaying(on) {
  if (!st.data) on = false;
  if (on && st.applied >= st.commits.length) seek(0); // replay from the start
  st.playing = on;
  el.play.textContent = on ? "Pause" : "Play";
  el.play.setAttribute("aria-pressed", String(on));
  // Announce the commit only when paused, so screen readers are not flooded during playback.
  el.info.setAttribute("aria-live", on ? "off" : "polite");
}

function setSpeed(v) {
  st.speed = v;
  el.speed.value = String(v);
}

// ---------- UI text ----------

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The second number next to the commit count: files, or branches so far. */
function whatElse() {
  if (st.data.server) return plural(reposShown(st.scene), "repository", "repositories");
  if (st.mode === "galaxy") return plural(st.files.size, "file");
  let n = 0;
  for (const s of st.web.spans) if (s.first < st.applied) n++;
  return plural(n, "branch", "branches");
}

/** The date, with the hour when the whole picture covers only a few days. */
const timeText = (t) => (st.data.server ? `${formatMoment(t)} UTC` : formatDate(t));

function describeCommit(c) {
  const parts = [`${formatMoment(c.t)} UTC`];
  if (c.where) parts.push(c.where);
  if (st.mode === "web") parts.push(st.graph.branches[c.b].name);
  const n = st.mode === "web" || c.where ? c.n : (c.n ?? c.changes.length);
  if (n !== undefined) parts.push(plural(n, "file changed", "files changed"));
  return parts.join(" · ");
}

function updateInfo() {
  st.infoDirty = false;
  const commits = st.commits;
  const truncated = st.data.truncated ? " (most recent only)" : "";
  el.counter.textContent = `${st.applied} / ${commits.length} commits${truncated}, ${whatElse()}`;
  const c = commits[st.applied - 1];
  if (!c) {
    el.msg.textContent = commits.length ? "Before the first commit" : "This history has no commits";
    el.meta.replaceChildren();
    el.curdate.textContent = commits.length ? timeText(commits[0].t) : "";
    return;
  }
  el.msg.textContent = c.msg || "(no message)";
  const a = st.authors.get(c.a);
  const chip = document.createElement("span");
  chip.className = "chip";
  chip.textContent = a.initials;
  chip.style.background = a.color;
  chip.style.color = a.ink;
  const name = document.createElement("span");
  name.textContent = ` ${a.name} · ${describeCommit(c)}`;
  el.meta.replaceChildren(chip, name);
  el.curdate.textContent = timeText(c.t);
  if (document.activeElement !== el.date) el.date.value = formatDate(c.t);
}

function buildLegend() {
  const items = [...st.authors].filter(([, a]) => a.count > 0).sort((x, y) => y[1].count - x[1].count || x[0] - y[0]);
  el.legend.replaceChildren(
    ...items.map(([id, a]) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.id = String(id);
      b.setAttribute("aria-pressed", String(!st.hidden.has(id)));
      b.title = "Click to show or hide this author";
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = a.initials;
      chip.style.background = a.color;
      chip.style.color = a.ink;
      const label = document.createElement("span");
      label.className = "name";
      label.textContent = a.name;
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = String(a.count);
      b.append(chip, label, count);
      li.append(b);
      return li;
    }),
  );
}

function updateBars() {
  const w = el.timeline.clientWidth || 300;
  st.bars = density(st.commits, Math.max(10, Math.floor(w / 3)), st.hidden.size ? (c) => !st.hidden.has(c.a) : null);
}

// ---------- theme ----------

function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  const v = (k) => cs.getPropertyValue(k).trim();
  st.palette = { bg: v("--sky"), panel: v("--panel"), edge: v("--border-control"), text: v("--text"), textDim: v("--text-muted"), accent: v("--primary"), silk: v("--silk"), thread: v("--thread"), main: v("--main"), veil: v("--veil") };
}

/** The page follows the system's theme, except that a galaxy needs a dark sky. */
function applyTheme() {
  const dark = darkQuery.matches || (st.data !== null && st.mode === "galaxy");
  document.documentElement.dataset.theme = dark ? "night-shift" : "night-shift-light";
  readPalette();
  if (dark === st.dark) return;
  st.dark = dark;
  if (st.data) colorAuthors();
}

darkQuery.addEventListener("change", () => {
  applyTheme();
  if (!st.data) return;
  buildLegend();
  st.infoDirty = true;
});

// The canvases do not redraw by themselves once the font has loaded.
document.fonts?.ready.then(() => { st.drawn = ""; });

motionQuery.addEventListener("change", (e) => {
  st.reduced = e.matches;
  if (st.reduced) settle(st.scene);
});

// ---------- canvas sizing ----------

function sizeCanvas(c) {
  st.drawn = ""; // resizing clears a canvas
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(c.clientWidth * dpr));
  const h = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
}

const resized = new ResizeObserver(() => {
  sizeCanvas(el.view);
  sizeCanvas(el.timeline);
  if (st.data) updateBars();
});
// The canvases change size without the page doing so, for example when the controls appear.
for (const e of [document.body, el.view, el.timeline]) resized.observe(e);
// After a reset of the graphics card every canvas is empty, also the painter's own.
for (const e of [el.view, el.timeline]) {
  e.addEventListener("contextrestored", () => {
    st.painter = createPainter(makeCanvas);
    st.drawn = "";
  });
}

/** Pixels on the right that the authors panel covers; on narrow screens it sits below. */
const coveredRight = (w) => (w > 900 ? el.legendPanel.offsetWidth || 0 : 0);

/** The camera that shows everything. */
function fittedCam() {
  const w = el.view.clientWidth || 300;
  const h = el.view.clientHeight || 300;
  if (st.mode !== "web" || !st.web) return fitGalaxy(st.scene, w, h, coveredRight(w), w > 900 ? 0 : (el.info.offsetHeight || 0) + 8);
  return fitWeb(st.web, st.applied, w, h, coveredRight(w));
}

function fitNow() {
  st.cam = fittedCam();
}

// ---------- main loop ----------

let last = performance.now();
let lastFrameError = "";
function frame(now) {
  // Schedule the next frame first, so one exception can never stop the loop.
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  try {
    render(dt);
    lastFrameError = "";
  } catch (e) {
    const msg = e?.message || String(e);
    if (msg !== lastFrameError) {
      lastFrameError = msg;
      setPlaying(false);
      showError(`The viewer hit an error and paused: ${msg}`);
    }
  }
}

/** A string that changes with the web's picture, or "" while something moves. */
function stillPicture(w, h) {
  const s = st.webScene;
  if (st.mode !== "web" || st.playing || s.births.size > 0) return "";
  for (const a of s.avatars.values()) if (a.alpha < 1 || s.time - a.last < 1) return "";
  const c = st.cam;
  return [w, h, el.view.width, el.timeline.width, el.timeline.clientHeight, c.x.toFixed(3), c.y.toFixed(3), c.scale.toFixed(5), st.applied, st.hoverCommit, st.dark, st.bars.length, [...st.hidden], st.data.generated, st.data.repo].join("|");
}

function render(dt) {
  if (st.data && !st.exporting) {
    const total = st.commits.length;
    if (st.playing) {
      st.pos = advance(st.pos, dt, st.speed, total);
      goTo(st.pos);
      if (st.pos >= total) {
        setPlaying(false);
        nextRepoSoon();
      }
    }
    if (st.mode === "web") stepWeb(st.webScene, st.web, dt, st.reduced);
    else if (st.reduced) {
      st.scene.time += dt; // authors still leave after a while
      settle(st.scene, 0);
    } else step(st.scene, dt);
    const w = el.view.clientWidth;
    const h = el.view.clientHeight;
    if (st.autoFit) {
      st.cam = followCam(st.cam, fittedCam(), dt, st.reduced, st.mode === "web" ? FOLLOW_RATE : GALAXY_FOLLOW);
    }
    if (st.infoDirty) updateInfo();
    const picture = stillPicture(w, h);
    if (picture !== "" && picture === st.drawn) return;
    st.drawn = picture;
    const ctx = el.view.getContext("2d");
    const common = { w, h, dpr: el.view.width / Math.max(1, w), cam: st.cam, palette: st.palette, dark: st.dark, authors: st.authors, hidden: st.hidden };
    if (st.mode === "web") {
      drawWeb(ctx, { ...common, web: st.web, scene: st.webScene, commits: st.commits, branches: st.graph.branches, rings: st.rings, hover: st.hoverCommit < st.applied ? st.hoverCommit : -1 });
    } else {
      const c = st.commits[st.applied - 1];
      const hover = st.hover && st.hover.target === 1 ? st.hover : null;
      drawGalaxy(ctx, { ...common, scene: st.scene, hover, right: coveredRight(w), date: w > 900 && c ? timeText(c.t) : "" }, st.painter);
    }
    const commits = st.commits;
    let frac = 0;
    if (st.applied > 0 && commits.length) {
      const t0 = commits[0].t;
      const span = commits[commits.length - 1].t - t0;
      frac = span > 0 ? (commits[st.applied - 1].t - t0) / span : 1;
    }
    const tw = el.timeline.clientWidth;
    drawTimeline(el.timeline.getContext("2d"), {
      w: tw,
      h: el.timeline.clientHeight,
      dpr: el.timeline.width / Math.max(1, tw),
      bars: st.bars,
      frac,
      palette: st.palette,
    });
  }
}

// ---------- controls ----------

el.play.addEventListener("click", () => setPlaying(!st.playing));
el.back.addEventListener("click", () => stepBy(-1));
el.fwd.addEventListener("click", () => stepBy(1));
el.speed.replaceChildren(
  ...SPEEDS.map((s) => {
    const o = document.createElement("option");
    o.value = String(s);
    o.textContent = `${s} commits/s`;
    return o;
  }),
);
setSpeed(DEFAULT_SPEED);
el.speed.addEventListener("change", () => setSpeed(Number(el.speed.value)));
el.date.addEventListener("change", () => {
  if (!st.data) return;
  const t = parseDate(el.date.value);
  if (Number.isNaN(t)) return;
  seek(countAtTime(st.commits, t + 86399)); // end of that UTC day
});
el.viewWeb.addEventListener("click", () => switchView("web"));
el.viewGalaxy.addEventListener("click", () => switchView("galaxy"));
fillDays(el.days);
function reshowServer() {
  const server = st.data?.server;
  if (!server) return;
  exportUi.leave("Export cancelled because you changed what is shown.");
  // Replaced, not pushed: Back leaves the server instead of going through the days.
  history.replaceState(null, "", serverSearch(Number(el.days.value), el.mirrors.checked));
  load(server.doc);
}
for (const e of [el.days, el.mirrors]) e.addEventListener("change", reshowServer);
el.fit.addEventListener("click", () => {
  st.autoFit = true;
});
el.file.addEventListener("change", () => {
  loadFromFile(el.file.files[0]);
  el.file.value = "";
});
el.errorClose.addEventListener("click", clearError);
el.helpBtn.addEventListener("click", () => el.help.showModal());
el.helpClose.addEventListener("click", () => el.help.close());

el.legend.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-id]");
  if (!b) return;
  const id = Number(b.dataset.id);
  if (st.hidden.has(id)) st.hidden.delete(id);
  else {
    st.hidden.add(id);
    dropAuthor(st.scene, id);
    st.webScene.avatars.delete(id);
  }
  b.setAttribute("aria-pressed", String(!st.hidden.has(id)));
  updateBars();
});

function stepBy(d) {
  if (!st.data) return;
  setPlaying(false);
  seek(st.applied + d);
}

// Timeline scrubbing.
function scrubAt(clientX) {
  const commits = st.commits;
  if (!commits.length) return;
  const r = el.timeline.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  if (frac <= 0) return seek(0);
  const t0 = commits[0].t;
  seek(countAtTime(commits, t0 + frac * (commits[commits.length - 1].t - t0)));
}
el.timeline.addEventListener("pointerdown", (e) => {
  if (!st.data) return;
  el.timeline.setPointerCapture(e.pointerId);
  scrubAt(e.clientX);
});
el.timeline.addEventListener("pointermove", (e) => {
  if (st.data && el.timeline.hasPointerCapture(e.pointerId)) scrubAt(e.clientX);
});

// Keyboard.
window.addEventListener("keydown", (e) => {
  if (!st.data || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || document.querySelector("dialog[open]")) return;
  const total = st.commits.length;
  const big = Math.max(1, Math.round(total / 10));
  const i = SPEEDS.indexOf(st.speed);
  const zoomCenter = (f) => {
    st.autoFit = false;
    st.cam = zoomAt(st.cam, el.view.clientWidth / 2, el.view.clientHeight / 2, el.view.clientWidth, el.view.clientHeight, f);
  };
  const keys = {
    " ": () => setPlaying(!st.playing),
    ArrowLeft: () => stepBy(e.shiftKey ? -big : -1),
    ArrowRight: () => stepBy(e.shiftKey ? big : 1),
    ArrowUp: () => setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, i + 1)]),
    ArrowDown: () => setSpeed(SPEEDS[Math.max(0, i - 1)]),
    Home: () => stepBy(-total),
    End: () => stepBy(total),
    f: () => (st.autoFit = true),
    n: () => nextRepo(),
    v: () => switchView(st.mode === "web" ? "galaxy" : "web"),
    "+": () => zoomCenter(1.25),
    "=": () => zoomCenter(1.25),
    "-": () => zoomCenter(0.8),
    "?": () => el.help.showModal(),
  };
  const fn = keys[e.key];
  if (fn) {
    e.preventDefault();
    if (e.key === " " && tag === "BUTTON") e.target.blur();
    fn();
  }
});

// Pan, pinch and wheel zoom on the main canvas.
const pointers = new Map();
let pinch = null;
let press = null; // {x, y} of a press that may still become a click
const CLICK_SLOP = 5; // pixels a click may wander
el.view.addEventListener("pointerdown", (e) => {
  el.view.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  pinch = null;
  press = pointers.size === 1 ? { x: e.clientX, y: e.clientY } : null;
});
function endPointer(e) {
  pointers.delete(e.pointerId);
  pinch = null;
}
el.view.addEventListener("pointerup", (e) => {
  endPointer(e);
  if (!press || !st.data) return;
  press = null;
  const rect = el.view.getBoundingClientRect();
  updateHover(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height, e.pointerType === "mouse" ? 14 : 24);
  if (st.hoverCommit < 0) return;
  setPlaying(false);
  seek(st.hoverCommit + 1);
});
el.view.addEventListener("pointercancel", endPointer);
el.view.addEventListener("pointerleave", () => {
  st.hover = null;
  setHoverCommit(-1);
});
el.view.addEventListener("pointermove", (e) => {
  const rect = el.view.getBoundingClientRect();
  const w = rect.width;
  const h = rect.height;
  const prev = pointers.get(e.pointerId);
  if (!prev) {
    if (e.pointerType === "mouse") updateHover(e.clientX - rect.left, e.clientY - rect.top, w, h);
    return;
  }
  const cur = { x: e.clientX, y: e.clientY };
  if (press && Math.hypot(cur.x - press.x, cur.y - press.y) <= CLICK_SLOP) return;
  press = null;
  pointers.set(e.pointerId, cur);
  setHoverCommit(-1);
  st.autoFit = false;
  if (pointers.size === 1) {
    st.cam = panBy(st.cam, cur.x - prev.x, cur.y - prev.y);
    return;
  }
  const [a, b] = [...pointers.values()];
  const mid = { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
  const dist = Math.hypot(a.x - b.x, a.y - b.y);
  if (pinch && pinch.dist > 0) {
    st.cam = zoomAt(st.cam, mid.x, mid.y, w, h, dist / pinch.dist);
    st.cam = panBy(st.cam, mid.x - pinch.mid.x, mid.y - pinch.mid.y);
  }
  pinch = { mid, dist };
});
el.view.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const rect = el.view.getBoundingClientRect();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    st.autoFit = false;
    st.cam = zoomAt(st.cam, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height, Math.exp(-dy * 0.0015));
  },
  { passive: false },
);

/** Highlight a commit and its branch, and show the card with its details. */
function setHoverCommit(i, sx = 0, sy = 0, w = 0, h = 0) {
  st.hoverCommit = i;
  el.tip.hidden = i < 0;
  if (i < 0) return;
  const c = st.commits[i];
  el.tipMsg.textContent = c.msg || "(no message)";
  el.tipMeta.textContent = `${st.authors.get(c.a).name} · ${describeCommit(c)}`;
  // Beside the pointer, on whichever side has room.
  el.tip.style.left = `${Math.max(8, sx + 16 + el.tip.offsetWidth > w ? sx - 16 - el.tip.offsetWidth : sx + 16)}px`;
  el.tip.style.top = `${Math.max(8, Math.min(h - el.tip.offsetHeight - 8, sy + 12))}px`;
}

function updateHover(sx, sy, w, h, reach = 14) {
  if (!st.data) return;
  const p = screenToWorld(st.cam, sx, sy, w, h);
  if (st.mode === "web") {
    setHoverCommit(nearestCommit(st.web, st.applied, p.x, p.y, reach / st.cam.scale), sx, sy, w, h);
    return;
  }
  st.hover = starAt(st.scene, p.x, p.y, 10 / st.cam.scale);
}

// Drag and drop a JSON file anywhere on the page.
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth++;
  el.drop.hidden = false;
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.drop.hidden = true;
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.drop.hidden = true;
  loadFromFile(e.dataTransfer?.files?.[0]);
});

// ---------- start ----------

const exportUi = initExport(st, { pause: () => setPlaying(false) });
el.boot.hidden = true;
applyTheme();
sizeCanvas(el.view);
sizeCanvas(el.timeline);
requestAnimationFrame(frame);
route();
