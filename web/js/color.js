// Stable author colors and initials. Pure module.

const GOLDEN_ANGLE = 137.50776405003785;

/**
 * Hue for an author id. Multiplicative (golden-angle) hash: deterministic,
 * and consecutive ids land far apart on the color wheel.
 */
export function authorHue(id) {
  const h = (id * GOLDEN_ANGLE + 200) % 360;
  return Math.floor(h < 0 ? h + 360 : h);
}

/** CSS color for an author; lighter on dark backgrounds, darker on light ones. */
export function authorColor(id, dark) {
  const h = authorHue(id);
  return dark ? `hsl(${h} 75% 62%)` : `hsl(${h} 70% 40%)`;
}

// Eight hues that stay apart for color-blind readers when next to each other,
// stepped for a light and for a dark background. Order matters.
const HUES = {
  light: ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"],
  dark: ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"],
};
const OTHERS = { light: "#737b88", dark: "#8d96a5" };

/** Black or white, whichever reads better on a #rrggbb color. */
export function inkOn(hex) {
  const lin = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
  return 1.05 / (lum + 0.05) >= (lum + 0.05) / 0.05 ? "#ffffff" : "#000000";
}

/**
 * Colors for authors, given their ids from most to fewest commits: the first
 * eight get a hue of their own, everyone else shares a gray. More hues could
 * not be told apart anyway; names, initials and the hover card cover the rest.
 * @returns {Map<number, {color: string, ink: string}>}
 */
export function rankedColors(ids, dark) {
  const mode = dark ? "dark" : "light";
  return new Map(
    ids.map((id, i) => {
      const color = HUES[mode][i] ?? OTHERS[mode];
      return [id, { color, ink: inkOn(color) }];
    }),
  );
}

/** One or two uppercase initials (first and last word); "?" if none. */
export function initials(name) {
  const words = String(name ?? "")
    .split(/[\s._\-@]+/u)
    .filter(Boolean);
  if (words.length === 0) return "?";
  const first = (w) => Array.from(w)[0].toUpperCase();
  if (words.length === 1) return first(words[0]);
  return first(words[0]) + first(words[words.length - 1]);
}

/** Extension of the last path segment, lowercased ("" if none or dotfile). */
export function extension(path) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Stable 32-bit FNV-1a hash of a string. */
export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Ten bright hues, ordered so that the commonest file types are easy to tell apart.
export const STARS = ["#5fd4ff", "#ffd45c", "#ff6f91", "#7df29a", "#b79bff", "#ff9a4d", "#4be0c3", "#f58bff", "#c5ec5a", "#7f9cff"];

/** Colors for the file types that a history touches most. @returns {Map<string, string>} */
export function starColors(commits) {
  const paths = new Set();
  for (const c of commits) for (const ch of c.changes) paths.add(ch[1]);
  const counts = new Map();
  for (const p of paths) {
    const e = extension(p);
    if (e) counts.set(e, (counts.get(e) ?? 0) + 1);
  }
  const top = [...counts].sort((p, q) => q[1] - p[1] || (p[0] < q[0] ? -1 : 1)).slice(0, STARS.length);
  return new Map(top.map(([e], i) => [e, STARS[i]]));
}

/** Color of a file's star: from `colors` or else by hash, near white without an extension. */
export function starColor(ext, colors) {
  return ext === "" ? "#e4ebfa" : colors?.get(ext) ?? `hsl(${hashString(ext) % 360} 85% 68%)`;
}
