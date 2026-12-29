// Timeline helpers: time lookup, density histogram, dates, playhead. Pure module.

/** Number of commits with t <= time (binary search; commits ascending by t). */
export function countAtTime(commits, time) {
  let lo = 0;
  let hi = commits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (commits[mid].t <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Commit counts in `buckets` equal time slices; optional predicate filter. */
export function density(commits, buckets, keep = null) {
  const out = new Array(buckets).fill(0);
  if (commits.length === 0 || buckets <= 0) return out;
  const t0 = commits[0].t;
  const span = commits[commits.length - 1].t - t0;
  for (const c of commits) {
    if (keep && !keep(c)) continue;
    const b = span > 0 ? Math.min(buckets - 1, Math.floor(((c.t - t0) / span) * buckets)) : 0;
    out[b]++;
  }
  return out;
}

/** Epoch seconds to YYYY-MM-DD (UTC). */
export function formatDate(t) {
  return new Date(t * 1000).toISOString().slice(0, 10);
}

/** Epoch seconds to YYYY-MM-DD HH:MM (UTC). */
export function formatMoment(t) {
  return new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16);
}

/** YYYY-MM-DD (UTC midnight) to epoch seconds; NaN if invalid. */
export function parseDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return NaN;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(ms) ? NaN : ms / 1000;
}

/** Move a fractional playhead by dt seconds at `speed` commits/second, clamped to [0, max]. */
export function advance(pos, dt, speed, max) {
  return Math.max(0, Math.min(max, pos + dt * speed));
}
