import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_SHOWN, SORTS, describeEntry, filterEntries, moveActive, nextInPlaylist, pickerView, playlist, searchFor, sortEntries } from "../js/picker.js";

const e = (name, lastT, extra = {}) => ({ name, commits: 1, first: null, last: null, generated: "", firstT: lastT, lastT, generatedT: 0, ...extra });
const names = (xs) => xs.map((x) => x.name);

test("filter is a case-insensitive substring match on the name", () => {
  const xs = [e("loaf_fuel", 1), e("Loaf-Web", 2), e("gitviz", 3)];
  assert.deepEqual(names(filterEntries(xs, "LOAF")), ["loaf_fuel", "Loaf-Web"]);
  assert.deepEqual(names(filterEntries(xs, "  viz ")), ["gitviz"]);
  assert.deepEqual(names(filterEntries(xs, "")), names(xs));
  assert.deepEqual(filterEntries(xs, "nothing"), []);
});

test("filter treats the query as text, not a pattern", () => {
  const xs = [e("a.b", 1), e("axb", 2)];
  assert.deepEqual(names(filterEntries(xs, ".")), ["a.b"]);
  assert.deepEqual(filterEntries(xs, "a*"), []);
});

test("default sort: newest last commit first, empty histories last, ties by name", () => {
  const xs = [e("old", 10), e("none", null), e("new", 30), e("b-mid", 20), e("a-mid", 20)];
  assert.deepEqual(names(sortEntries(xs, SORTS.LAST)), ["new", "a-mid", "b-mid", "old", "none"]);
});

test("name sort is case-insensitive A to Z and stable", () => {
  const xs = [e("beta", 1), e("Alpha", 2), e("alpha", 3), e("gamma", 0)];
  assert.deepEqual(names(sortEntries(xs, SORTS.NAME)), ["Alpha", "alpha", "beta", "gamma"]);
});

test("sorting does not modify the input", () => {
  const xs = [e("b", 1), e("a", 2)];
  sortEntries(xs, SORTS.NAME);
  assert.deepEqual(names(xs), ["b", "a"]);
});

test("unknown sort mode throws", () => {
  assert.throws(() => sortEntries([], "size"), /unknown sort/);
});

test("arrow keys move the active option within bounds", () => {
  assert.equal(moveActive(-1, "ArrowDown", 3), 0);
  assert.equal(moveActive(0, "ArrowDown", 3), 1);
  assert.equal(moveActive(2, "ArrowDown", 3), 2);
  assert.equal(moveActive(1, "ArrowUp", 3), 0);
  assert.equal(moveActive(0, "ArrowUp", 3), 0);
  assert.equal(moveActive(-1, "ArrowUp", 3), 0);
  assert.equal(moveActive(1, "PageDown", 30), 11);
  assert.equal(moveActive(25, "PageDown", 30), 29);
  assert.equal(moveActive(5, "PageUp", 30), 0);
  assert.equal(moveActive(0, "ArrowDown", 0), -1);
  assert.equal(moveActive(1, "x", 3), 1);
});

test("pickerView filters, sorts and caps what is shown", () => {
  const xs = Array.from({ length: MAX_SHOWN + 50 }, (_, i) => e(`r${i}`, i));
  const v = pickerView(xs, "", SORTS.LAST);
  assert.equal(v.total, xs.length);
  assert.equal(v.matched, xs.length);
  assert.equal(v.shown.length, MAX_SHOWN);
  assert.equal(v.shown[0].name, `r${xs.length - 1}`);
  const f = pickerView(xs, "r1", SORTS.NAME);
  assert.equal(f.matched, xs.filter((x) => x.name.includes("r1")).length);
  assert.equal(f.shown[0].name, "r1");
});

test("describeEntry formats counts and dates for display", () => {
  const d = describeEntry({
    name: "gitviz",
    commits: 1234,
    firstT: Date.parse("2023-01-02T03:04:05Z") / 1000,
    lastT: Date.parse("2024-05-06T07:08:09Z") / 1000,
    generatedT: Date.parse("2024-05-07T10:00:00Z") / 1000,
  });
  assert.deepEqual(d, {
    name: "gitviz",
    commits: "1234 commits",
    range: "2023-01-02 to 2024-05-06",
    generated: "generated 2024-05-07 10:00 UTC",
  });
  assert.equal(describeEntry({ name: "x", commits: 1, firstT: 0, lastT: 0, generatedT: 0 }).commits, "1 commit");
  assert.equal(describeEntry({ name: "x", commits: 0, firstT: null, lastT: null, generatedT: 0 }).range, "no commits");
});

const local = (name, lastT, extra = {}) => e(name, lastT, { source: "local", search: `?data=data/${name.replace("/", ".")}.json`, ...extra });

test("play all goes through this server's repositories that match, newest first, and starts over", () => {
  const xs = [local("us/a", 1), local("us/b", 3), local("them/c", 2), local("us/empty", null, { commits: 0 }), e("github.com/x/us", 9, { source: "fetched", search: "?data=fetched/x.json" })];
  const all = playlist(xs, "");
  assert.deepEqual(names(all), ["us/b", "them/c", "us/a"]);
  assert.deepEqual(names(playlist(xs, "US/")), ["us/b", "us/a"]);
  assert.equal(nextInPlaylist(all, "?data=data/us.b.json&playall=").name, "them/c");
  assert.equal(nextInPlaylist(all, "?data=data%2Fthem.c.json").name, "us/a");
  assert.equal(nextInPlaylist(all, all[2].search).name, "us/b", "after the last comes the first");
  assert.equal(nextInPlaylist(all, "?data=data/gone.json").name, "us/b", "a removed repository starts it over");
  assert.equal(nextInPlaylist([], "?data=data/us.b.json"), null);
});

test("the link of a playlist keeps its filter and the view", () => {
  const [a, b] = [local("us/a", 1), local("us/b", 2)];
  const first = searchFor(a, "", "us/ &x");
  assert.equal(new URLSearchParams(first).get("playall"), "us/ &x");
  const next = new URLSearchParams(searchFor(b, `${first}&view=web`));
  assert.deepEqual([next.get("data"), next.get("playall"), next.get("view")], ["data/us.b.json", "us/ &x", "web"]);
});
