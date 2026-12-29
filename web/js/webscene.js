// Animated state of the spider web view: which commits are out, the ones that
// just appeared, and the author avatars. Pure module (no DOM).

import { MIN_SCALE } from "./camera.js";

export const BIRTH_SEC = 0.9; // glow of a new commit
export const DRAW_SEC = 0.35; // time to spin a new thread
const IDLE_SEC = 3; // an avatar fades after this long without a commit
const FADE_PER_SEC = 2.5;
const MOVE_RATE = 7;
const MAX_BIRTHS = 400; // per jump and at any time
const MAX_AVATARS = 12; // the most recently active authors
const JUMP = 100; // a bigger step is a jump: only the authors at its end appear
export const AVATAR_LIFT = 16; // world units between an avatar and its commit, outwards

export function createWebScene() {
  return { time: 0, shown: 0, births: new Map(), avatars: new Map() };
}

function perch(web, i) {
  const r = web.r[i] + AVATAR_LIFT;
  return { x: r * Math.cos(web.angle[i]), y: r * Math.sin(web.angle[i]) };
}

/**
 * Show the first `n` commits.
 * @param {{hidden: Set<number>, effects: boolean}} opts  effects=false (reduced
 *   motion, or a jump backwards) shows commits without animating them
 * @returns {boolean} true if anything changed
 */
export function showCommits(scene, web, commits, n, { hidden, effects }) {
  n = Math.max(0, Math.min(commits.length, Math.floor(n)));
  if (n === scene.shown) return false;
  if (n < scene.shown) {
    scene.births.clear();
    for (const [id, a] of scene.avatars) if (a.at >= n) scene.avatars.delete(id);
  } else {
    const jump = n - scene.shown > JUMP;
    if (jump) scene.avatars.clear();
    for (let i = Math.max(scene.shown, n - (jump ? JUMP : MAX_BIRTHS)); i < n; i++) {
      if (effects) scene.births.set(i, scene.time);
      const id = commits[i].a;
      if (hidden.has(id)) continue;
      const a = scene.avatars.get(id);
      if (a) {
        a.at = i;
        a.last = scene.time;
      } else {
        scene.avatars.set(id, { id, at: i, last: scene.time, alpha: 0, ...perch(web, i) });
      }
    }
    const byRecency = [...scene.avatars.values()].sort((p, q) => q.at - p.at);
    for (const a of byRecency.slice(MAX_AVATARS)) a.last = -Infinity; // fades out
    // A Map keeps insertion order, so the first keys are the oldest.
    for (const k of scene.births.keys()) {
      if (scene.births.size <= MAX_BIRTHS) break;
      scene.births.delete(k);
    }
  }
  scene.shown = n;
  return true;
}

/** Advance by dt seconds. `still` (reduced motion) moves everything to its place at once. */
export function stepWeb(scene, web, dt, still = false) {
  scene.time += dt;
  for (const [i, born] of scene.births) if (still || scene.time - born > BIRTH_SEC) scene.births.delete(i);
  const k = still ? 1 : 1 - Math.exp(-MOVE_RATE * dt);
  for (const [id, a] of scene.avatars) {
    const p = perch(web, a.at);
    a.x += (p.x - a.x) * k;
    a.y += (p.y - a.y) * k;
    const target = scene.time - a.last < IDLE_SEC ? 1 : 0;
    const d = still ? 1 : FADE_PER_SEC * dt;
    a.alpha = a.alpha < target ? Math.min(1, a.alpha + d) : Math.max(target, a.alpha - d);
    if (target === 0 && a.alpha === 0) scene.avatars.delete(id);
  }
}

const MARGIN = 34; // screen pixels around the web, for avatars at the edge

/**
 * Camera that holds everything shown so far.
 * @param {number} right  width in pixels that a panel covers on the right
 */
export function fitWeb(web, shown, w, h, right = 0) {
  const radius = Math.max(60, (shown > 0 ? web.r[shown - 1] : 0) + AVATAR_LIFT);
  const scale = Math.max(MIN_SCALE, (Math.min(w - right, h) / 2 - MARGIN) / radius);
  return { x: right / 2 / scale, y: 0, scale };
}

/** The shown commit nearest to a world point, within `max` world units, or -1. */
export function nearestCommit(web, shown, px, py, max) {
  let best = -1;
  let bestD = max * max;
  for (let i = 0; i < shown; i++) {
    const d = (web.x[i] - px) ** 2 + (web.y[i] - py) ** 2;
    if (d <= bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}
