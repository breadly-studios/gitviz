import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseData } from "../js/schema.js";
import { buildHistory } from "../js/model.js";
import { initials, authorColor } from "../js/color.js";
import { createFrameRenderer } from "../js/exportframes.js";
import { planExport, defaultPace, encoderConfig } from "../js/exportplan.js";
import { encodeVideo } from "../js/encode.js";
import { dateRings, layoutWeb } from "../js/weblayout.js";

const data = parseData(readFileSync(new URL("../sample.json", import.meta.url), "utf8"));
const history = buildHistory(data.commits);
const PALETTE = { bg: "#0f1218", panel: "rgba(24, 28, 37, 0.88)", edge: "#3b4352", text: "#e6e9ef", textDim: "#9aa3b2", accent: "#6ea2ff" };

function authorsMap() {
  const counts = new Map();
  for (const c of data.commits) counts.set(c.a, (counts.get(c.a) ?? 0) + 1);
  return new Map(data.authors.map((a) => [a.id, { name: a.name, initials: initials(a.name), color: authorColor(a.id, true), count: counts.get(a.id) ?? 0 }]));
}

/** A 2D context that records every call and property write as text. */
function recordingCtx() {
  const log = [];
  const fmt = (v) => (typeof v === "number" ? v.toFixed(4) : JSON.stringify(v));
  const target = {
    measureText: (s) => ({ width: String(s).length * 7 }),
  };
  const ctx = new Proxy(target, {
    get(t, k) {
      if (k in t) return t[k];
      return (...args) => log.push(`${String(k)}(${args.map(fmt).join(",")})`);
    },
    set(t, k, v) {
      log.push(`${String(k)}=${fmt(v)}`);
      return true;
    },
  });
  return { ctx, log };
}

function renderAll({ hidden = new Set(), hud = true, start = 0 } = {}) {
  const { ctx, log } = recordingCtx();
  const commits = data.commits.length - start;
  const pace = defaultPace(commits) * 10; // keep the test short
  const plan = { start, commits, pace, fps: 30 };
  const frames = planExport({ commits, pace, fps: 30 }).frames;
  const render = createFrameRenderer({ ctx, history, repo: data.repo, authors: authorsMap(), hidden, palette: PALETTE, dark: true, plan, width: 1280, height: 720, hud });
  const perFrame = [];
  for (let i = 0; i < frames; i++) {
    const before = log.length;
    render(i);
    perFrame.push(log.slice(before).join("\n"));
  }
  return { log, perFrame, frames };
}

test("rendering is deterministic: same inputs give the same drawing calls", () => {
  const a = renderAll();
  const b = renderAll();
  assert.equal(a.frames, b.frames);
  assert.equal(a.log.join("\n"), b.log.join("\n"));
});

test("frames change over time and the overlay shows repo, date and commit", () => {
  const { perFrame, log } = renderAll();
  assert.notEqual(perFrame[0], perFrame.at(-1));
  const text = log.filter((l) => l.startsWith("fillText(")).join("\n");
  assert.match(text, /sample-app/);
  assert.match(text, /\d{4}-\d{2}-\d{2}/);
  assert.match(text, /41 \/ 41 commits/);
  assert.match(text, new RegExp(data.commits.at(-1).msg.slice(0, 10)));
});

test("hidden authors appear nowhere in the video", () => {
  const hiddenName = data.authors[1].name;
  const hiddenColor = authorColor(data.authors[1].id, true);
  const { log } = renderAll({ hidden: new Set([data.authors[1].id]) });
  const all = log.join("\n");
  assert.ok(!all.includes(hiddenName), "name not drawn");
  assert.ok(!all.includes(JSON.stringify(hiddenColor)), "color not used");
  assert.ok(all.includes(data.authors[0].name));
});

test("without the overlay no HUD text is drawn", () => {
  const { log } = renderAll({ hud: false });
  const text = log.filter((l) => l.startsWith("fillText(")).join("\n");
  assert.doesNotMatch(text, /sample-app|commits,|AUTHORS/);
});

test("a range can start mid-history", () => {
  const { log } = renderAll({ start: 30 });
  const text = log.filter((l) => l.startsWith("fillText(")).join("\n");
  assert.match(text, /30 \/ 41 commits/);
  assert.match(text, /41 \/ 41 commits/);
  assert.doesNotMatch(text, /"29 \/ 41 commits/, "nothing before the range start");
});

test("frames must be drawn in order", () => {
  const { ctx } = recordingCtx();
  const render = createFrameRenderer({ ctx, history, repo: "x", authors: authorsMap(), hidden: new Set(), palette: PALETTE, dark: true, plan: { start: 0, commits: 41, pace: 10, fps: 30 }, width: 854, height: 480, hud: true });
  render(0);
  assert.throws(() => render(2), /in order/);
});

test("end to end with a fake encoder: renderer + encode loop + muxer", async () => {
  const { ctx } = recordingCtx();
  const plan = { start: 0, commits: 41, pace: 20, fps: 30 };
  const frames = planExport({ commits: 41, pace: 20, fps: 30 }).frames;
  const render = createFrameRenderer({ ctx, history, repo: data.repo, authors: authorsMap(), hidden: new Set(), palette: PALETTE, dark: true, plan, width: 1280, height: 720, hud: true });
  class Frame {
    constructor(_src, init) {
      this.timestamp = init.timestamp;
    }
    close() {}
  }
  class Encoder {
    constructor({ output }) {
      this.output = output;
      this.state = "unconfigured";
      this.encodeQueueSize = 0;
    }
    configure() {
      this.state = "configured";
    }
    encode(f, { keyFrame }) {
      const d = Uint8Array.from([0, 0, 0, 1, keyFrame ? 0x65 : 0x41]);
      this.output({ type: keyFrame ? "key" : "delta", timestamp: f.timestamp, byteLength: d.length, copyTo: (x) => x.set(d) }, keyFrame ? { decoderConfig: { description: Uint8Array.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0]) } } : undefined);
    }
    async flush() {}
    close() {
      this.state = "closed";
    }
  }
  const r = await encodeVideo({ Encoder, Frame, source: {}, config: encoderConfig("avc1.64001f", 1280, 720, 30, 5e6), frames, fps: 30, renderFrame: render, yieldToUi: async () => {} });
  assert.equal(r.samples, frames);
  assert.equal(r.keyframes, Math.ceil(frames / 60));
});

test("the spider web can be exported too", () => {
  const { ctx, log } = recordingCtx();
  const web = layoutWeb(data.graph);
  const total = data.graph.commits.length;
  const plan = { start: 0, commits: total, pace: 60, fps: 30 };
  const { frames } = planExport({ commits: total, pace: 60, fps: 30 });
  const render = createFrameRenderer({ ctx, web: { graph: data.graph, web, rings: dateRings(data.graph.commits, web) }, repo: data.repo, authors: authorsMap(), hidden: new Set(), palette: PALETTE, dark: true, plan, width: 1280, height: 720, hud: true });
  for (let i = 0; i < frames; i++) render(i);
  const text = log.filter((l) => l.startsWith("fillText(")).join("\n");
  assert.match(text, new RegExp(`${total} / ${total} commits, 8 branches`));
  assert.match(text, /feature\/realtime/, "live branches are named");
});
