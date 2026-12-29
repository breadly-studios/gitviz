// Smoke tests for export-ui.js with a tiny stub DOM (no browser, no packages).
// They cover the dialog's state handling around async steps: closing the
// dialog or loading a new file while the codec probe or the export runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseData } from "../js/schema.js";
import { buildHistory } from "../js/model.js";
import { initials, authorColor } from "../js/color.js";

class El {
  constructor(id, tag = "div") {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.value = "";
    this.checked = false;
    this.title = "";
    this.open = false;
    this.options = {};
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  dispatch(type) {
    const e = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this.listeners[type] ?? []) fn(e);
    return e;
  }
  click() {
    if (!this.disabled) this.dispatch("click");
  }
  focus() {}
  remove() {}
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
    const ctx = new Proxy({ measureText: (s) => ({ width: String(s).length * 7 }), createRadialGradient: () => ({ addColorStop() {} }) }, { get: (t, k) => (k in t ? t[k] : () => {}), set: () => true });
    return ctx;
  }
}

function stubDom() {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const els = new Map();
  for (const m of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) els.set(m[2], new El(m[2], m[1]));
  els.get("x-res").value = "720";
  els.get("x-fps").value = "30";
  els.get("x-range").value = "all";
  els.get("x-hud").checked = true;
  const downloads = [];
  globalThis.document = {
    getElementById: (id) => els.get(id) ?? null,
    createElement: (tag) => {
      const e = new El("", tag);
      if (tag === "a") e.click = () => downloads.push(e.download);
      return e;
    },
    body: { append() {} },
  };
  globalThis.window = globalThis;
  globalThis.URL.createObjectURL = () => "blob:x";
  globalThis.URL.revokeObjectURL = () => {};
  return { els, downloads };
}

/** Fake WebCodecs where the test decides when isConfigSupported answers. */
function stubCodecs() {
  const probes = [];
  const made = [];
  globalThis.VideoEncoder = class {
    constructor({ output }) {
      this.output = output;
      this.state = "unconfigured";
      this.encodeQueueSize = 0;
      made.push(this);
    }
    static isConfigSupported(cfg) {
      return new Promise((resolve) => probes.push(() => resolve({ supported: true, config: cfg })));
    }
    configure() {
      this.state = "configured";
    }
    encode(f, { keyFrame }) {
      const d = Uint8Array.from([0, 0, 0, 2, keyFrame ? 0x65 : 0x41, 0]);
      // globalThis.stubShiftUs: added to every output timestamp, like Firefox on Windows 11.
      this.output({ type: keyFrame ? "key" : "delta", timestamp: f.timestamp + (globalThis.stubShiftUs ?? 0), byteLength: 6, copyTo: (x) => x.set(d) }, keyFrame ? { decoderConfig: { description: Uint8Array.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0]) } } : undefined);
    }
    async flush() {
      if (globalThis.stubFlushError) throw globalThis.stubFlushError;
    }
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
  const answerAll = async () => {
    while (probes.length) probes.shift()();
    await tick();
  };
  // Answer without letting timers or channel messages run: the export starts
  // and stops at its first yield.
  const answerNow = async () => {
    while (probes.length) probes.shift()();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return { probes, made, answerAll, answerNow };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeState() {
  const data = parseData(readFileSync(new URL("../sample.json", import.meta.url), "utf8"));
  const counts = new Map();
  for (const c of data.commits) counts.set(c.a, (counts.get(c.a) ?? 0) + 1);
  return {
    data,
    commits: data.commits,
    history: buildHistory(data.commits),
    applied: 0,
    hidden: new Set(),
    authors: new Map(data.authors.map((a) => [a.id, { name: a.name, initials: initials(a.name), color: authorColor(a.id, false), count: counts.get(a.id) ?? 0 }])),
    palette: { bg: "#fff", panel: "#eee", edge: "#999", text: "#000", textDim: "#555", accent: "#36f" },
    dark: false,
    reduced: false,
    exporting: false,
  };
}

async function setup() {
  const dom = stubDom();
  const codecs = stubCodecs();
  const { initExport } = await import("../export-ui.js");
  const st = makeState();
  const ui = initExport(st, { pause() {} });
  await codecs.answerAll(); // startup support check
  ui.refresh();
  const { els } = dom;
  assert.equal(els.get("export-btn").disabled, false, "export is available");
  els.get("export-btn").click();
  assert.equal(els.get("export").open, true);
  els.get("x-pace").value = "100"; // short video for the test
  return { ...dom, ...codecs, st, ui };
}

test("closing the dialog while the codec is being checked does not start an export", async () => {
  const t = await setup();
  t.els.get("x-start").click();
  assert.equal(t.probes.length > 0, true, "waiting for isConfigSupported");
  t.els.get("x-close").click();
  await t.answerAll();
  await tick();
  assert.equal(t.made.length, 0, "no encoder was created");
  assert.equal(t.st.exporting, false);
  assert.deepEqual(t.downloads, []);
});

test("loading another file while the codec is being checked does not start an export", async () => {
  const t = await setup();
  t.els.get("x-start").click();
  t.st.data = { ...t.st.data };
  t.st.history = buildHistory(t.st.data.commits);
  t.ui.refresh();
  await t.answerAll();
  await tick();
  assert.equal(t.made.length, 0);
  assert.equal(t.st.exporting, false);
  assert.equal(t.els.get("x-start").disabled, false, "the dialog is usable again");
});

test("loading another file during an export cancels it cleanly", async () => {
  const t = await setup();
  t.els.get("x-pace").value = "1"; // a long video, so it is still running
  t.els.get("x-start").click();
  await t.answerNow();
  assert.equal(t.st.exporting, true);
  t.st.data = { ...t.st.data };
  t.st.history = buildHistory(t.st.data.commits);
  t.ui.refresh();
  for (let i = 0; i < 20 && t.st.exporting; i++) await tick();
  assert.equal(t.st.exporting, false);
  assert.match(t.els.get("x-status").textContent, /cancelled because a new file was loaded/);
  assert.equal(t.made[0].state, "closed");
  assert.deepEqual(t.downloads, []);
  assert.equal(t.els.get("x-start").hidden, false);
});

test("a normal export finishes, downloads <repo>-history.mp4 and offers Save MP4", async () => {
  const t = await setup();
  t.els.get("x-start").click();
  await t.answerAll();
  for (let i = 0; i < 200 && t.st.exporting; i++) await tick();
  assert.equal(t.st.exporting, false);
  assert.deepEqual(t.downloads, ["sample-app-history.mp4"]);
  assert.equal(t.els.get("x-save").hidden, false);
  assert.match(t.els.get("x-status").textContent, /Export finished: .*codec avc1\.64001f, AVCC\)/);
});

test("a failed export shows the error name, message and codec on the page", async () => {
  const t = await setup();
  globalThis.stubFlushError = new DOMException("Encoding failed.", "EncodingError");
  const origError = console.error;
  console.error = () => {}; // the export also logs the error; keep the test output clean
  try {
    t.els.get("x-start").click();
    await t.answerAll();
    for (let i = 0; i < 200 && t.st.exporting; i++) await tick();
  } finally {
    console.error = origError;
    delete globalThis.stubFlushError;
  }
  assert.equal(t.st.exporting, false);
  assert.equal(t.els.get("x-warn").hidden, false);
  assert.equal(t.els.get("x-warn").textContent, "Export failed (codec avc1.64001f): EncodingError: Encoding failed.");
  assert.deepEqual(t.downloads, []);
});

test("timestamps one frame late (Firefox on Windows 11) finish and say so in the status", async () => {
  const t = await setup();
  globalThis.stubShiftUs = 33333;
  const warn = console.warn;
  console.warn = () => {};
  try {
    t.els.get("x-start").click();
    await t.answerAll();
    for (let i = 0; i < 200 && t.st.exporting; i++) await tick();
  } finally {
    console.warn = warn;
    delete globalThis.stubShiftUs;
  }
  assert.match(t.els.get("x-status").textContent, /Export finished: .*codec avc1\.64001f, AVCC, encoder timestamps offset by \+1 frame, normalized\)/);
  assert.deepEqual(t.downloads, ["sample-app-history.mp4"]);
});

test("leave() during an export cancels it with the given reason and closes the dialog", async () => {
  const t = await setup();
  t.els.get("x-pace").value = "1"; // a long video, so it is still running
  t.els.get("x-start").click();
  await t.answerNow();
  assert.equal(t.st.exporting, true);
  t.ui.leave("Export cancelled because you left this history.");
  assert.equal(t.els.get("export").open, false);
  for (let i = 0; i < 20 && t.st.exporting; i++) await tick();
  assert.equal(t.st.exporting, false);
  assert.equal(t.made[0].state, "closed");
  assert.equal(t.els.get("x-status").textContent, "Export cancelled because you left this history.");
  assert.deepEqual(t.downloads, []);
});

test("leave() with no export running just closes the dialog", async () => {
  const t = await setup();
  t.ui.leave("unused");
  assert.equal(t.els.get("export").open, false);
  assert.equal(t.st.exporting, false);
  t.ui.leave("again"); // idempotent
});
