// Smoke tests for app.js routing between the repository picker and the viewer,
// with a tiny stub DOM, history and fetch (no browser, no packages). Each test
// imports a fresh copy of app.js against a fresh stub page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SAMPLE = read("sample.json");
const repoJson = (name) => JSON.stringify({ ...JSON.parse(SAMPLE), repo: name });
const entry = (name, last, commits = 5) => ({ name, commits, first: "2020-01-01T00:00:00Z", last, generated: "2024-06-01T12:00:00Z" });
const ORIGIN = "https://viz.example.test";

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await tick();
};

let doc;

class El {
  constructor(id, tag = "div") {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.listeners = {};
    this.attrs = {};
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.value = "";
    this.checked = false;
    this.title = "";
    this.open = false;
    this.files = [];
    this.options = {};
    this.clientWidth = 800;
    this.clientHeight = 600;
    this.width = 800;
    this.height = 600;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener() {}
  dispatch(type, props = {}) {
    const e = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...props };
    for (const fn of this.listeners[type] ?? []) fn(e);
    return e;
  }
  click() {
    if (!this.disabled) return this.dispatch("click");
  }
  focus() {
    doc.activeElement = this;
  }
  blur() {}
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  replaceChildren(...c) {
    this.children = c;
  }
  append(...c) {
    this.children.push(...c);
  }
  remove() {}
  scrollIntoView() {}
  showModal() {
    this.open = true;
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }
  querySelector(sel) {
    const v = /value="([^"]+)"/.exec(sel)[1];
    return (this.options[v] ??= { textContent: "" });
  }
  getContext() {
    return new Proxy({ measureText: (s) => ({ width: String(s).length * 7 }), createRadialGradient: () => ({ addColorStop() {} }) }, { get: (t, k) => (k in t ? t[k] : () => {}), set: () => true });
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }
  setPointerCapture() {}
  hasPointerCapture() {
    return false;
  }
}

const text = (e) => (typeof e === "string" ? e : [e.textContent, ...e.children.map(text)].join(""));

/** Install a stub page, history and fetch. `files` maps a path to a body or an HTTP status. */
function stubPage({ path = "/", search = "", files = {}, codecs = false }) {
  const els = new Map();
  for (const m of read("index.html").matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) els.set(m[2], new El(m[2], m[1]));
  for (const m of read("index.html").matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*\shidden[\s>]/g)) els.get(m[2]).hidden = true;
  els.get("x-res").value = "720";
  els.get("x-fps").value = "30";
  els.get("x-range").value = "all";
  els.get("x-hud").checked = true;
  els.get("picker-sort").value = "last";

  doc = {
    activeElement: null,
    title: "",
    documentElement: { dataset: {} },
    body: { append() {} },
    getElementById: (id) => els.get(id) ?? null,
    createElement: (tag) => new El("", tag),
    querySelector: (sel) => (sel === "dialog[open]" ? [...els.values()].find((e) => e.tagName === "DIALOG" && e.open) ?? null : null),
  };
  globalThis.document = doc;

  const winListeners = {};
  globalThis.window = {
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (t, fn) => (winListeners[t] ??= []).push(fn),
  };
  const fireWindow = (t, props = {}) => {
    for (const fn of winListeners[t] ?? []) fn({ type: t, preventDefault() {}, ...props });
  };

  // History with a real back stack; popstate fires asynchronously, as in browsers.
  const stack = [`${ORIGIN}${path}${search}`];
  let at = 0;
  globalThis.location = {};
  const setLoc = (href) => {
    const u = new URL(href);
    Object.assign(globalThis.location, { href: u.href, search: u.search, pathname: u.pathname, origin: u.origin });
  };
  setLoc(stack[0]);
  globalThis.history = {
    state: null,
    pushState(_s, _t, url) {
      // Like browsers: a URL on another origin (for example "//host/x") throws.
      const u = new URL(url, location.href);
      if (u.origin !== location.origin) throw new DOMException(`cannot push ${url}`, "SecurityError");
      const href = u.href;
      stack.splice(at + 1, Infinity, href);
      at++;
      setLoc(href);
    },
    replaceState(_s, _t, url) {
      stack[at] = new URL(url, location.href).href;
      setLoc(stack[at]);
    },
    back() {
      if (at === 0) return;
      at--;
      setLoc(stack[at]);
      setTimeout(() => fireWindow("popstate"), 0);
    },
  };

  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  const fetched = [];
  globalThis.fetch = async (url) => {
    const path = new URL(url, location.href).pathname.slice(dir.length); // relative to the page's folder
    fetched.push(path);
    const f = files[path];
    if (f instanceof Error) throw f;
    if (f === undefined || typeof f === "number") {
      const status = f ?? 404;
      return { ok: false, status, statusText: status === 404 ? "Not Found" : "Error", text: async () => "" };
    }
    return { ok: true, status: 200, statusText: "OK", text: async () => f };
  };

  const frames = [];
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  globalThis.ResizeObserver = class {
    observe() {}
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });

  delete globalThis.VideoEncoder;
  delete globalThis.VideoFrame;
  const made = [];
  if (codecs) {
    globalThis.VideoEncoder = class {
      constructor({ output }) {
        this.output = output;
        this.state = "unconfigured";
        // A busy encoder: the queue stays full, so the export keeps waiting
        // (and yielding) after the first frame until it is cancelled.
        this.encodeQueueSize = globalThis.stubBusy ? 100 : 0;
        made.push(this);
      }
      static async isConfigSupported(cfg) {
        return { supported: true, config: cfg };
      }
      configure() {
        this.state = "configured";
      }
      encode(f, { keyFrame }) {
        const d = Uint8Array.from([0, 0, 0, 2, keyFrame ? 0x65 : 0x41, 0]);
        this.output({ type: keyFrame ? "key" : "delta", timestamp: f.timestamp, byteLength: 6, copyTo: (x) => x.set(d) }, keyFrame ? { decoderConfig: { description: Uint8Array.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0]) } } : undefined);
      }
      async flush() {}
      close() {
        this.state = "closed";
      }
    };
    globalThis.VideoFrame = class {
      constructor(_s, init) {
        this.timestamp = init.timestamp;
      }
      close() {}
    };
  }

  // Run one animation frame (the render loop), so a broken state would throw or show an error.
  const frame = () => {
    const fns = frames.splice(0);
    for (const fn of fns) fn(performance.now());
  };
  return { els, fetched, fireWindow, frame, made };
}

let n = 0;
async function boot(opts) {
  const page = stubPage(opts);
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(" ")); // the page also logs what it shows; keep test output clean
  try {
    await import(`../app.js?case=${++n}`);
    await settle();
  } finally {
    console.error = origError;
  }
  return { ...page, errors, $: (id) => page.els.get(id) };
}

const optionNames = (t) => t.$("picker-list").children.map((li) => li.children[0].textContent);
const visible = (t, id) => !t.$(id).hidden;

const INDEX = JSON.stringify([entry("old-repo", "2021-01-01T00:00:00Z"), entry("gitviz", "2024-05-01T00:00:00Z"), entry("alpha", "2023-01-01T00:00:00Z")]);
const FILES = {
  "data/index.json": INDEX,
  "data/gitviz.json": repoJson("gitviz"),
  "data/alpha.json": repoJson("alpha"),
  "data/old-repo.json": repoJson("old-repo"),
};

test("with an index and no ?data=, the picker lists repositories, newest first", async () => {
  const t = await boot({ files: FILES });
  assert.equal(visible(t, "picker"), true);
  assert.equal(visible(t, "controls"), false, "viewer controls are hidden");
  assert.deepEqual(optionNames(t), ["gitviz", "alpha", "old-repo"]);
  const meta = t.$("picker-list").children[0].children[1].textContent;
  assert.match(meta, /5 commits/);
  assert.match(meta, /2020-01-01 to 2024-05-01/);
  assert.match(meta, /generated 2024-06-01 12:00 UTC/);
  assert.equal(t.$("picker-list").children[0].getAttribute("role"), "option");
  assert.equal(doc.activeElement, t.$("picker-filter"), "focus moves to the filter");
  assert.equal(t.fetched.includes("sample.json"), false);
  assert.equal(visible(t, "repos-btn"), false, "no Repos button on the picker itself");
});

test("sort toggle switches to name order", async () => {
  const t = await boot({ files: FILES });
  t.$("picker-sort").value = "name";
  t.$("picker-sort").dispatch("change");
  assert.deepEqual(optionNames(t), ["alpha", "gitviz", "old-repo"]);
});

test("filter, arrow keys and Enter open the right repository and update the URL", async () => {
  const t = await boot({ files: FILES });
  const f = t.$("picker-filter");
  f.value = "O";
  f.dispatch("input");
  assert.deepEqual(optionNames(t), ["old-repo"], "filtered, case-insensitive");
  f.value = "";
  f.dispatch("input");
  const down = f.dispatch("keydown", { key: "ArrowDown" });
  assert.equal(down.defaultPrevented, true);
  assert.equal(f.getAttribute("aria-activedescendant"), t.$("picker-list").children[1].id);
  assert.equal(t.$("picker-list").children[1].getAttribute("aria-selected"), "true");
  f.dispatch("keydown", { key: "Enter" });
  await settle();
  assert.equal(location.search, "?data=data/alpha.json");
  assert.ok(t.fetched.includes("data/alpha.json"));
  assert.equal(visible(t, "picker"), false);
  assert.equal(visible(t, "controls"), true);
  assert.equal(text(t.$("repo")), "alpha");
  assert.equal(visible(t, "repos-btn"), true, "Repos button is shown in the viewer");
  assert.equal(doc.activeElement, t.$("play"), "focus moves into the viewer");
});

test("clicking an option opens it", async () => {
  const t = await boot({ files: FILES });
  t.$("picker-list").children[2].click();
  await settle();
  assert.equal(location.search, "?data=data/old-repo.json");
  assert.equal(text(t.$("repo")), "old-repo");
});

test("Back returns to the picker; Repos button does too", async () => {
  const t = await boot({ files: FILES });
  t.$("picker-list").children[0].click();
  await settle();
  assert.equal(text(t.$("repo")), "gitviz");
  assert.equal(t.$("play").getAttribute("aria-pressed"), "true", "playing");
  history.back();
  await settle();
  assert.equal(location.search, "");
  assert.equal(visible(t, "picker"), true);
  assert.equal(t.$("play").getAttribute("aria-pressed"), "false", "playback stopped");
  assert.equal(text(t.$("repo")), "", "viewer was unloaded");
  t.frame(); // the render loop copes with no data
  // Open again, then use the Repos button.
  t.$("picker-list").children[1].click();
  await settle();
  assert.equal(text(t.$("repo")), "alpha");
  t.$("repos-btn").click();
  await settle();
  assert.equal(location.search, "");
  assert.equal(visible(t, "picker"), true);
  assert.equal(doc.activeElement, t.$("picker-filter"));
  assert.equal(t.fetched.filter((p) => p === "data/index.json").length, 1, "the index is fetched once");
  t.frame();
  assert.equal(visible(t, "error"), false);
});

test("a shared ?data= link opens the viewer directly and still offers Repos", async () => {
  const t = await boot({ search: "?data=data/gitviz.json", files: FILES });
  assert.equal(visible(t, "picker"), false);
  assert.equal(text(t.$("repo")), "gitviz");
  assert.equal(visible(t, "repos-btn"), true);
  t.$("repos-btn").click();
  await settle();
  assert.equal(visible(t, "picker"), true);
  assert.deepEqual(optionNames(t), ["gitviz", "alpha", "old-repo"]);
});

test("the logo leads back to the start page, and leaves new-tab clicks to the browser", async () => {
  const t = await boot({ search: "?data=data/gitviz.json", files: FILES });
  assert.equal(t.$("home").dispatch("click", { button: 0, ctrlKey: true }).defaultPrevented, false);
  await settle();
  assert.equal(visible(t, "picker"), false);
  assert.equal(t.$("home").dispatch("click", { button: 0 }).defaultPrevented, true);
  await settle();
  assert.equal(visible(t, "picker"), true);
  assert.equal(location.search, "");
  const entries = history.length;
  t.$("home").dispatch("click", { button: 0 });
  await settle();
  assert.equal(history.length, entries, "no second entry for the start page");
  history.back();
  await settle();
  assert.equal(text(t.$("repo")), "gitviz", "Back opens the repository again");
});

test("a 404 index falls back to the sample with a notice and no Repos button", async () => {
  const t = await boot({ files: { "sample.json": SAMPLE } });
  assert.ok(t.fetched.includes("data/index.json"));
  assert.ok(t.fetched.includes("sample.json"));
  assert.equal(visible(t, "picker"), false);
  assert.equal(visible(t, "notice"), true);
  assert.match(t.$("notice-text").textContent, /sample/i);
  assert.equal(visible(t, "repos-btn"), false);
  assert.equal(visible(t, "error"), false);
  assert.equal(text(t.$("repo")), JSON.parse(SAMPLE).repo);
});

test("an empty index also falls back to the sample", async () => {
  const t = await boot({ files: { "data/index.json": "[]", "sample.json": SAMPLE } });
  assert.equal(visible(t, "notice"), true);
  assert.equal(text(t.$("repo")), JSON.parse(SAMPLE).repo);
});

test("a bad index shows the problems on the page, not the sample", async () => {
  const t = await boot({ files: { "data/index.json": JSON.stringify([entry("../etc/passwd", "2024-01-01T00:00:00Z")]), "sample.json": SAMPLE } });
  assert.equal(visible(t, "error"), true);
  assert.match(t.$("error-title").textContent, /repository list/);
  assert.match(text(t.$("error-list")), /not a safe repository name/);
  assert.equal(t.fetched.includes("sample.json"), false);
  assert.equal(t.fetched.some((p) => p.includes("passwd")), false);
  assert.equal(visible(t, "picker"), true, "the picker stays, with Open sample and Open JSON");
  assert.deepEqual(optionNames(t), []);
  assert.ok(t.errors.length > 0, "logged to the console too");
});

test("a network error or broken JSON in the index shows an error", async () => {
  for (const bad of [new TypeError("Failed to fetch"), "{not json", 500]) {
    const t = await boot({ files: { "data/index.json": bad, "sample.json": SAMPLE } });
    assert.equal(visible(t, "error"), true, String(bad));
    assert.match(t.$("error-title").textContent, /repository list/);
  }
});

test("Open sample from the picker loads the sample and updates the URL", async () => {
  const t = await boot({ files: { ...FILES, "sample.json": SAMPLE } });
  const e = t.$("picker-sample").dispatch("click", { button: 0 });
  assert.equal(e.defaultPrevented, true);
  await settle();
  assert.equal(location.search, "?data=sample.json");
  assert.equal(text(t.$("repo")), JSON.parse(SAMPLE).repo);
});

test("a local file can be opened from the picker", async () => {
  const t = await boot({ files: FILES });
  t.$("file").files = [{ name: "mine.json", text: async () => repoJson("mine") }];
  t.$("file").dispatch("change");
  await settle();
  assert.equal(visible(t, "picker"), false);
  assert.equal(text(t.$("repo")), "mine");
});

test("going back to the picker during an MP4 export cancels it cleanly", async () => {
  globalThis.stubBusy = true;
  const t = await boot({ files: FILES, codecs: true });
  t.$("picker-list").children[0].click();
  await settle();
  t.$("export-btn").click();
  assert.equal(t.$("export").open, true);
  t.$("x-start").click();
  await settle();
  assert.equal(t.made.length, 1, "the export started");
  assert.equal(t.$("x-cancel").hidden, false, "and is still running");
  history.back();
  await settle(30);
  assert.equal(visible(t, "picker"), true);
  assert.equal(t.$("export").open, false, "the dialog is closed");
  assert.equal(t.made[0].state, "closed", "the encoder is closed");
  assert.equal(t.$("x-status").textContent, "Export cancelled because you left this history.");
  // Open another repository: the live view draws again (st.exporting is not stuck).
  t.$("picker-list").children[1].click();
  await settle();
  assert.equal(text(t.$("repo")), "alpha");
  assert.equal(t.$("export-btn").disabled, false);
  assert.equal(t.$("play").getAttribute("aria-pressed"), "true");
  // A second export runs to the end with the next repository.
  globalThis.stubBusy = false;
  globalThis.URL.createObjectURL = () => "blob:x";
  globalThis.URL.revokeObjectURL = () => {};
  t.$("export-btn").click();
  assert.equal(t.$("export").open, true);
  t.$("x-pace").value = "100"; // a short video
  t.$("x-start").click();
  for (let i = 0; i < 200 && !/Export finished/.test(t.$("x-status").textContent); i++) await tick();
  assert.match(t.$("x-status").textContent, /^Export finished: alpha-history\.mp4/);
  assert.equal(t.made.length, 2);
  assert.equal(t.made[1].state, "closed");
});

test("a slow load that finishes after going back does not replace the picker", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const t = await boot({ files: FILES });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await realFetch(url, init);
    await gate;
    return res;
  };
  t.$("picker-list").children[0].click();
  await settle();
  history.back();
  await settle();
  release();
  await settle();
  assert.equal(visible(t, "picker"), true);
  assert.equal(text(t.$("repo")), "");
});

test("Enter while an input method is composing does not open a repository", async () => {
  const t = await boot({ files: FILES });
  const f = t.$("picker-filter");
  f.dispatch("keydown", { key: "Enter", isComposing: true });
  f.dispatch("keydown", { key: "Enter", keyCode: 229 });
  await settle();
  assert.equal(location.search, "");
  assert.equal(visible(t, "picker"), true);
  f.dispatch("keydown", { key: "Enter" });
  await settle();
  assert.equal(location.search, "?data=data/gitviz.json");
});

test("Repos works when the page path starts with //", async () => {
  const t = await boot({ path: "//evil.example/gitviz/", search: "?data=data/gitviz.json", files: FILES });
  assert.equal(text(t.$("repo")), "gitviz");
  t.$("repos-btn").click();
  await settle();
  assert.equal(location.origin, ORIGIN);
  assert.equal(location.pathname, "//evil.example/gitviz/");
  assert.equal(location.search, "");
  assert.equal(visible(t, "picker"), true);
});

test("Open sample with a modifier key or another button is left to the browser", async () => {
  const t = await boot({ files: { ...FILES, "sample.json": SAMPLE } });
  for (const props of [{ button: 0, ctrlKey: true }, { button: 0, metaKey: true }, { button: 0, shiftKey: true }, { button: 0, altKey: true }, { button: 1 }]) {
    const e = t.$("picker-sample").dispatch("click", props);
    assert.equal(e.defaultPrevented, false, JSON.stringify(props));
  }
  await settle();
  assert.equal(location.search, "");
  assert.equal(visible(t, "picker"), true);
});

// ---------- opening a repository by URL ----------

const KEY = "github.com-a-b-0123456789";
const withApi = (extra = {}) => ({ "api/config": JSON.stringify({ hosts: ["github.com"] }), [`fetched/${KEY}.json`]: repoJson("a/b"), "sample.json": SAMPLE, ...extra });
const until = async (check) => {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check());
};

test("without the API the URL form stays hidden", async () => {
  const t = await boot({ files: FILES });
  assert.equal(visible(t, "fetch-form"), false);
});

test("with the API an empty server shows the start page instead of the sample", async () => {
  const t = await boot({ files: withApi() });
  assert.equal(visible(t, "picker"), true);
  assert.equal(visible(t, "fetch-form"), true);
  assert.equal(doc.activeElement, t.$("fetch-url"));
  assert.match(text(t.$("fetch-hosts")), /github\.com/);
});

test("a pasted URL is followed until its web opens", async () => {
  const job = (state) => JSON.stringify({ key: KEY, url: "", state, percent: null, error: null });
  const files = withApi({ "api/fetch": job("queued"), [`api/fetch/${KEY}`]: job("ready") });
  const t = await boot({ files });
  t.$("fetch-url").value = "https://github.com/a/b";
  assert.equal(t.$("fetch-form").dispatch("submit").defaultPrevented, true);
  await until(() => text(t.$("repo")) === "a/b");
  assert.equal(location.search, `?data=fetched/${KEY}.json`);
  assert.equal(visible(t, "picker"), false);
  assert.equal(visible(t, "repos-btn"), true, "there is a way back to the form");
});

test("a failed job says why and lets the user try again", async () => {
  const files = withApi({ "api/fetch": JSON.stringify({ key: KEY, state: "failed", percent: null, error: "It is private." }) });
  const t = await boot({ files });
  t.$("fetch-form").dispatch("submit");
  await until(() => t.$("fetch-status").textContent === "It is private.");
  await settle();
  assert.equal(t.$("fetch-go").disabled, false);
  assert.equal(visible(t, "picker"), true);
});

test("switching views keeps the moment in time and the link", async () => {
  const t = await boot({ search: "?data=sample.json", files: { "sample.json": SAMPLE } });
  assert.equal(t.$("view-galaxy").getAttribute("aria-pressed"), "true");
  assert.equal(document.documentElement.dataset.theme, "night-shift", "a galaxy needs a dark sky");
  t.fireWindow("keydown", { key: "End", target: t.$("play") });
  t.frame();
  assert.match(t.$("counter").textContent, /^41 \/ 41 commits, \d+ files$/);
  t.$("view-web").click();
  t.frame();
  assert.match(t.$("counter").textContent, /^41 \/ 41 commits, 8 branches$/);
  assert.equal(location.search, "?data=sample.json&view=web");
  assert.equal(document.documentElement.dataset.theme, "night-shift-light");
  t.$("view-galaxy").click();
  t.frame();
  assert.equal(location.search, "?data=sample.json");
  assert.equal(visible(t, "error"), false);
});

test("Play all goes on to the next repository when one ends, and N skips to it", async (ctx) => {
  const files = { ...FILES, "data/index.json": JSON.stringify([{ ...entry("us.new", "2024-05-01T00:00:00Z"), title: "us/new" }, { ...entry("us.old", "2023-01-01T00:00:00Z"), title: "us/old" }, entry("other", "2025-01-01T00:00:00Z")]) };
  for (const n of ["us.new", "us.old", "other"]) files[`data/${n}.json`] = repoJson(n);
  const t = await boot({ files });
  assert.deepEqual(optionNames(t), ["other", "us/new", "us/old"]);
  assert.equal(visible(t, "picker-play-all"), true);
  t.$("picker-filter").value = "us/";
  t.$("picker-filter").dispatch("input");
  t.$("picker-play-all").click();
  await settle();
  assert.equal(text(t.$("repo")), "us.new");
  assert.equal(new URLSearchParams(location.search).get("playall"), "us/");

  // Play to the end with a clock that runs fast.
  const [now, realTimeout] = [performance.now.bind(performance), globalThis.setTimeout];
  let skipped = 0;
  performance.now = () => now() + (skipped += 100);
  let next;
  globalThis.setTimeout = (fn, ms) => (ms === 5000 ? (next = fn) : realTimeout(fn, ms));
  ctx.after(() => {
    delete performance.now;
    globalThis.setTimeout = realTimeout;
  });
  for (let i = 0; i < 5000 && !next; i++) t.frame();
  assert.ok(next, "the end of a history schedules the next one");
  assert.equal(text(t.$("repo")), "us.new", "it stays on the screen for a moment");
  next();
  await settle();
  assert.equal(text(t.$("repo")), "us.old");
  assert.equal(t.$("play").getAttribute("aria-pressed"), "true", "and plays");

  t.fireWindow("keydown", { key: "n", target: t.$("view") });
  await settle();
  assert.equal(text(t.$("repo")), "us.new", "after the last comes the first");
  history.back();
  await settle();
  assert.equal(visible(t, "picker"), true, "Back leaves the playlist");
});

test("a single repository has no Play all, and a normal link stops at its end", async () => {
  const t = await boot({ files: { ...FILES, "data/index.json": JSON.stringify([entry("gitviz", "2024-05-01T00:00:00Z")]) } });
  assert.equal(visible(t, "picker-play-all"), false);
  t.$("picker-list").children[0].click();
  await settle();
  t.fireWindow("keydown", { key: "n", target: t.$("view") });
  await settle();
  assert.equal(location.search, "?data=data/gitviz.json");
});

test("the header and the browser tab name the repository, and the start page the app", async () => {
  const t = await boot({ files: { ...FILES, "data/gitviz.json": repoJson("us/gitviz"), "data/alpha.json": repoJson("alpha") } });
  assert.equal(doc.title, "GitViz · Watch repositories grow");
  t.$("picker-list").children[0].click();
  await settle();
  assert.equal(doc.title, "gitviz · GitViz");
  assert.equal(text(t.$("repo")), "us/gitviz");
  assert.equal(t.$("repo").children[0].className, "owner");
  t.$("repos-btn").click();
  await settle();
  assert.equal(doc.title, "GitViz · Watch repositories grow");
  t.$("picker-list").children[1].click();
  await settle();
  assert.equal(text(t.$("repo")), "alpha", "a name without an owner");
});

const SERVER = JSON.stringify({
  version: 1,
  kind: "server",
  generated: "2026-01-08T00:00:00Z",
  days: 7,
  authors: [{ id: 0, name: "Ada" }, { id: 1, name: "Upstream" }],
  repos: [
    { name: "home/app", mirror: false, branches: [{ name: "main", live: true }] },
    { name: "home/copy", mirror: true, branches: [{ name: "main", live: true }] },
  ],
  commits: [
    { t: Date.parse("2026-01-02T10:00:00Z") / 1000, a: 0, r: 0, b: 0, msg: "Early", n: 2 },
    { t: Date.parse("2026-01-07T09:00:00Z") / 1000, a: 1, r: 1, b: 0, msg: "From elsewhere", n: 1 },
    { t: Date.parse("2026-01-07T10:30:00Z") / 1000, a: 0, r: 0, b: 0, msg: "Late", n: 3 },
  ],
});

test("the start page opens the whole server for the chosen days", async () => {
  const t = await boot({ files: { ...FILES, "data/_server.json": SERVER } });
  assert.equal(visible(t, "server"), true);
  assert.equal(text(t.$("server-count")), "3 commits in 2 repositories of 1 owner");
  t.$("server-days").value = "1";
  t.$("server-days").dispatch("change");
  assert.equal(text(t.$("server-count")), "2 commits in 2 repositories of 1 owner");
  t.$("server-go").click();
  await settle();
  t.frame();
  assert.equal(location.search, "?data=data/_server.json&days=1");
  assert.equal(text(t.$("repo")), "Whole server, last 24 hours");
  assert.equal(visible(t, "days-field"), true);
  assert.equal(t.$("views").hidden, true, "branches are joined per repository only");
  history.back();
  await settle();
  assert.equal(visible(t, "picker"), true);
  assert.equal(t.$("days-field").hidden, true);
});

test("days and mirrors can be changed while watching, and Back leaves the server", async () => {
  const t = await boot({ files: { ...FILES, "data/_server.json": SERVER } });
  t.$("server-go").click();
  await settle();
  t.$("mirrors").checked = false;
  t.$("mirrors").dispatch("change");
  assert.equal(location.search, "?data=data/_server.json&days=7&mirrors=0");
  assert.equal(t.$("legend").children.length, 1, "whoever only worked on a mirror is gone");
  t.$("days").value = "2";
  t.$("days").dispatch("change");
  t.frame();
  assert.equal(text(t.$("repo")), "Whole server, last 2 days");
  assert.equal(t.$("mirrors").checked, false);
  assert.deepEqual(t.fetched.filter((p) => p === "data/_server.json").length, 2, "nothing is loaded again");
  history.back();
  await settle();
  assert.equal(visible(t, "picker"), true);
});

test("a time without commits says so, and a link keeps its choices", async () => {
  const quiet = JSON.parse(SERVER);
  quiet.commits.pop();
  quiet.commits.pop();
  const t = await boot({ search: "?data=data/_server.json&days=1&mirrors=0&view=web", files: { ...FILES, "data/_server.json": JSON.stringify(quiet) } });
  t.frame();
  assert.equal(t.$("days").value, "1");
  assert.equal(t.$("mirrors").checked, false);
  assert.equal(text(t.$("repo")), "Whole server, last 24 hours");
  assert.match(text(t.$("info")) + text(t.$("msg")), /No commits/i);
});

test("without the file of the whole server the start page is as before", async () => {
  const t = await boot({ files: FILES });
  assert.equal(visible(t, "picker"), true);
  assert.equal(visible(t, "server"), false);
});

/** Catch the timer of "Play all" and make the clock run fast. */
function fastClock(ctx) {
  const [now, realTimeout] = [performance.now.bind(performance), globalThis.setTimeout];
  let skipped = 0;
  const clock = { next: null };
  performance.now = () => now() + (skipped += 100);
  globalThis.setTimeout = (fn, ms) => (ms === 5000 ? (clock.next = fn) : realTimeout(fn, ms));
  ctx.after(() => {
    delete performance.now;
    globalThis.setTimeout = realTimeout;
  });
  return clock;
}

test("Play all goes on after the list could not be read once", async (ctx) => {
  const files = { ...FILES };
  const t = await boot({ files, search: "?data=data/gitviz.json&playall=" });
  const clock = fastClock(ctx);
  for (let i = 0; i < 5000 && !clock.next; i++) t.frame();
  const first = clock.next;
  clock.next = null;
  files["data/index.json"] = 502;
  first();
  await settle();
  assert.equal(text(t.$("repo")), "gitviz");
  assert.ok(clock.next, "it tries again");
  files["data/index.json"] = INDEX;
  clock.next();
  await settle();
  assert.equal(text(t.$("repo")), "alpha");
});

test("a link that fails does not leave the picture of another repository", async () => {
  const t = await boot({ files: FILES, search: "?data=data/gitviz.json" });
  assert.equal(text(t.$("repo")), "gitviz");
  history.pushState(null, "", "?data=data/gone.json");
  history.pushState(null, "", "?data=data/gone.json");
  const log = console.error;
  console.error = () => {};
  history.back();
  await settle();
  console.error = log;
  assert.equal(visible(t, "error"), true);
  assert.equal(text(t.$("repo")), "");
  assert.ok(!doc.title.includes("gitviz"));
  assert.equal(visible(t, "view"), false, "its last picture is gone too");
  t.frame();
  history.pushState(null, "", "?data=data/gitviz.json");
  history.pushState(null, "", "?data=data/gitviz.json");
  history.back();
  await settle();
  assert.equal(visible(t, "view"), true);
});

test("a local file does not keep the address of the repository before it", async () => {
  const t = await boot({ files: FILES, search: "?data=data/gitviz.json" });
  t.$("file").files = [{ name: "mine.json", text: async () => repoJson("mine") }];
  t.$("file").dispatch("change");
  await settle();
  assert.equal(text(t.$("repo")), "mine");
  assert.equal(location.search, "");
  history.back();
  await settle();
  assert.equal(text(t.$("repo")), "gitviz", "Back returns to it");
});

for (const mode of ["web", "galaxy"]) {
  test(`after a reset of the graphics card the ${mode} view is drawn again`, async (ctx) => {
    const t = await boot({ files: FILES, search: `?data=data/gitviz.json&view=${mode}` });
    const clock = fastClock(ctx);
    let drawn = 0;
    const real = El.prototype.getContext;
    const made = [];
    El.prototype.getContext = function () {
      if (this === t.$("view")) drawn++;
      else if (this.id === "" && !made.includes(this)) made.push(this);
      return real.call(this);
    };
    ctx.after(() => {
      El.prototype.getContext = real;
    });
    if (t.$("play").getAttribute("aria-pressed") === "true") for (let i = 0; i < 5000 && t.$("play").getAttribute("aria-pressed") === "true"; i++) t.frame();
    for (let i = 0; i < 200; i++) t.frame();
    drawn = 0;
    t.frame();
    if (mode === "web") assert.equal(drawn, 0, "a still picture is not drawn again");
    made.length = 0;
    t.$("view").dispatch("contextrestored");
    t.frame();
    assert.ok(drawn > 0);
    if (mode === "galaxy") assert.ok(made.length > 0, "with new canvases for the glow");
    assert.equal(clock.next, null);
  });
}

test("a renamed file counts as one file", async () => {
  const history = { ...JSON.parse(SAMPLE), repo: "gitviz" };
  history.commits = [
    { t: 1, a: history.authors[0].id, msg: "add", changes: [["A", "a"]] },
    { t: 2, a: history.authors[0].id, msg: "rename", changes: [["D", "a"], ["A", "b"]], n: 1 },
  ];
  delete history.graph;
  const t = await boot({ files: { ...FILES, "data/gitviz.json": JSON.stringify(history) }, search: "?data=data/gitviz.json" });
  t.fireWindow("keydown", { key: "End", target: t.$("view") });
  for (let i = 0; i < 50; i++) t.frame();
  assert.match(text(t.$("meta")), /1 file changed/);
});
