import { test } from "node:test";
import assert from "node:assert/strict";
import { DataError } from "../js/schema.js";
import { IndexMissing, collectSources, fetchServer, landing, localIndexSource, signedInFetch } from "../js/sources.js";

const entry = (name) => ({ name, commits: 2, first: "2023-01-01T00:00:00Z", last: "2023-02-01T00:00:00Z", generated: "2023-02-02T00:00:00Z" });

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (!r) return { ok: false, status: 404, statusText: "Not Found", text: async () => "" };
    return { ok: r.status === 200, status: r.status, statusText: r.statusText ?? "", text: async () => r.body };
  };
  fn.calls = calls;
  return fn;
}

test("local source lists entries with a same-origin search string", async () => {
  const f = fakeFetch({ "data/index.json": { status: 200, body: JSON.stringify([entry("one"), entry("two")]) } });
  const src = localIndexSource({ fetch: f });
  assert.equal(src.id, "local");
  assert.equal(typeof src.label, "string");
  const items = await src.list();
  assert.deepEqual(
    items.map((i) => [i.name, i.source, i.search]),
    [
      ["one", "local", "?data=data/one.json"],
      ["two", "local", "?data=data/two.json"],
    ],
  );
  assert.equal(f.calls[0].url, "data/index.json", "relative, same-origin URL");
  assert.equal(f.calls[0].init.credentials, "same-origin");
});

test("local source: 404 throws IndexMissing, other HTTP errors and bad data throw", async () => {
  await assert.rejects(localIndexSource({ fetch: fakeFetch({}) }).list(), IndexMissing);
  await assert.rejects(localIndexSource({ fetch: fakeFetch({ "data/index.json": { status: 500, statusText: "Server Error", body: "" } }) }).list(), /HTTP 500 Server Error/);
  await assert.rejects(localIndexSource({ fetch: fakeFetch({ "data/index.json": { status: 200, body: "{" } }) }).list(), DataError);
  await assert.rejects(localIndexSource({ fetch: fakeFetch({ "data/index.json": { status: 200, body: '[{"name":"a/b"}]' } }) }).list(), DataError);
  await assert.rejects(localIndexSource({ fetch: fakeFetch({ "data/index.json": new TypeError("Failed to fetch") }) }).list(), /Failed to fetch/);
});

test("collectSources merges items and keeps every failure", async () => {
  const good = { id: "a", label: "A", list: async () => [{ name: "x", source: "a", search: "?data=data/x.json" }] };
  const bad = { id: "b", label: "B", list: async () => { throw new Error("boom"); } };
  const r = await collectSources([good, bad]);
  assert.deepEqual(r.items.map((i) => i.name), ["x"]);
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].source, bad);
  assert.match(r.failures[0].error.message, /boom/);
});

test("landing: picker when there are items, sample when missing or empty, error otherwise", () => {
  const item = { name: "x" };
  const missing = { source: { id: "local" }, error: new IndexMissing("data/index.json") };
  const broken = { source: { id: "local" }, error: new Error("HTTP 500") };
  assert.equal(landing({ items: [item], failures: [] }), "picker");
  assert.equal(landing({ items: [item], failures: [broken] }), "picker", "other sources' items still show");
  assert.equal(landing({ items: [], failures: [] }), "sample");
  assert.equal(landing({ items: [], failures: [missing] }), "sample");
  assert.equal(landing({ items: [], failures: [broken] }), "error");
  assert.equal(landing({ items: [], failures: [missing, broken] }), "error");
});

test("the commits of the whole server: a document, nothing, or an error", async () => {
  const doc = { version: 1, kind: "server", generated: "2026-01-08T00:00:00Z", days: 7, authors: [], repos: [], commits: [] };
  const get = (route) => fetchServer({ fetch: fakeFetch(route ? { "data/_server.json": route } : {}) });
  assert.deepEqual(await get({ status: 200, body: JSON.stringify(doc) }), doc);
  assert.equal(await get(null), null, "an older extractor writes no such file");
  await assert.rejects(get({ status: 500, body: "" }), /HTTP 500/);
  await assert.rejects(get({ status: 200, body: JSON.stringify({ ...doc, repos: 1 }) }), DataError);
});

test("a request after the sign-in ended says so, any other answer passes through", async () => {
  const answer = (status, headers) => async () => new Response("", { status, headers });
  await assert.rejects(signedInFetch(answer(401, { "Doorman-Sign-In": "required" }))("a"), /signed out.*Reload/);
  assert.equal((await signedInFetch(answer(401, {}))("a")).status, 401);
  assert.equal((await signedInFetch(answer(200, {}))("a")).status, 200);
});
