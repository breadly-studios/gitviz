// Schema validation for the gitviz history document (version 1).
// Pure module: no DOM access, safe to import from node --test.

import { MAX_ABS_T, isNonNegInt, isObj } from "./check.js";
import { checkServer, isServerDoc } from "./server.js";

export { MAX_ABS_T };

const MAX_ERRORS = 20;
const OPS = new Set(["A", "M", "D"]);

function checkPath(p) {
  if (typeof p !== "string" || p === "") return "path must be a non-empty string";
  if (p.startsWith("/")) return "path must be relative (no leading '/')";
  if (p.split("/").some((s) => s === "")) return "path has an empty segment";
  return null;
}

/** Check the optional commit graph: branches, and commits that point to earlier commits. */
function checkGraph(g, ids, err) {
  if (!isObj(g) || !Array.isArray(g.branches) || !Array.isArray(g.commits)) return err("graph must have branches and commits arrays");
  g.branches.forEach((b, i) => {
    if (!isObj(b) || typeof b.name !== "string" || typeof b.live !== "boolean") err(`graph.branches[${i}] must have a name and a live flag`);
  });
  let prevT = -Infinity;
  g.commits.forEach((c, i) => {
    const at = `graph.commits[${i}]`;
    if (!isObj(c)) return err(`${at} must be an object`);
    if (typeof c.t !== "number" || !(Math.abs(c.t) <= MAX_ABS_T)) err(`${at}.t must be a time in epoch seconds`);
    else if (c.t < prevT) err(`${at}.t is not in ascending order`);
    else prevT = c.t;
    if (!ids.has(c.a)) err(`${at}.a refers to an unknown author`);
    if (!isNonNegInt(c.b) || c.b >= g.branches.length) err(`${at}.b refers to an unknown branch`);
    if (typeof c.msg !== "string") err(`${at}.msg must be a string`);
    if (c.n !== undefined && !isNonNegInt(c.n)) err(`${at}.n must be a non-negative integer`);
    if (!Array.isArray(c.p) || !c.p.every((p) => isNonNegInt(p) && p < i)) err(`${at}.p must list earlier commits`);
  });
}

/**
 * Validate a parsed document: one repository's history, or the whole server's.
 * @returns {{ok: boolean, errors: string[]}} at most MAX_ERRORS messages,
 *   plus one trailing "... more" line if more were found.
 */
export function validate(data) {
  const errors = [];
  let extra = 0;
  const err = (msg) => {
    if (errors.length < MAX_ERRORS) errors.push(msg);
    else extra++;
  };

  if (!isObj(data)) {
    return { ok: false, errors: ["top level must be a JSON object"] };
  }
  const result = () => {
    if (extra > 0) errors.push(`... and ${extra} more`);
    return { ok: errors.length === 0, errors };
  };
  if (isServerDoc(data)) {
    checkServer(data, err);
    return result();
  }
  if (data.version !== 1) err(`version must be 1 (got ${JSON.stringify(data.version)})`);
  if (typeof data.repo !== "string") err("repo must be a string");
  if (typeof data.generated !== "string") err("generated must be an ISO 8601 string");

  const ids = new Set();
  if (!Array.isArray(data.authors)) {
    err("authors must be an array");
  } else {
    data.authors.forEach((au, i) => {
      if (!isObj(au)) return err(`authors[${i}] must be an object`);
      if (!isNonNegInt(au.id)) err(`authors[${i}].id must be a non-negative integer`);
      else if (ids.has(au.id)) err(`authors[${i}].id ${au.id} is a duplicate`);
      else ids.add(au.id);
      if (typeof au.name !== "string") err(`authors[${i}].name must be a string`);
    });
  }

  if (!Array.isArray(data.commits)) {
    err("commits must be an array");
  } else {
    let prevT = -Infinity;
    data.commits.forEach((c, i) => {
      const at = `commits[${i}]`;
      if (!isObj(c)) return err(`${at} must be an object`);
      if (typeof c.t !== "number" || !Number.isFinite(c.t)) {
        err(`${at}.t must be a number (epoch seconds)`);
      } else if (Math.abs(c.t) > MAX_ABS_T) {
        err(`${at}.t is out of range (|t| must be <= ${MAX_ABS_T} seconds)`);
      } else {
        if (c.t < prevT) err(`${at}.t is not in ascending order`);
        prevT = c.t;
      }
      if (!Number.isInteger(c.a)) err(`${at}.a must be an integer author id`);
      else if (Array.isArray(data.authors) && !ids.has(c.a)) err(`${at}.a refers to unknown author ${c.a}`);
      if (typeof c.msg !== "string") err(`${at}.msg must be a string`);
      if (c.n !== undefined && !isNonNegInt(c.n)) err(`${at}.n must be a non-negative integer`);
      if (!Array.isArray(c.changes)) return err(`${at}.changes must be an array`);
      c.changes.forEach((ch, j) => {
        const cat = `${at}.changes[${j}]`;
        if (!Array.isArray(ch) || ch.length !== 2) return err(`${cat} must be [op, path]`);
        if (!OPS.has(ch[0])) err(`${cat} op must be "A", "M" or "D"`);
        const pe = checkPath(ch[1]);
        if (pe) err(`${cat} ${pe}`);
      });
    });
  }

  if (data.graph !== undefined) checkGraph(data.graph, ids, err);

  return result();
}

/** Error carrying a list of human-readable problems. */
export class DataError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = "DataError";
    this.errors = errors;
  }
}

/** Parse JSON text and validate it. Throws DataError on any problem. */
export function parseData(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new DataError(`File is not valid JSON: ${e.message}`, [e.message]);
  }
  const r = validate(data);
  if (!r.ok) throw new DataError("File does not match the gitviz format (version 1)", r.errors);
  return data;
}
