// The repository list written by the extract service (data/index.json), and
// how a repository name becomes a data URL. Pure module: no DOM access.
//
// index.json is a JSON array of
//   {"name": "repo", "commits": 12, "first": ISO|null, "last": ISO|null, "generated": ISO}
// with an optional "title" (such as "owner/repo") to show instead of the name.
// (see summarize() in src/gitviz/runner.py). Everything in it is untrusted
// display data: names are checked before they are put into a URL, and the
// page only ever shows them as text.

import { DataError } from "./schema.js";

const MAX_ERRORS = 20;
/** More entries than this are refused rather than rendered. */
export const MAX_INDEX_ENTRIES = 10000;
const MAX_TITLE = 250;

// Same rule as the runner's GITVIZ_REPOS check: starts with a letter or digit,
// then letters, digits, ".", "_" or "-", at most 100 characters. So there is
// no "/", "\", "%", "?", "#" or whitespace, and "." and ".." cannot match.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// The extractor writes only UTC timestamps ending in "Z".
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** True if `name` can be used as `data/<name>.json` without any escaping. */
export function isSafeRepoName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) return false;
  // Same checks as the runner: "index" (any case) would point at index.json
  // itself, and names ending in ".git" (case-sensitive) are refused there.
  return name.toLowerCase() !== "index" && !name.endsWith(".git");
}

/** Relative data path for a repository, for example "data/gitviz.json". */
export function repoDataPath(name) {
  if (!isSafeRepoName(name)) throw new Error(`not a safe repository name: ${JSON.stringify(String(name).slice(0, 40))}`);
  return `data/${name}.json`;
}

/** Query string that opens a repository in the viewer, for example "?data=data/gitviz.json". */
export function repoSearch(name) {
  // A safe name has only [A-Za-z0-9._-], none of which need escaping in a query.
  return `?data=${repoDataPath(name)}`;
}

/** Epoch seconds for a strict ISO 8601 UTC string, or NaN. */
function isoSeconds(s) {
  if (typeof s !== "string" || !ISO_RE.test(s)) return NaN;
  const ms = Date.parse(s);
  // Reject dates the parser silently rolls over, such as February 30.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== s.slice(0, 19)) return NaN;
  return ms / 1000;
}

const short = (s) => JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}...` : s);

/**
 * Validate a parsed index.json.
 * @returns {{ok: boolean, errors: string[], entries: object[]}} entries are
 *   normalized copies (unknown fields dropped, firstT/lastT/generatedT in epoch
 *   seconds) and are only returned when the whole index is valid.
 */
export function validateIndex(data) {
  if (!Array.isArray(data)) return { ok: false, errors: ["index must be a JSON array"], entries: [] };
  if (data.length > MAX_INDEX_ENTRIES) {
    return { ok: false, errors: [`index has ${data.length} entries; at most ${MAX_INDEX_ENTRIES} are supported`], entries: [] };
  }
  const errors = [];
  let extra = 0;
  const err = (msg) => {
    if (errors.length < MAX_ERRORS) errors.push(msg);
    else extra++;
  };
  const seen = new Set();
  const entries = [];

  data.forEach((e, i) => {
    const at = `[${i}]`;
    if (!isObj(e)) return err(`${at} must be an object`);
    let good = true;
    const bad = (msg) => {
      good = false;
      err(msg);
    };
    if (typeof e.name !== "string") bad(`${at}.name must be a string`);
    else if (!isSafeRepoName(e.name)) bad(`${at}.name is not a safe repository name: ${short(e.name)}`);
    else if (seen.has(e.name)) bad(`${at}.name ${JSON.stringify(e.name)} is a duplicate`);
    else seen.add(e.name);
    if (e.title !== undefined && (typeof e.title !== "string" || e.title === "" || e.title.length > MAX_TITLE)) bad(`${at}.title must be a short string`);
    if (!Number.isInteger(e.commits) || e.commits < 0) bad(`${at}.commits must be a non-negative integer`);
    const firstT = e.first === null ? null : isoSeconds(e.first);
    const lastT = e.last === null ? null : isoSeconds(e.last);
    const generatedT = isoSeconds(e.generated);
    if (Number.isNaN(firstT)) bad(`${at}.first must be an ISO 8601 UTC date string or null`);
    if (Number.isNaN(lastT)) bad(`${at}.last must be an ISO 8601 UTC date string or null`);
    if (Number.isNaN(generatedT)) bad(`${at}.generated must be an ISO 8601 UTC date string`);
    if (!good) return;
    if (e.commits > 0 && (firstT === null || lastT === null)) return err(`${at} first and last must both be dates when commits > 0`);
    if (e.commits === 0 && (firstT !== null || lastT !== null)) return err(`${at} first and last must be null when commits is 0`);
    if (firstT !== null && firstT > lastT) return err(`${at} first is after last`);
    entries.push({ name: e.name, title: e.title ?? e.name, commits: e.commits, first: e.first, last: e.last, generated: e.generated, firstT, lastT, generatedT });
  });

  if (extra > 0) errors.push(`... and ${extra} more`);
  const ok = errors.length === 0;
  return { ok, errors, entries: ok ? entries : [] };
}

/** Parse and validate index.json text. Throws DataError on any problem. */
export function parseIndex(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new DataError(`The repository index is not valid JSON: ${e.message}`, [e.message]);
  }
  const r = validateIndex(data);
  if (!r.ok) throw new DataError("The repository index does not match the repository index format", r.errors);
  return r.entries;
}
