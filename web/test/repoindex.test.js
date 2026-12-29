import { test } from "node:test";
import assert from "node:assert/strict";
import { DataError } from "../js/schema.js";
import { MAX_INDEX_ENTRIES, isSafeRepoName, parseIndex, repoDataPath, repoSearch, validateIndex } from "../js/repoindex.js";
import { resolveDataUrl } from "../js/source.js";

const entry = (name, over = {}) => ({
  name,
  commits: 3,
  first: "2023-01-02T03:04:05Z",
  last: "2024-05-06T07:08:09Z",
  generated: "2024-05-07T10:00:00Z",
  ...over,
});

test("safe repository names: what the runner accepts", () => {
  for (const ok of ["gitviz", "loaf_fuel", "avs-discordbot", "a", "A1.b_c-d", "x".repeat(100), "a..b"]) {
    assert.equal(isSafeRepoName(ok), true, ok);
  }
});

test("hostile or odd names are not safe", () => {
  const bad = [
    "", ".", "..", "...", "../x", "a/b", "/abs", "a\\b", "%2e%2e", "%2F", "a%2fb", ".hidden", "-x", "_x",
    "a b", "a?b", "a#b", "a&b=c", "a\u0000b", "a\nb", "été", "x".repeat(101), "index", "INDEX", "repo.git",
    null, undefined, 1, ["a"], { name: "a" },
  ];
  for (const b of bad) assert.equal(isSafeRepoName(b), false, JSON.stringify(b));
});

test(".git is refused case-sensitively, exactly like the runner", () => {
  assert.equal(isSafeRepoName("Foo.GIT"), true);
  assert.equal(isSafeRepoName("foo.Git"), true);
  assert.equal(isSafeRepoName("foo.git"), false);
  assert.equal(validateIndex([entry("Foo.GIT")]).ok, true);
  assert.equal(validateIndex([entry("foo.git")]).ok, false);
});

test("data path and search string for a safe name", () => {
  assert.equal(repoDataPath("loaf_fuel"), "data/loaf_fuel.json");
  assert.equal(repoSearch("loaf_fuel"), "?data=data/loaf_fuel.json");
  assert.equal(repoSearch("a.b-c"), "?data=data/a.b-c.json");
});

test("building a URL for an unsafe name throws", () => {
  for (const b of ["../x", "a/b", "%2e%2e", "", "index"]) {
    assert.throws(() => repoDataPath(b), /not a safe repository name/, b);
    assert.throws(() => repoSearch(b), /not a safe repository name/, b);
  }
});

test("the search string resolves to a same-origin URL under data/", () => {
  const page = "https://viz.example.test/gitviz/";
  assert.equal(resolveDataUrl(repoSearch("my-repo"), page), "https://viz.example.test/gitviz/data/my-repo.json");
  assert.equal(resolveDataUrl(repoSearch("a..b"), page), "https://viz.example.test/gitviz/data/a..b.json");
});

test("a valid index is accepted and normalized", () => {
  const r = validateIndex([entry("one"), entry("two", { commits: 0, first: null, last: null }), { ...entry("three"), extra: "ignored" }]);
  assert.equal(r.ok, true, r.errors.join("\n"));
  assert.equal(r.entries.length, 3);
  assert.deepEqual(r.entries[0], {
    name: "one",
    title: "one",
    commits: 3,
    first: "2023-01-02T03:04:05Z",
    last: "2024-05-06T07:08:09Z",
    generated: "2024-05-07T10:00:00Z",
    firstT: Date.parse("2023-01-02T03:04:05Z") / 1000,
    lastT: Date.parse("2024-05-06T07:08:09Z") / 1000,
    generatedT: Date.parse("2024-05-07T10:00:00Z") / 1000,
  });
  assert.equal(r.entries[1].firstT, null);
  assert.equal("extra" in r.entries[2], false, "unknown fields are dropped");
});

test("an empty index is valid with no entries", () => {
  assert.deepEqual(validateIndex([]), { ok: true, errors: [], entries: [] });
});

test("the top level must be an array", () => {
  for (const v of [null, {}, "x", 1, { entries: [] }]) {
    const r = validateIndex(v);
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, ["index must be a JSON array"]);
  }
});

test("missing fields are reported with their location", () => {
  const r = validateIndex([{ name: "a" }]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [
    "[0].commits must be a non-negative integer",
    "[0].first must be an ISO 8601 UTC date string or null",
    "[0].last must be an ISO 8601 UTC date string or null",
    "[0].generated must be an ISO 8601 UTC date string",
  ]);
  assert.deepEqual(r.entries, []);
});

test("wrong types are rejected", () => {
  const cases = [
    [entry("a", { commits: "3" }), /\[0\]\.commits must be a non-negative integer/],
    [entry("a", { commits: -1 }), /commits must be a non-negative integer/],
    [entry("a", { commits: 1.5 }), /commits must be a non-negative integer/],
    [entry("a", { first: 1700000000 }), /\[0\]\.first must be an ISO 8601/],
    [entry("a", { last: "yesterday" }), /\[0\]\.last must be an ISO 8601/],
    [entry("a", { generated: null }), /\[0\]\.generated must be an ISO 8601/],
    [entry("a", { generated: "2024-13-45T99:00:00Z" }), /generated must be an ISO 8601/],
    [entry("a", { first: null }), /\[0\] first and last must both be dates when commits > 0/],
    [entry("a", { commits: 0 }), /\[0\] first and last must be null when commits is 0/],
    [entry("a", { first: "2025-01-01T00:00:00Z" }), /\[0\] first is after last/],
    ["a", /\[0\] must be an object/],
    [null, /\[0\] must be an object/],
    [[], /\[0\] must be an object/],
    [entry(5), /\[0\]\.name must be a string/],
  ];
  for (const [e, re] of cases) {
    const r = validateIndex([e]);
    assert.equal(r.ok, false, JSON.stringify(e));
    assert.match(r.errors.join("\n"), re, JSON.stringify(e));
  }
});

test("hostile names are rejected, never passed through", () => {
  for (const name of ["../x", "a/b", "%2e%2e", "..", ".", "x".repeat(10000), "<img src=x onerror=alert(1)>", "index"]) {
    const r = validateIndex([entry(name)]);
    assert.equal(r.ok, false, name.slice(0, 20));
    assert.match(r.errors[0], /^\[0\]\.name is not a safe repository name/);
    assert.ok(r.errors[0].length < 200, "a long name is shortened in the message");
  }
});

test("duplicate names are rejected", () => {
  const r = validateIndex([entry("a"), entry("b"), entry("a")]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, ['[2].name "a" is a duplicate']);
});

test("errors are capped at 20 plus a summary line", () => {
  const r = validateIndex(Array.from({ length: 50 }, () => ({})));
  assert.equal(r.errors.length, 21);
  assert.match(r.errors[20], /^\.\.\. and \d+ more$/);
});

test("huge lists: the maximum is accepted quickly, more is rejected", () => {
  const max = Array.from({ length: MAX_INDEX_ENTRIES }, (_, i) => entry(`repo${i}`));
  const t0 = performance.now();
  const r = validateIndex(max);
  assert.equal(r.ok, true);
  assert.equal(r.entries.length, MAX_INDEX_ENTRIES);
  assert.ok(performance.now() - t0 < 2000, "validation is fast");
  const over = validateIndex([...max, entry("one-more")]);
  assert.equal(over.ok, false);
  assert.deepEqual(over.errors, [`index has ${MAX_INDEX_ENTRIES + 1} entries; at most ${MAX_INDEX_ENTRIES} are supported`]);
});

test("parseIndex throws DataError for bad JSON and bad shape", () => {
  assert.throws(() => parseIndex("{nope"), (e) => e instanceof DataError && /not valid JSON/.test(e.message));
  assert.throws(
    () => parseIndex('[{"name":"../x"}]'),
    (e) => e instanceof DataError && /does not match the repository index format/.test(e.message) && e.errors.length > 0,
  );
  assert.deepEqual(parseIndex("[]"), []);
  assert.equal(parseIndex(JSON.stringify([entry("ok")]))[0].name, "ok");
});

test("an optional title is shown instead of the name", () => {
  const r = validateIndex([entry("us.app", { title: "us/app" }), entry("plain")]);
  assert.deepEqual(r.entries.map((e) => e.title), ["us/app", "plain"]);
  for (const title of ["", 5, null, "x".repeat(251)]) assert.match(validateIndex([entry("a", { title })]).errors[0], /title must be/);
});
