import { test } from "node:test";
import assert from "node:assert/strict";
import { DataError, parseData } from "../js/schema.js";
import { buildHistory } from "../js/model.js";
import { createView } from "../js/player.js";
import { createFrameRenderer } from "../js/exportframes.js";
import { fitGalaxy } from "../js/galaxy.js";
import { drawGalaxy } from "../js/galaxyrender.js";
import { countDays, daysFrom, isServerDoc, mirrorsFrom, reposShown, serverHistory, serverSearch } from "../js/server.js";

const NOW = Date.parse("2026-01-08T00:00:00Z") / 1000;
const H = 3600;
const branch = (name) => ({ name, live: true });
const make = () => ({
  version: 1,
  kind: "server",
  generated: "2026-01-08T00:00:00Z",
  days: 7,
  authors: ["Ada", "Bob", "Upstream"].map((name, id) => ({ id, name })),
  repos: [
    { name: "home/app", mirror: false, branches: [branch("main"), branch("feature/a/b")] },
    { name: "home/copy", mirror: true, branches: [branch("main"), branch("next")] },
    { name: "games/chess", mirror: false, branches: [branch("main")] },
    { name: "games/copy2", mirror: true, branches: [branch("main")] },
  ],
  commits: [
    { t: NOW - 100 * H, a: 0, r: 0, b: 0, msg: "One", n: 3 },
    { t: NOW - 90 * H, a: 1, r: 2, b: 0, msg: "Two" },
    { t: NOW - 30 * H, a: 2, r: 1, b: 0, msg: "Three", n: 1 },
    { t: NOW - 20 * H, a: 2, r: 1, b: 1, msg: "Four", n: 1 },
    { t: NOW - 10 * H, a: 2, r: 3, b: 0, msg: "Five", n: 1 },
    { t: NOW - 5 * H, a: 0, r: 0, b: 1, msg: `Six ${"x".repeat(80)}`, n: 2 },
  ],
});
const pathOf = (c) => c.changes[0][1];

test("a server document is told apart and checked", () => {
  assert.equal(isServerDoc(make()), true);
  assert.equal(isServerDoc({ version: 1, repo: "x" }), false);
  assert.equal(isServerDoc(null), false);
  assert.equal(parseData(JSON.stringify(make())).kind, "server");
  const wrong = [
    (d) => (d.version = 2),
    (d) => (d.generated = "soon"),
    (d) => delete d.commits,
    (d) => (d.authors[1].id = 5),
    (d) => (d.repos[0].name = "app"),
    (d) => (d.repos[0].mirror = "no"),
    (d) => (d.repos[0].branches = [{}]),
    (d) => (d.commits[0].a = 9),
    (d) => (d.commits[0].r = 9),
    (d) => (d.commits[0].b = 9),
    (d) => (d.commits[0].t = NOW),
    (d) => (d.commits[0].msg = 1),
    (d) => (d.commits[0].n = -1),
    (d) => (d.commits[0] = null),
  ];
  for (const change of wrong) {
    const d = make();
    change(d);
    assert.throws(() => parseData(JSON.stringify(d)), DataError, String(change));
  }
});

test("days and mirrors survive the way through the address", () => {
  for (const [search, days] of [["", 7], ["?days=3", 3], ["?days=0", 1], ["?days=30", 7], ["?days=-2", 7], ["?days=x", 7]]) assert.equal(daysFrom(search), days, search);
  assert.equal(mirrorsFrom(""), true);
  assert.equal(mirrorsFrom("?mirrors=0"), false);
  const s = serverSearch(4, false);
  assert.deepEqual([daysFrom(s), mirrorsFrom(s)], [4, false]);
  assert.equal(mirrorsFrom(serverSearch(4)), true);
});

test("only the chosen days are counted and shown", () => {
  assert.deepEqual(countDays(make(), 7), { commits: 6, repos: 4, orgs: 2 });
  assert.deepEqual(countDays(make(), 1), { commits: 3, repos: 3, orgs: 2 });
  const day = serverHistory(make(), 1);
  assert.deepEqual(day.commits.map((c) => c.msg.slice(0, 4)), ["Four", "Five", "Six "]);
  assert.deepEqual(day.authors.map((a) => a.name), ["Ada", "Upstream"], "only who did something");
  assert.equal(day.repo, "Whole server, last 24 hours");
});

test("every commit is a star under owner, repository and branch", () => {
  const h = serverHistory(make(), 7);
  const { names } = h.server;
  assert.equal(new Set(h.commits.map(pathOf)).size, 6);
  const last = pathOf(h.commits.at(-1));
  assert.match(last, /^home\/app\/1\/\d+\.org\d$/, "a slash in a branch name makes no folder");
  assert.equal(names.label("home"), "home");
  assert.equal(names.label("home/app"), "app");
  assert.equal(names.label("home/app/1"), "feature/a/b");
  assert.ok(names.label(last).length <= 48);
  assert.equal(names.title(last), make().commits.at(-1).msg, "the whole message under the pointer");
  assert.equal(names.title(""), "The whole server");
  assert.equal(h.commits[0].where, "home/app · main");
  assert.equal(h.commits[0].n, 3);
});

test("all mirror syncs are one type with one color, whoever owns the mirror", () => {
  const h = serverHistory(make(), 7);
  const { names, colors } = h.server;
  const typeOf = (i) => pathOf(h.commits[i]).split(".").at(-1);
  assert.deepEqual([2, 3, 4].map(typeOf), ["mirror", "mirror", "mirror"]);
  assert.equal(names.type("mirror"), "mirror sync");
  assert.equal(names.type(typeOf(0)), "home");
  assert.equal(names.type(typeOf(1)), "games");
  assert.equal(new Set(colors.values()).size, 3, "no owner has the color of the mirrors");
  assert.match(pathOf(h.commits[2]), /^home\/copy\/\d+\.mirror$/, "one disc for all branches of a mirror");
  assert.match(h.commits[3].where, /home\/copy · next · mirror sync/);
});

test("mirrors can be left out", () => {
  const h = serverHistory(make(), 7, false);
  assert.deepEqual(h.commits.map((c) => c.a), [0, 1, 0]);
  assert.deepEqual(h.authors.map((a) => a.name), ["Ada", "Bob"]);
});

test("more owners than colors, and no commits at all", () => {
  const d = make();
  d.repos = Array.from({ length: 40 }, (_, i) => ({ name: `o${i}/r`, mirror: false, branches: [branch("main")] }));
  d.commits = d.repos.map((_, r) => ({ t: NOW - H, a: 0, r, b: 0, msg: "" }));
  const h = serverHistory(d, 7);
  assert.equal(new Set(h.commits.map((c) => pathOf(c).split(".").at(-1))).size, 40);
  assert.equal(h.server.names.label(pathOf(h.commits[0])), "(no message)");
  d.commits = [];
  assert.equal(serverHistory(d, 7).commits.length, 0);
});

/** A drawing surface that collects the texts and fill colors. */
function surface() {
  const texts = [];
  const ctx = new Proxy({}, {
    get: (t, k) => t[k] ?? (k === "measureText" ? (x) => ({ width: x.length * 6 }) : k === "fillText" ? (x) => texts.push(x) : () => {}),
    set: (t, k, v) => ((t[k] = v), true),
  });
  return { ctx, texts };
}
const PALETTE = { bg: "#000", text: "#fff", textDim: "#aaa", panel: "#111", edge: "#222", accent: "#333" };

test("the picture names owners, repositories and branches, not paths", () => {
  const h = serverHistory(make(), 7);
  const { scene } = createView(buildHistory(h.commits, h.server), h.commits.length);
  assert.equal(reposShown(scene), 4);
  const { ctx, texts } = surface();
  const path = pathOf(h.commits.at(-1));
  const f = scene.files.get(path);
  drawGalaxy(ctx, { w: 1400, h: 1000, dpr: 1, cam: fitGalaxy(scene, 1400, 1000), scene, palette: PALETTE, authors: new Map(), hidden: new Set(), hover: { x: f.x, y: f.y, path } }, null);
  for (const t of ["home", "games", "mirror sync  3", "home  2", "games  1"]) assert.ok(texts.includes(t), `${t} in ${texts}`);
  assert.ok(texts.some((t) => t.startsWith("Six xxx")));
  assert.ok(!texts.some((t) => /org\d|\.mirror/.test(t)), texts.join("|"));
});

test("the video of the server counts repositories and shows the hour", () => {
  const h = serverHistory(make(), 7);
  const { ctx, texts } = surface();
  const authors = new Map(h.authors.map((a) => [a.id, { name: a.name, initials: a.name[0], color: "#fff", count: 1 }]));
  const render = createFrameRenderer({ ctx, history: buildHistory(h.commits, h.server), repo: h.repo, authors, hidden: new Set(), palette: PALETTE, dark: true, plan: { start: 0, commits: 6, pace: 6, fps: 30 }, width: 1280, height: 720, hud: true });
  for (let i = 0; i < 30; i++) render(i);
  const all = texts.join("\n");
  assert.match(all, /Whole server, last 7 days/);
  assert.match(all, /1 repository(?!\w)/);
  assert.match(all, /\d repositories/);
  assert.match(all, /2026-01-0\d \d\d:\d\d/);
  assert.doesNotMatch(all, /files/);
});

test("a repository with very many branches gets a limited number of discs", () => {
  const d = make();
  const first = d.commits.length;
  for (let i = 0; i < 250; i++) {
    d.repos[2].branches.push(branch(`b${i}`));
    d.commits.push({ t: NOW - 4 * H + i, a: 0, r: 2, b: i + 1, msg: `Work ${i}` });
  }
  const { commits, server } = serverHistory(d, 7);
  const dirs = commits.filter((c) => c.where.startsWith("games/chess")).map((c) => pathOf(c).split("/").slice(0, 3).join("/"));
  assert.equal(new Set(dirs).size, 201);
  assert.equal(dirs.at(-1), "games/chess/250", "the newest have their own");
  assert.equal(pathOf(commits[first]).split("/")[2], "more");
  assert.equal(server.names.label("games/chess/more"), "more branches");
  assert.match(commits[first].where, /b0$/, "a star still says its branch");
});
