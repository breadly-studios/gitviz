// Lays the commit graph out as a spider web. Pure module.
//
// - The oldest commit sits in the middle and time runs outwards, so the web
//   grows from its centre. The radius follows the square root of the commit
//   number, which gives every commit about the same area.
// - Each branch runs along a spoke. Spokes are shared: when a branch ends, a
//   later one can use its spoke further out. The main branch keeps spoke 0.
// - Forks and merges become threads that sweep around the web from one spoke
//   to another.
// - Spokes are twisted into a spiral when a straight one is too short for the
//   commits of the main branch.
//
// Positions depend only on the graph, so they never move during playback.

const TAU = Math.PI * 2;
export const HUB = 26; // radius of the empty hub, world units
const SPACING = 6; // wanted distance between neighbours on the main branch
const MIN_SPOKES = 12; // branches spread over at least this many spokes, if there are that many
const MAX_SPOKES = 64;
const MAX_TURNS = 4; // a history without branches winds into a spiral
const MAX_TURNS_BRANCHED = 0.75; // with branches, spokes must stay readable
const START_ANGLE = -Math.PI / 2; // the main branch leaves the hub upwards
const SEGMENT_ANGLE = 0.09; // threads are drawn as chords of at most this angle

/** A graph for documents without one: every commit in a row on one branch. */
export function linearGraph(commits) {
  return {
    branches: [{ name: "main", live: true }],
    commits: commits.map((c, i) => ({ t: c.t, a: c.a, b: 0, p: i > 0 ? [i - 1] : [], msg: c.msg, n: c.changes.length })),
  };
}

/** First and last commit index per branch, including the fork before it and the merge after it. */
export function branchSpans(graph) {
  const spans = graph.branches.map(() => ({ first: Infinity, last: -1, start: Infinity, end: -1, count: 0 }));
  graph.commits.forEach((c, i) => {
    const s = spans[c.b];
    s.count++;
    s.first = Math.min(s.first, i);
    s.last = i;
    s.start = Math.min(s.start, i, ...c.p);
    s.end = Math.max(s.end, i);
    for (const p of c.p) {
      const q = spans[graph.commits[p].b];
      q.end = Math.max(q.end, i);
    }
  });
  spans.forEach((s) => {
    const root = s.count ? graph.commits[s.first].p[0] : undefined;
    s.from = root === undefined ? -1 : graph.commits[root].b;
  });
  return spans;
}

/** Greatest number of branches that exist side by side. */
function widest(spans) {
  const events = [];
  for (const s of spans) if (s.count) events.push([s.start, 1], [s.end + 1, -1]);
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let max = 0;
  for (const [, d] of events) max = Math.max(max, (now += d));
  return max;
}

/**
 * Give each branch a spoke within a quarter turn of the branch it forks from,
 * so threads stay short. Among those, the free spoke that has rested longest
 * is used first, which spreads branches out instead of crowding them.
 */
export function assignSpokes(spans) {
  const used = spans.filter((s) => s.count).length;
  if (used <= 1) return { spokes: 1, spoke: spans.map(() => 0) };
  const spokes = Math.min(MAX_SPOKES, Math.max(widest(spans) + 1, Math.min(used, MIN_SPOKES), 3));
  // Visit spokes in golden-ratio steps, so the first few branches land far apart.
  const order = Array.from({ length: spokes - 1 }, (_, i) => i + 1).sort((a, b) => ((a * 0.618034) % 1) - ((b * 0.618034) % 1));
  const freeFrom = new Array(spokes).fill(-1);
  const spoke = spans.map(() => 0);
  const queue = spans.map((s, i) => i).filter((i) => i > 0 && spans[i].count);
  queue.sort((a, b) => spans[a].start - spans[b].start || a - b);
  const reach = Math.max(3, Math.ceil(spokes / 4));
  for (const i of queue) {
    const home = spans[i].from >= 0 ? spoke[spans[i].from] : 0;
    const far = (k) => Math.min(Math.abs(k - home), spokes - Math.abs(k - home)) > reach;
    // Nearby and free, else free anywhere, else the one that is free soonest.
    const rank = (k) => (freeFrom[k] >= spans[i].start ? 2 : far(k) ? 1 : 0);
    let best = order[0];
    for (const k of order) if (rank(k) < rank(best) || (rank(k) === rank(best) && freeFrom[k] < freeFrom[best])) best = k;
    spoke[i] = best;
    freeFrom[best] = Math.max(freeFrom[best], spans[i].end);
  }
  return { spokes, spoke };
}

/**
 * @param {{branches: object[], commits: object[]}} graph
 * @returns the web: Float32Array x, y, r, angle per commit; `threads`, one per
 *   parent link, sorted by the commit that creates them; and the spoke layout
 */
export function layoutWeb(graph) {
  const commits = graph.commits;
  const n = commits.length;
  const spans = branchSpans(graph);
  const { spokes, spoke } = assignSpokes(spans);
  const reach = Math.max(260, 18 * Math.sqrt(n));
  // Spiral length is about sqrt(reach^2 + (pi * reach * turns)^2).
  const need = (spans[0]?.count ?? 0) * SPACING;
  const turns = Math.min(spokes > 1 ? MAX_TURNS_BRANCHED : MAX_TURNS, need > reach ? Math.sqrt(need * need - reach * reach) / (Math.PI * reach) : 0);

  const radiusAt = (i) => HUB + reach * Math.sqrt(Math.max(0, i) / Math.max(1, n - 1));
  const twistAt = (r) => ((r - HUB) / reach) * turns * TAU;
  const spokeAngle = (k, r) => START_ANGLE + (k / spokes) * TAU + twistAt(r);

  const x = new Float32Array(n);
  const y = new Float32Array(n);
  const r = new Float32Array(n);
  const angle = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    r[i] = radiusAt(i);
    angle[i] = spokeAngle(spoke[commits[i].b], r[i]);
    x[i] = r[i] * Math.cos(angle[i]);
    y[i] = r[i] * Math.sin(angle[i]);
  }

  // Threads: [from, to, first point, point count] in `links`, points in `pts`.
  const links = [];
  const pts = [];
  for (let i = 0; i < n; i++) {
    commits[i].p.forEach((p, k) => {
      const same = commits[p].b === commits[i].b;
      const start = pts.length / 2;
      // Along a spoke the angle follows the twist; between spokes the thread
      // takes the short way round, on top of that same twist.
      const base = twistAt(r[i]) - twistAt(r[p]);
      let extra = angle[i] - angle[p] - base;
      extra -= TAU * Math.round(extra / TAU);
      const sweep = Math.abs(base + extra);
      const steps = Math.max(1, Math.min(96, Math.ceil(sweep / SEGMENT_ANGLE)));
      for (let s = 0; s <= steps; s++) {
        const f = s / steps;
        const rr = r[p] + (r[i] - r[p]) * f;
        const a = angle[p] + twistAt(rr) - twistAt(r[p]) + extra * f;
        pts.push(rr * Math.cos(a), rr * Math.sin(a));
      }
      links.push({ from: p, to: i, start, count: steps + 1, kind: same ? "spoke" : k > 0 ? "merge" : "fork", branch: k > 0 && !same ? commits[p].b : commits[i].b });
    });
  }
  return { n, x, y, r, angle, spokes, spoke, spans, links, pts: Float32Array.from(pts), turns, reach, radiusAt, spokeAngle };
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY = 86400;

/** Calendar steps from fine to coarse; each gives the start of the period after `t` (UTC). */
const STEPS = [
  ...[1, 2, 7].map((d) => ({
    next: (t) => (Math.floor(t / (d * DAY)) + 1) * d * DAY,
    label: (t) => new Date(t * 1000).toISOString().slice(0, 10),
  })),
  ...[1, 3, 6].map((m) => ({
    next: (t) => {
      const u = new Date(t * 1000);
      return Date.UTC(u.getUTCFullYear(), (Math.floor(u.getUTCMonth() / m) + 1) * m, 1) / 1000;
    },
    label: (t) => {
      const u = new Date(t * 1000);
      return `${MONTH[u.getUTCMonth()]} ${u.getUTCFullYear()}`;
    },
  })),
  ...[1, 2, 5, 10].map((y) => ({
    next: (t) => Date.UTC((Math.floor(new Date(t * 1000).getUTCFullYear() / y) + 1) * y, 0, 1) / 1000,
    label: (t) => String(new Date(t * 1000).getUTCFullYear()),
  })),
];
const MAX_RINGS = 9;
const RING_GAP = 0.07; // of the radius; closer rings are left out

/** Date rings: the first commit of each period, with the finest step that gives few enough rings. */
export function dateRings(commits, web) {
  const n = commits.length;
  if (n < 2 || commits[n - 1].t - commits[0].t < DAY) return [];
  for (const step of STEPS) {
    const all = [];
    let i = 0;
    while (i < n && all.length <= MAX_RINGS) {
      const bound = step.next(commits[i].t);
      while (i < n && commits[i].t < bound) i++;
      // After a long pause the ring is named after the period in which work goes on.
      if (i < n) all.push({ index: i, r: web.r[i], label: step.label(startOf(step, commits[i].t, bound)) });
    }
    if (all.length > MAX_RINGS && step !== STEPS[STEPS.length - 1]) continue;
    let last = HUB;
    return all.filter((g) => {
      if (g.r - last < RING_GAP * web.reach) return false;
      last = g.r;
      return true;
    });
  }
  return [];
}

/** Start of the period that contains t, stepping on from a known boundary. */
function startOf(step, t, bound) {
  let at = bound;
  for (let next = step.next(at); next <= t; next = step.next(at)) at = next;
  return at;
}
