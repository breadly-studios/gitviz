// The whole server as one galaxy: organizations, their repositories, the
// branches of those, and a star for every commit. Pure module (no DOM).
//
// data/_server.json (see src/gitviz/server.py) lists the commits of the last
// days. serverHistory() turns it into the same shape as one repository's
// history, in which every commit adds one "file" to the folder of its branch,
// so the galaxy, the player and the MP4 export work on it unchanged. The names
// that belong to those paths travel along in `names`.

import { STARS } from "./color.js";
import { MAX_ABS_T, isNonNegInt, isObj } from "./check.js";

export const SERVER_URL = "data/_server.json";
export const MAX_DAYS = 7;
const DAY = 86400;
const MAX_BRANCH_DISCS = 200; // per repository, far more than people work on in a week
const MAX_LABEL = 48; // characters of a commit message next to its star

// All commits that came in through mirrors are of one type, as all .py files are in a
// repository, whichever project they belong to.
const MIRROR = "mirror";
const MIRROR_COLOR = "#b79bff";
const ORG_COLORS = STARS.filter((c) => c !== MIRROR_COLOR);

export const isServerDoc = (data) => isObj(data) && data.kind === "server";

/** Report everything that is wrong with a server document to `err`. */
export function checkServer(data, err) {
  if (data.version !== 1) err(`version must be 1 (got ${JSON.stringify(data.version)})`);
  if (typeof data.generated !== "string" || Number.isNaN(Date.parse(data.generated))) err("generated must be an ISO 8601 string");
  if (![data.authors, data.repos, data.commits].every(Array.isArray)) return err("authors, repos and commits must be arrays");
  data.authors.forEach((a, i) => {
    if (!isObj(a) || a.id !== i || typeof a.name !== "string") err(`authors[${i}] must have its position as id, and a name`);
  });
  data.repos.forEach((r, i) => {
    if (!isObj(r) || typeof r.name !== "string" || !/^[^/]+\/[^/]+$/.test(r.name)) return err(`repos[${i}].name must be owner/name`);
    if (typeof r.mirror !== "boolean") err(`repos[${i}].mirror must be true or false`);
    if (!Array.isArray(r.branches) || !r.branches.every((b) => isObj(b) && typeof b.name === "string" && typeof b.live === "boolean")) err(`repos[${i}].branches must have names and live flags`);
  });
  let prevT = -Infinity;
  data.commits.forEach((c, i) => {
    const at = `commits[${i}]`;
    if (!isObj(c)) return err(`${at} must be an object`);
    if (typeof c.t !== "number" || !(Math.abs(c.t) <= MAX_ABS_T)) err(`${at}.t must be a time in epoch seconds`);
    else if (c.t < prevT) err(`${at}.t is not in ascending order`);
    else prevT = c.t;
    if (!isNonNegInt(c.a) || c.a >= data.authors.length) err(`${at}.a refers to an unknown author`);
    if (!isNonNegInt(c.r) || c.r >= data.repos.length) err(`${at}.r refers to an unknown repository`);
    else if (!isNonNegInt(c.b) || !(c.b < data.repos[c.r]?.branches?.length)) err(`${at}.b refers to an unknown branch`);
    if (typeof c.msg !== "string") err(`${at}.msg must be a string`);
    if (c.n !== undefined && !isNonNegInt(c.n)) err(`${at}.n must be a non-negative integer`);
  });
}

/** The number of days asked for by ?days=, 1 to 7; 7 when it is missing or not a number. */
export function daysFrom(search) {
  const text = new URLSearchParams(search).get("days") ?? "";
  return /^\d{1,3}$/.test(text) ? Math.max(1, Math.min(MAX_DAYS, Number(text))) : MAX_DAYS;
}

/** False when ?mirrors=0 leaves out what other servers' people did. */
export const mirrorsFrom = (search) => new URLSearchParams(search).get("mirrors") !== "0";

/** The query string that opens the last `days` days. */
export const serverSearch = (days, mirrors = true) => `?data=${SERVER_URL}&days=${days}${mirrors ? "" : "&mirrors=0"}`;

export const daysText = (days) => (days === 1 ? "last 24 hours" : `last ${days} days`);

const orgOf = (repo) => repo.name.slice(0, repo.name.indexOf("/"));

/** The commits of the last `days` days before the document was made. */
function lastDays(doc, days) {
  const from = Date.parse(doc.generated) / 1000 - days * DAY;
  return doc.commits.filter((c) => c.t >= from);
}

/** How much there is to see: {commits, repos, orgs}. */
export function countDays(doc, days) {
  const commits = lastDays(doc, days);
  const repos = new Set(commits.map((c) => c.r));
  return { commits: commits.length, repos: repos.size, orgs: new Set([...repos].map((r) => orgOf(doc.repos[r]))).size };
}

/**
 * A server document as a history that load() understands. Beside the usual
 * fields it has `server`: {doc, days, mirrors, names, colors}, and its commits have
 * `where` (repository and branch) and `n` (changed files, where known).
 *
 * A mirror gets one disc for all its branches. It is somebody else's project, and a busy
 * one has hundreds of branches a week, more than all other repositories together.
 */
export function serverHistory(doc, days, mirrors = true) {
  const kept = lastDays(doc, days).filter((c) => mirrors || !doc.repos[c.r].mirror);

  // Organizations with the most commits of their own get the clearest colors.
  const own = new Map();
  for (const c of kept) {
    const repo = doc.repos[c.r];
    own.set(orgOf(repo), (own.get(orgOf(repo)) ?? 0) + (repo.mirror ? 0 : 1));
  }
  const ranked = [...own].sort((p, q) => q[1] - p[1] || (p[0] < q[0] ? -1 : 1)).map(([org]) => org);
  const typeOf = new Map(ranked.map((org, i) => [org, `org${i}`]));
  const types = new Map([...typeOf].map(([org, type]) => [type, org]));
  types.set(MIRROR, "mirror sync");
  const colors = new Map(ranked.slice(0, ORG_COLORS.length).map((org, i) => [typeOf.get(org), ORG_COLORS[i]]));
  colors.set(MIRROR, MIRROR_COLOR);

  // Each branch is a disc. Only the ones with the newest commits get their own.
  const discs = new Map(); // repository -> its branches with a disc
  for (let i = kept.length - 1; i >= 0; i--) {
    const { r, b } = kept[i];
    const own = discs.get(r) ?? new Set();
    if (own.size < MAX_BRANCH_DISCS) discs.set(r, own.add(b));
  }

  // Branch names contain "/", so the paths are made of numbers and named here.
  const nodes = new Map(); // path of an organization, repository or branch -> {label, title, type}
  const commitAt = new Map(); // path of a star -> commit
  const commits = kept.map((c, i) => {
    const repo = doc.repos[c.r];
    const org = orgOf(repo);
    const branch = doc.repos[c.r].branches[c.b].name || "(no name)";
    const type = repo.mirror ? MIRROR : typeOf.get(org);
    const hasDisc = discs.get(c.r).has(c.b);
    const dir = repo.mirror ? repo.name : `${repo.name}/${hasDisc ? c.b : "more"}`;
    const disc = hasDisc ? branch : "more branches";
    if (!nodes.has(dir)) {
      nodes.set(org, { label: org, title: org, type: typeOf.get(org) });
      nodes.set(repo.name, { label: repo.name.slice(org.length + 1), title: repo.mirror ? `${repo.name} (mirror)` : repo.name, type });
      if (dir !== repo.name) nodes.set(dir, { label: disc, title: `${repo.name}, ${disc}`, type });
    }
    const path = `${dir}/${i}.${type}`;
    const commit = { t: c.t, a: c.a, msg: c.msg, n: c.n, where: `${repo.name} · ${branch}${repo.mirror ? " · mirror sync" : ""}`, changes: [["A", path]] };
    commitAt.set(path, commit);
    return commit;
  });

  const cut = (text) => (text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text);
  const names = {
    label: (path) => nodes.get(path)?.label ?? cut(commitAt.get(path)?.msg || "(no message)"),
    title: (path) => (path === "" ? "The whole server" : nodes.get(path)?.title ?? (commitAt.get(path)?.msg || "(no message)")),
    type: (ext) => types.get(ext) ?? ext,
    typeOf: (path) => nodes.get(path)?.type ?? "",
  };
  const used = new Set(commits.map((c) => c.a));
  const data = {
    version: 1,
    repo: `Whole server, ${daysText(days)}`,
    generated: doc.generated,
    authors: doc.authors.filter((a) => used.has(a.id)),
    commits,
    graph: { branches: [], commits },
    server: { doc, days, mirrors, names, colors },
  };
  if (doc.truncated) data.truncated = true;
  return data;
}

/** How many repositories a scene of the server shows. */
export function reposShown(scene) {
  let n = 0;
  for (const d of scene.dirs.values()) if (d.depth === 2 && d.target === 1) n++;
  return n;
}
