import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseData } from "../js/schema.js";
import { buildHistory, stateAt } from "../js/model.js";

const data = parseData(readFileSync(new URL("../sample.json", import.meta.url), "utf8"));

test("sample.json is valid and has the advertised shape", () => {
  assert.ok(data.commits.length >= 40);
  assert.equal(data.authors.length, 3);
  const ops = new Set(data.commits.flatMap((c) => c.changes.map((ch) => ch[0])));
  assert.deepEqual([...ops].sort(), ["A", "D", "M"]);
});

test("directories in the sample appear and disappear", () => {
  const h = buildHistory(data.commits, { interval: 8 });
  const seen = (dir) => data.commits.map((_, n) => [...stateAt(h, n + 1).keys()].some((p) => p.startsWith(`${dir}/`)));
  const bench = seen("tools/bench");
  assert.ok(bench.includes(true), "tools/bench is created");
  assert.equal(bench.at(-1), false, "tools/bench is gone at the end");
  assert.equal(seen("src/app/db/migrations").at(-1), false);
});
