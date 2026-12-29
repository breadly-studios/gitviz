// Draws the galaxy (galaxy.js) on a 2D canvas. The soft light comes from a
// second canvas at a quarter of the size: everything that glows is painted there
// with adding colors, and stretching it over the picture blurs it for free.

import { worldToScreen, screenToWorld } from "./camera.js";
import { starColor } from "./color.js";

const TAU = Math.PI * 2;
const FONT = "Overpass, system-ui, sans-serif";
const STAR_R = 1.45; // world units
const AVATAR_R = 10; // screen pixels
const GLOW_SCALE = 4;
const SPRITE = 64;
const MAX_FILE_LABELS = 10;
const MAX_KEY = 8; // file types in the key
const BRANCH = "#dfe8fb";
/** What a beam does: adds, changes or deletes a file. */
export const OP_COLOR = { A: "#5cf27d", M: "#ffb545", D: "#ff4d5e" };

/**
 * Holds the glow canvas and the light sprites.
 * @param {(w: number, h: number) => HTMLCanvasElement | OffscreenCanvas} makeCanvas
 */
export function createPainter(makeCanvas) {
  const sprites = new Map();
  let layer = null;
  return {
    /** A round light of one color that fades to nothing at its edge. */
    light(color) {
      let c = sprites.get(color);
      if (c) return c;
      c = makeCanvas(SPRITE, SPRITE);
      const g = c.getContext("2d");
      const half = SPRITE / 2;
      const fall = g.createRadialGradient(half, half, 0, half, half, half);
      for (const [at, alpha] of [[0, 1], [0.2, 0.62], [0.45, 0.24], [0.7, 0.07], [1, 0]]) fall.addColorStop(at, `rgba(0, 0, 0, ${alpha})`);
      g.fillStyle = fall;
      g.fillRect(0, 0, SPRITE, SPRITE);
      g.globalCompositeOperation = "source-in";
      g.fillStyle = color;
      g.fillRect(0, 0, SPRITE, SPRITE);
      sprites.set(color, c);
      return c;
    },
    /** The empty glow canvas for a picture of w x h. */
    glow(w, h) {
      const gw = Math.max(1, Math.ceil(w / GLOW_SCALE));
      const gh = Math.max(1, Math.ceil(h / GLOW_SCALE));
      layer ??= makeCanvas(gw, gh);
      if (layer.width !== gw || layer.height !== gh) {
        layer.width = gw;
        layer.height = gh;
      }
      const g = layer.getContext("2d");
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalCompositeOperation = "source-over";
      g.globalAlpha = 1;
      g.clearRect(0, 0, gw, gh);
      g.globalCompositeOperation = "lighter";
      return { g, layer };
    },
  };
}

const colorOf = (f, scene) => (f.color ??= starColor(f.ext, scene.colors));

/** The light of a change. On the server's map every star is a new commit, so its own color says more. */
const changeColor = (f, op, scene) => (scene.names ? colorOf(f, scene) : OP_COLOR[op]);

// The whole server has organizations and repositories as bodies of their own.
const BODY = { 1: { r: 6.5, least: 8 }, 2: { r: 3.6, least: 4 } }; // world units; screen pixels
const bodyRadius = (d, s) => Math.max(BODY[d.depth].r, BODY[d.depth].least / s);

/** An organization is a ringed planet, a repository a small one. */
function drawBodies(ctx, scene, s, bg, visible) {
  for (const d of scene.dirs.values()) {
    if (!BODY[d.depth] || !visible(d, 20)) continue;
    const r = bodyRadius(d, s);
    ctx.globalAlpha = d.alpha;
    const color = starColor(scene.names.typeOf(d.path), scene.colors);
    // A dark edge parts it from the branches that start here.
    for (const [size, fill] of [[r + 1.5 / s, bg], [r, color]]) {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(d.x, d.y, size, 0, TAU);
      ctx.fill();
    }
    if (d.depth !== 1) continue;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6 / s;
    ctx.beginPath();
    ctx.ellipse(d.x, d.y, r * 1.9, r * 0.6, -0.42, 0, TAU);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** A branch from folder p to folder d. It leaves p the way p itself came, which bends it. */
function traceBranch(ctx, p, d) {
  const up = p.parent;
  ctx.moveTo(p.x, p.y);
  if (!up) {
    ctx.lineTo(d.x, d.y);
    return;
  }
  const len = Math.hypot(d.x - p.x, d.y - p.y);
  const back = Math.hypot(p.x - up.x, p.y - up.y) || 1;
  const bend = (0.35 * len) / back;
  ctx.quadraticCurveTo(p.x + (p.x - up.x) * bend, p.y + (p.y - up.y) * bend, d.x, d.y);
}

function drawGlow(ctx, v, painter, visible) {
  const { w, h, cam, scene, authors, hidden } = v;
  const { g, layer } = painter.glow(w, h);
  const s = cam.scale;
  const k = 1 / GLOW_SCALE;
  g.setTransform(k * s, 0, 0, k * s, k * (w / 2 - cam.x * s), k * (h / 2 - cam.y * s));
  const light = (color, x, y, r, alpha) => {
    g.globalAlpha = Math.min(1, alpha);
    g.drawImage(painter.light(color), x - r, y - r, 2 * r, 2 * r);
  };

  // Nebulae: wide and faint, brighter where something just happened.
  const crowd = Math.min(1, 14 / Math.sqrt(scene.dirs.size + 40)); // many folders add up to white
  for (const d of scene.dirs.values()) {
    if (d.files.length === 0 && d.heat === 0) continue;
    const color = starColor(d.ext, scene.colors);
    light(color, d.x, d.y, Math.max(d.r * 3.2 + 45, 50 / s), d.alpha * crowd * (0.15 + 0.25 * d.heat));
  }

  // Branches.
  g.strokeStyle = BRANCH;
  g.lineWidth = Math.max(2.5, 7 / s);
  g.globalAlpha = 0.1;
  g.beginPath();
  for (const d of scene.dirs.values()) if (d.parent && d.alpha > 0.5) traceBranch(g, d.parent, d);
  g.stroke();

  // A halo per star, or one per disc when the stars are too small to tell apart.
  if (s > 0.55) {
    const r = Math.max(STAR_R * 3.6, 4 / s);
    const alpha = Math.min(0.34, 0.26 * s); // halos overlap more when zoomed out
    for (const f of scene.files.values()) if (visible(f)) light(colorOf(f, scene), f.x, f.y, r, f.alpha * alpha);
  } else {
    for (const d of scene.dirs.values()) if (d.files.length && visible(d, d.r)) light(starColor(d.ext, scene.colors), d.x, d.y, d.r * 1.4 + 5 / s, d.alpha * 0.4);
  }
  for (const f of scene.files.values()) if (f.flash > 0 && visible(f)) light(changeColor(f, f.op, scene), f.x, f.y, (5 + 9 * f.flash) * Math.max(1, 0.8 / s), f.flash * 0.6);
  for (const a of scene.authors.values()) {
    const info = authors.get(a.id);
    if (info && !hidden.has(a.id)) light(info.color, a.x, a.y, 38 / s, a.alpha * 0.55);
  }
  ctx.globalCompositeOperation = "lighter";
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(layer, 0, 0, layer.width * GLOW_SCALE, layer.height * GLOW_SCALE);
  ctx.globalCompositeOperation = "source-over";
}

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} v {w, h, dpr, cam, scene, palette, authors: Map, hidden: Set, hover,
 *   right: pixels covered by a panel, date: text at the top or "", keyBottom: space
 *   under the list of file types}
 * @param {object | null} painter  from createPainter(); without it nothing glows
 */
export function drawGalaxy(ctx, v, painter) {
  const { w, h, dpr, cam, scene, palette, authors, hidden, hover, right = 0, date = "" } = v;
  const s = cam.scale;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const tl = screenToWorld(cam, 0, 0, w, h);
  const br = screenToWorld(cam, w, h, w, h);
  const visible = (n, r = 0) => n.x + r > tl.x && n.x - r < br.x && n.y + r > tl.y && n.y - r < br.y;
  if (painter) drawGlow(ctx, v, painter, visible);

  ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (w / 2 - cam.x * s), dpr * (h / 2 - cam.y * s));

  // Branches: thicker where more hangs on them.
  ctx.strokeStyle = BRANCH;
  ctx.lineCap = "round";
  const tiers = [[], [], []];
  for (const d of scene.dirs.values()) if (d.parent) tiers[d.size > 200 ? 2 : d.size > 20 ? 1 : 0].push(d);
  tiers.forEach((list, i) => {
    ctx.lineWidth = [0.8, 1.3, 2][i] * Math.max(0.6, 1 / s);
    const steady = list.filter((d) => d.alpha === 1);
    ctx.globalAlpha = [0.5, 0.62, 0.75][i];
    ctx.beginPath();
    for (const d of steady) traceBranch(ctx, d.parent, d);
    ctx.stroke();
    for (const d of list) {
      if (d.alpha === 1) continue;
      ctx.globalAlpha = 0.6 * d.alpha;
      ctx.beginPath();
      traceBranch(ctx, d.parent, d);
      ctx.stroke();
    }
  });

  // Beams under the stars, so that they seem to end in them.
  ctx.globalCompositeOperation = "lighter";
  ctx.lineWidth = 1.3 / s;
  for (const b of scene.beams) {
    const a = scene.authors.get(b.author);
    const f = scene.files.get(b.path);
    if (!a || !f || hidden.has(b.author)) continue;
    ctx.globalAlpha = Math.max(0, b.life) * 0.55 * Math.max(a.alpha, 0.3);
    ctx.strokeStyle = changeColor(f, b.op, scene);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(f.x, f.y);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = "source-over";

  // Stars, one path per color; squares when they are only a pixel wide.
  const r = Math.max(STAR_R, 0.6 / s);
  const round = r * s > 1.1;
  const dot = (f, size) => {
    if (!round) return ctx.rect(f.x - size, f.y - size, 2 * size, 2 * size);
    ctx.moveTo(f.x + size, f.y);
    ctx.arc(f.x, f.y, size, 0, TAU);
  };
  const groups = new Map();
  const special = [];
  for (const f of scene.files.values()) {
    if (!visible(f)) continue;
    if (f.alpha < 1 || f.flash > 0) {
      special.push(f);
      continue;
    }
    const c = colorOf(f, scene);
    const g = groups.get(c);
    if (g) g.push(f);
    else groups.set(c, [f]);
  }
  ctx.globalAlpha = 1;
  for (const [c, list] of groups) {
    ctx.fillStyle = c;
    ctx.beginPath();
    for (const f of list) dot(f, r);
    ctx.fill();
  }
  for (const f of special) {
    ctx.globalAlpha = f.alpha;
    ctx.fillStyle = colorOf(f, scene);
    ctx.beginPath();
    dot(f, r);
    ctx.fill();
    if (f.flash === 0) continue;
    ctx.globalAlpha = f.alpha * f.flash;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    dot(f, r * (1 + 0.7 * f.flash));
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  if (scene.names) drawBodies(ctx, scene, s, palette.bg, visible);

  drawText(ctx, v, visible);
  if (w >= 600) drawFileKey(ctx, v);
  if (date) {
    ctx.font = `600 15px ${FONT}`;
    ctx.textAlign = "center";
    ctx.fillStyle = palette.text;
    ctx.fillText(date, (w - right) / 2, 22);
  }
  if (hover) {
    const p = worldToScreen(cam, hover.x, hover.y, w, h);
    ctx.strokeStyle = palette.text;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(6, r * s + 3), 0, TAU);
    ctx.stroke();
    ctx.font = `12px ${FONT}`;
    ctx.textAlign = "left";
    const text = fitText(ctx, scene.names?.title(hover.path) ?? (hover.path || "/"), w - 24);
    const tw = ctx.measureText(text).width;
    const x = Math.max(6, Math.min(p.x + 10, w - tw - 12));
    const y = Math.max(14, p.y - 16);
    ctx.fillStyle = palette.panel;
    ctx.fillRect(x - 4, y - 10, tw + 8, 20);
    ctx.fillStyle = palette.text;
    ctx.fillText(text, x, y);
  }
}

function fitText(ctx, text, most) {
  while (text.length > 1 && ctx.measureText(text).width > most) text = `${text.slice(0, Math.floor(text.length * 0.9) - 1)}…`;
  return text;
}

/** Which color is which file type, the most common ones first. */
function drawFileKey(ctx, { h, scene, palette, keyBottom = 14 }) {
  const counts = new Map();
  for (const d of scene.dirs.values()) for (const [e, n] of d.exts) if (n > 0) counts.set(e, (counts.get(e) ?? 0) + n);
  const top = [...counts].sort((p, q) => q[1] - p[1] || (p[0] < q[0] ? -1 : 1)).slice(0, MAX_KEY);
  ctx.font = `12px ${FONT}`;
  ctx.textAlign = "left";
  top.forEach(([ext, n], i) => {
    const y = h - keyBottom - 8 - (top.length - 1 - i) * 18;
    ctx.fillStyle = starColor(ext, scene.colors);
    ctx.beginPath();
    ctx.arc(20, y, 4, 0, TAU);
    ctx.fill();
    ctx.fillStyle = palette.textDim;
    ctx.fillText(`${scene.names ? scene.names.type(ext) : ext ? `.${ext.slice(0, 14)}` : "other"}  ${n}`, 32, y);
  });
}

/** Authors, then names of files and folders where there is room for them. */
function drawText(ctx, v, visible) {
  const { w, h, dpr, cam, scene, palette, authors, hidden } = v;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = "middle";
  const taken = [];
  const free = (box) => !taken.some((t) => t.x < box.x + box.w && box.x < t.x + t.w && t.y < box.y + box.h && box.y < t.y + t.h);
  const write = (text, x, y, color, alpha, { font = `11px ${FONT}`, center = false } = {}) => {
    ctx.font = font;
    const tw = ctx.measureText(text).width;
    const box = { x: center ? x - tw / 2 : x, y: y - 8, w: tw, h: 16 };
    if (box.x < 0 || box.x + tw > w || !free(box)) return false;
    taken.push(box);
    ctx.textAlign = "left";
    // A dark copy underneath keeps the text readable on bright discs.
    ctx.globalAlpha = alpha * 0.85;
    ctx.strokeStyle = palette.bg;
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.strokeText(text, box.x, y);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillText(text, box.x, y);
    return true;
  };

  const people = [];
  for (const a of scene.authors.values()) {
    const info = authors.get(a.id);
    if (!info || a.alpha <= 0 || hidden.has(a.id)) continue;
    const p = worldToScreen(cam, a.x, a.y, w, h);
    if (p.x < -20 || p.y < -20 || p.x > w + 20 || p.y > h + 20) continue;
    people.push({ a, info, p });
    taken.push({ x: p.x - AVATAR_R, y: p.y - AVATAR_R, w: 2 * AVATAR_R, h: 2 * AVATAR_R });
  }
  // The latest one is drawn on top and named first.
  people.sort((p, q) => q.a.last - p.a.last || p.a.id - q.a.id);
  for (const { a, info, p } of people.toReversed()) {
    ctx.globalAlpha = a.alpha;
    ctx.fillStyle = info.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, AVATAR_R, 0, TAU);
    ctx.fill();
    ctx.fillStyle = info.ink ?? "#fff";
    ctx.textAlign = "center";
    ctx.font = `700 10px ${FONT}`;
    ctx.fillText(info.initials, p.x, p.y + 0.5);
  }
  for (const { a, info, p } of people) write(info.name, p.x, p.y + AVATAR_R + 9, palette.text, a.alpha, { font: `600 12px ${FONT}`, center: true });

  const dirs = [...scene.dirs.values()].filter((d) => d.path && d.target === 1 && visible(d));
  dirs.sort((p, q) => p.depth - q.depth || q.size - p.size);
  const name = (path) => scene.names?.label(path) ?? path.slice(path.lastIndexOf("/") + 1);
  // Organizations and repositories stand out from branches.
  const styles = scene.names ? { 1: { size: 15, weight: 700, color: palette.text }, 2: { size: 12, weight: 600, color: palette.text } } : {};
  let left = Math.max(8, Math.min(26, Math.round(w / 45)));
  for (const d of dirs) {
    if (left === 0) break;
    const p = worldToScreen(cam, d.x, d.y, w, h);
    const style = styles[d.depth];
    const r = style ? bodyRadius(d, cam.scale) : d.r;
    const font = style ? `${style.weight} ${style.size}px ${FONT}` : undefined;
    if (write(name(d.path), p.x, p.y - r * cam.scale - 9, style?.color ?? palette.textDim, d.alpha * 0.9, { center: true, font })) left--;
  }

  const fresh = [...scene.files.values()].filter((f) => f.flash > 0.15 && visible(f)).sort((p, q) => q.flash - p.flash);
  let names = MAX_FILE_LABELS;
  for (const f of fresh.slice(0, 60)) {
    if (names === 0) break;
    const p = worldToScreen(cam, f.x, f.y, w, h);
    if (write(name(f.path), p.x + 7, p.y, changeColor(f, f.op, scene), Math.min(1, f.flash * 1.5))) names--;
  }
  ctx.globalAlpha = 1;
}
