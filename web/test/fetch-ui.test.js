import { test } from "node:test";
import assert from "node:assert/strict";
import { describeJob } from "../fetch-ui.js";
import { fetchedSearch, fetchedSource, IndexMissing } from "../js/sources.js";

const KEY = "github.com-a-b-0123456789";
const reply = (status, body) => async () => ({ ok: status === 200, status, statusText: "", text: async () => body });

test("every job state has a message", () => {
  const job = (state, more) => describeJob({ state, percent: null, error: null, ...more });
  assert.match(job("queued"), /Waiting/);
  assert.match(job("cloning"), /Connecting/);
  assert.match(job("cloning", { percent: 42 }), /42%/);
  assert.match(job("reading"), /Reading/);
  assert.equal(job("failed", { error: "Nope." }), "Nope.");
});

test("a result key becomes a same-origin path, and nothing else is accepted", () => {
  assert.equal(fetchedSearch(KEY), `?data=fetched/${KEY}.json`);
  for (const bad of ["../x-0123456789", "a/b-0123456789", "x", "", null, `${KEY}&x=1`]) assert.throws(() => fetchedSearch(bad));
});

test("opened repositories become picker items", async () => {
  const row = { key: KEY, name: "a/b", host: "github.com", commits: 3, first: "2020-01-01T00:00:00Z", last: "2021-01-01T00:00:00Z", generated: "2024-01-01T00:00:00Z" };
  const [item] = await fetchedSource({ fetch: reply(200, JSON.stringify([row])) }).list();
  assert.equal(item.name, "github.com/a/b");
  assert.equal(item.search, `?data=fetched/${KEY}.json`);
  assert.equal(item.firstT, 1577836800);
  await assert.rejects(fetchedSource({ fetch: reply(200, JSON.stringify([{ ...row, last: "x" }])) }).list());
  await assert.rejects(fetchedSource({ fetch: reply(404, "") }).list(), IndexMissing);
  await assert.rejects(fetchedSource({ fetch: reply(500, "") }).list(), /HTTP 500/);
});
