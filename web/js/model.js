// Repository file state as a pure function of the commit index.
//
// State N means "commits[0..N-1] applied" (N = 0 is the empty tree).
// The state is a Map<path, {a, i}>: author id and index of the last commit
// that added or modified the file. Entries are never mutated in place,
// so snapshots can share entry objects safely.
//
// Seeking: buildHistory() replays everything once and keeps a snapshot every
// `interval` commits. stateAt(N) clones the nearest snapshot at or below N and
// replays at most interval-1 commits, so random access is O(files + interval).

import { starColors } from "./color.js";

/** Apply one commit to `files` in place. Tolerates A on existing / M on missing / D on missing. */
export function applyCommit(files, commit, index) {
  for (const [op, path] of commit.changes) {
    if (op === "D") files.delete(path);
    else files.set(path, { a: commit.a, i: index });
  }
}

/**
 * Pick a snapshot interval that keeps at most ~64 snapshots. Measured on
 * 20k commits / 5k files: 256 snapshots took ~51 MB of heap; 64 take about
 * a quarter of that, and a seek still costs ~0.5 ms.
 */
export function defaultInterval(n) {
  return Math.max(64, Math.ceil(n / 64));
}

/**
 * @param {Array} commits  validated commits, ascending by t
 * @param {{interval?: number, colors?: Map<string, string>, names?: object}} [opts]  colors
 *   per file type instead of the usual ones, and names for the paths (see server.js)
 * @returns {{commits: Array, interval: number, snapshots: Map[], colors: Map<string, string>, names: object | null}}
 *   snapshots[k] is the state at N = k * interval.
 */
export function buildHistory(commits, opts = {}) {
  const interval = Math.max(1, opts.interval ?? defaultInterval(commits.length));
  const snapshots = [new Map()];
  const files = new Map();
  for (let i = 0; i < commits.length; i++) {
    applyCommit(files, commits[i], i);
    if ((i + 1) % interval === 0) snapshots.push(new Map(files));
  }
  return { commits, interval, snapshots, colors: opts.colors ?? starColors(commits), names: opts.names ?? null };
}

/** State after the first n commits, as a fresh Map the caller may mutate. */
export function stateAt(history, n) {
  const { commits, interval, snapshots } = history;
  const target = Math.max(0, Math.min(commits.length, Math.floor(n)));
  const k = Math.min(snapshots.length - 1, Math.floor(target / interval));
  const files = new Map(snapshots[k]);
  for (let i = k * interval; i < target; i++) applyCommit(files, commits[i], i);
  return files;
}
