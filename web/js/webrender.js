// Canvas drawing of the spider web view. Only touches the 2D context it is
// given; positions come from weblayout.js, animation state from webscene.js.

import { screenToWorld, worldToScreen } from "./camera.js";
import { BIRTH_SEC, DRAW_SEC } from "./webscene.js";
import { HUB } from "./weblayout.js";

const TAU = Math.PI * 2;
const AVATAR_R = 12; // screen pixels
const FONT = "Overpass, system-ui, sans-serif";
const MAX_LABELS = 14;

/** Node radius in world units: grows slowly with the number of changed files. */
export const nodeRadius = (n) => 1.8 + Math.min(2.6, Math.log2(1 + (n ?? 1)) * 0.4);

/** Branches worth naming when `shown` commits are out: those still going, latest activity first. */
export function activeBranches(web, branches, commits, shown, limit = MAX_LABELS) {
  if (shown === 0) return [];
  const latest = new Map();
  for (let i = shown - 1; i >= 0 && latest.size < limit * 4 && i > shown - 4000; i--) {
    const b = commits[i].b;
    if (!latest.has(b)) latest.set(b, i);
  }
  const out = [];
  for (const [b, i] of latest) {
    const span = web.spans[b];
    // A deleted branch ends at its merge. A live one is named until the end.
    if (b !== 0 && !branches[b].live && span.end < shown) continue;
    out.push({ branch: b, tip: i });
  }
  out.sort((p, q) => (p.branch === 0 ? -1 : q.branch === 0 ? 1 : q.tip - p.tip));
  return out.slice(0, limit);
}

/** Trace the part of a thread up to fraction f (0..1) into the current path. */
function trace(ctx, web, link, f = 1) {
  const { pts } = web;
  let o = link.start * 2;
  ctx.moveTo(pts[o], pts[o + 1]);
  const last = (link.count - 1) * f;
  for (let s = 1; s <= Math.ceil(last); s++) {
    o = (link.start + s) * 2;
    const part = Math.min(1, last - (s - 1));
    if (part >= 1) ctx.lineTo(pts[o], pts[o + 1]);
    else ctx.lineTo(pts[o - 2] + (pts[o] - pts[o - 2]) * part, pts[o - 1] + (pts[o + 1] - pts[o - 1]) * part);
  }
}

/** Number of links whose newer commit is below n; links are sorted by that commit. */
function linksBefore(links, n) {
  let lo = 0;
  let hi = links.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (links[mid].to < n) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The silk behind the commits: spokes, and date rings that sag between them. */
function drawSilk(ctx, v, frontier, px) {
  const { web, rings, palette } = v;
  const strands = web.spokes >= 8 ? web.spokes : web.spokes * Math.ceil(10 / web.spokes);
  // A web of dozens of spokes needs no more than about 36 of them drawn.
  const skip = Math.ceil(strands / 36);
  const ratio = web.spokes / strands;
  const angle = (k, r) => web.spokeAngle(k * ratio, r);
  ctx.strokeStyle = palette.silk;
  ctx.lineWidth = px;
  ctx.beginPath();
  const steps = Math.max(2, Math.ceil((web.turns * 80 * frontier) / (web.reach + HUB)) + 1);
  for (let k = 0; k < strands; k += skip) {
    for (let s = 0; s <= steps; s++) {
      const r = HUB * 0.35 + (frontier - HUB * 0.35) * (s / steps);
      const a = angle(k, r);
      if (s === 0) ctx.moveTo(r * Math.cos(a), r * Math.sin(a));
      else ctx.lineTo(r * Math.cos(a), r * Math.sin(a));
    }
  }
  // Date rings, plus plain ones where the dates leave the web too open.
  const all = [{ r: HUB }, ...rings.filter((g) => g.r <= frontier * 0.97), { r: frontier }];
  const gap = (web.reach + HUB) / 5;
  for (let r = HUB + gap; r < frontier - gap / 3; r += gap) if (!all.some((g) => Math.abs(g.r - r) < gap / 2)) all.push({ r });
  for (const { r } of all) {
    for (let k = 0; k < strands; k += skip) {
      const a0 = angle(k, r);
      const a1 = angle(Math.min(strands, k + skip), r);
      const mid = (a0 + a1) / 2;
      const sag = r * Math.cos((a1 - a0) / 2) * 0.93;
      if (k === 0) ctx.moveTo(r * Math.cos(a0), r * Math.sin(a0));
      ctx.quadraticCurveTo(sag * Math.cos(mid), sag * Math.sin(mid), r * Math.cos(a1), r * Math.sin(a1));
    }
  }
  ctx.stroke();
}

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Text on a small backdrop, unless it would cover something in `taken`. */
function label(ctx, v, taken, text, x, y, { color, bold = false, align = "left", force = false }) {
  ctx.font = `${bold ? "600 " : ""}12px ${FONT}`;
  const w = ctx.measureText(text).width + 10;
  const box = { x: align === "center" ? x - w / 2 : x, y: y - 9, w, h: 18 };
  box.x = Math.max(4, Math.min(v.w - w - 4, box.x));
  if (!force && taken.some((t) => overlaps(t, box))) return false;
  taken.push(box);
  ctx.fillStyle = v.palette.veil;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.fillStyle = color;
  ctx.textAlign = "left";
  ctx.fillText(text, box.x + 5, y + 0.5);
  return true;
}

const shorten = (s, max = 28) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} v {w, h, dpr, cam, web, scene, commits, branches, rings,
 *   palette, authors: Map, hidden: Set, hover: commit index or -1}
 */
export function drawWeb(ctx, v) {
  const { w, h, dpr, cam, web, scene, commits, branches, rings, palette, authors, hidden, hover } = v;
  const s = cam.scale;
  const px = 1 / s; // one screen pixel in world units
  const shown = scene.shown;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (w / 2 - cam.x * s), dpr * (h / 2 - cam.y * s));
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  const frontier = Math.max(HUB, shown > 0 ? web.r[shown - 1] : 0) + 6;
  drawSilk(ctx, v, frontier, px);
  if (shown === 0) return;

  const tl = screenToWorld(cam, 0, 0, w, h);
  const br = screenToWorld(cam, w, h, w, h);
  const pad = 12 + 10 * px;
  const visible = (i) => web.x[i] > tl.x - pad && web.x[i] < br.x + pad && web.y[i] > tl.y - pad && web.y[i] < br.y + pad;

  // Threads, one path per kind. The ones being spun are drawn on top.
  const count = linksBefore(web.links, shown);
  const focus = hover >= 0 ? commits[hover].b : -1;
  const layers = [
    // Many threads sweeping across a small web would hide the commits, so they thin out.
    { stroke: palette.thread, width: Math.max(0.5, 0.7 * px), alpha: Math.max(0.16, Math.min(0.85, 14 / Math.sqrt(count + 1))), pick: (l) => l.kind !== "spoke" },
    { stroke: palette.thread, width: Math.max(1, 1.1 * px), alpha: 1, pick: (l) => l.kind === "spoke" && l.branch !== 0 },
    { stroke: palette.main, width: Math.max(1.7, 1.6 * px), alpha: 1, pick: (l) => l.kind === "spoke" && l.branch === 0 },
  ];
  const spinning = [];
  for (const layer of layers) {
    ctx.beginPath();
    for (let k = 0; k < count; k++) {
      const l = web.links[k];
      if (!layer.pick(l)) continue;
      const born = scene.births.get(l.to);
      if (born !== undefined && scene.time - born < DRAW_SEC) spinning.push([l, (scene.time - born) / DRAW_SEC, layer]);
      else trace(ctx, web, l);
    }
    ctx.globalAlpha = focus >= 0 ? layer.alpha * 0.45 : layer.alpha;
    ctx.strokeStyle = layer.stroke;
    ctx.lineWidth = layer.width;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  for (const [l, f, layer] of spinning) {
    const info = authors.get(commits[l.to].a);
    ctx.strokeStyle = info && !hidden.has(commits[l.to].a) ? info.color : layer.stroke;
    ctx.lineWidth = layer.width * 1.4;
    ctx.beginPath();
    trace(ctx, web, l, f);
    ctx.stroke();
  }
  if (focus >= 0) {
    ctx.strokeStyle = palette.text;
    ctx.lineWidth = Math.max(1.5, 2 * px);
    ctx.beginPath();
    for (let k = 0; k < count; k++) if (web.links[k].branch === focus) trace(ctx, web, web.links[k]);
    ctx.stroke();
  }

  // Commits, batched by author color.
  const groups = new Map();
  for (let i = 0; i < shown; i++) {
    if (!visible(i)) continue;
    const c = commits[i];
    const color = hidden.has(c.a) ? palette.thread : authors.get(c.a)?.color ?? palette.thread;
    let g = groups.get(color);
    if (!g) groups.set(color, (g = []));
    g.push(i);
  }
  const tiny = nodeRadius(1) * s < 1.6;
  for (const [color, list] of groups) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const i of list) {
      const r = Math.max(nodeRadius(commits[i].n), 1.5 * px);
      if (tiny) ctx.rect(web.x[i] - r, web.y[i] - r, 2 * r, 2 * r);
      else {
        ctx.moveTo(web.x[i] + r, web.y[i]);
        ctx.arc(web.x[i], web.y[i], r, 0, TAU);
      }
    }
    ctx.fill();
  }

  // New commits: a glow in the author's color that settles.
  for (const [i, born] of scene.births) {
    const c = commits[i];
    if (i >= shown || hidden.has(c.a) || !visible(i)) continue;
    const info = authors.get(c.a);
    if (!info) continue;
    const f = Math.min(1, (scene.time - born) / BIRTH_SEC);
    ctx.globalAlpha = (1 - f) * 0.55;
    ctx.fillStyle = info.color;
    ctx.beginPath();
    ctx.arc(web.x[i], web.y[i], nodeRadius(c.n) + (3 + 9 * f) * Math.max(1, px), 0, TAU);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // ---- labels and avatars keep their size on screen ----
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = "middle";
  const taken = [];

  const perches = [];
  for (const a of scene.avatars.values()) {
    const info = authors.get(a.id);
    if (!info || a.alpha <= 0 || hidden.has(a.id)) continue;
    const p = worldToScreen(cam, a.x, a.y, w, h);
    if (p.x < -40 || p.y < -40 || p.x > w + 40 || p.y > h + 40) continue;
    perches.push({ a, info, p });
    taken.push({ x: p.x - AVATAR_R, y: p.y - AVATAR_R, w: AVATAR_R * 2, h: AVATAR_R * 2 });
  }
  // The most recent author is drawn on top and named first, so a name never sits
  // next to someone else's avatar where two overlap.
  perches.sort((p, q) => q.a.last - p.a.last || q.a.at - p.a.at);
  for (const { a, info, p } of perches.toReversed()) {
    const c = worldToScreen(cam, web.x[a.at], web.y[a.at], w, h);
    ctx.globalAlpha = a.alpha * 0.7;
    ctx.strokeStyle = info.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(c.x, c.y);
    ctx.stroke();
    ctx.globalAlpha = a.alpha;
    ctx.fillStyle = palette.bg;
    ctx.beginPath();
    ctx.arc(p.x, p.y, AVATAR_R + 2, 0, TAU);
    ctx.fill();
    ctx.fillStyle = info.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, AVATAR_R, 0, TAU);
    ctx.fill();
    ctx.fillStyle = info.ink ?? "#fff";
    ctx.textAlign = "center";
    ctx.font = `700 10px ${FONT}`;
    ctx.fillText(info.initials, p.x, p.y + 0.5);
  }
  for (const { a, info, p } of perches.slice(0, 8)) {
    ctx.globalAlpha = a.alpha;
    label(ctx, v, taken, shorten(info.name, 24), p.x + AVATAR_R + 3, p.y, { color: palette.text });
  }
  ctx.globalAlpha = 1;

  for (const { branch, tip } of activeBranches(web, branches, commits, shown)) {
    const p = worldToScreen(cam, web.x[tip], web.y[tip], w, h);
    if (p.x < 0 || p.y < 0 || p.x > w || p.y > h) continue;
    label(ctx, v, taken, shorten(branches[branch].name), p.x + 8, p.y + 16, { color: branch === 0 ? palette.text : palette.textDim, bold: branch === 0 });
  }

  // Dates sit halfway between the first two spokes, where the rings sag.
  for (const g of rings) {
    if (g.r > frontier) break;
    const a = web.spokeAngle(web.spokes > 1 ? 0.5 : 0.04, g.r);
    const p = worldToScreen(cam, g.r * 0.95 * Math.cos(a), g.r * 0.95 * Math.sin(a), w, h);
    if (p.x < 0 || p.y < 0 || p.x > w || p.y > h) continue;
    label(ctx, v, taken, g.label, p.x, p.y, { color: palette.textDim, align: "center" });
  }

  if (hover >= 0 && hover < shown) {
    const p = worldToScreen(cam, web.x[hover], web.y[hover], w, h);
    ctx.strokeStyle = palette.text;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(7, nodeRadius(commits[hover].n) * s + 3), 0, TAU);
    ctx.stroke();
  }
}
