// Repository picker logic: filtering, sorting, keyboard movement and display
// text. Pure module: no DOM access. Entries are the normalized items from a
// source (see sources.js): {name, commits, firstT, lastT, generatedT, ...}.

import { formatDate } from "./timeline.js";

export const SORTS = Object.freeze({ LAST: "last", NAME: "name" });
/** At most this many options are put into the page; typing narrows the rest. */
export const MAX_SHOWN = 200;
const PAGE = 10;

/** Case-insensitive substring match on the name. The query is plain text. */
export function filterEntries(entries, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return entries.slice();
  return entries.filter((e) => e.name.toLowerCase().includes(q));
}

const byName = (a, b) => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/** A sorted copy: SORTS.LAST is newest last commit first (no commits last), SORTS.NAME is A to Z. */
export function sortEntries(entries, mode) {
  if (mode === SORTS.NAME) return entries.slice().sort(byName);
  if (mode === SORTS.LAST) {
    return entries.slice().sort((a, b) => {
      const x = a.lastT ?? -Infinity;
      const y = b.lastT ?? -Infinity;
      return x !== y ? y - x : byName(a, b);
    });
  }
  throw new Error(`unknown sort mode: ${mode}`);
}

/** Filter, sort and cap. */
export function pickerView(entries, query, mode) {
  const matched = sortEntries(filterEntries(entries, query), mode);
  return { total: entries.length, matched: matched.length, shown: matched.slice(0, MAX_SHOWN) };
}

/** The repositories that "Play all" goes through: this server's own that match the filter. */
export function playlist(items, query) {
  return sortEntries(filterEntries(items.filter((e) => e.source === "local" && e.commits > 0), query), SORTS.LAST);
}

/** The one after the history that `search` shows. After the last comes the first. */
export function nextInPlaylist(list, search) {
  const data = new URLSearchParams(search).get("data");
  const i = list.findIndex((e) => new URLSearchParams(e.search).get("data") === data);
  return list.length ? list[(i + 1) % list.length] : null;
}

/** `search` with the history of `item`; the view and the playlist's filter stay. */
export function searchFor(item, search, query = null) {
  const q = new URLSearchParams(search);
  q.set("data", new URLSearchParams(item.search).get("data"));
  if (query !== null) q.set("playall", query);
  return `?${q.toString().replaceAll("%2F", "/")}`;
}

/** New active option index after a key press, or the old one for other keys. -1 means none. */
export function moveActive(i, key, count) {
  if (count <= 0) return -1;
  const clamp = (v) => Math.max(0, Math.min(count - 1, v));
  switch (key) {
    case "ArrowDown":
      return clamp(i + 1);
    case "ArrowUp":
      return clamp(i - 1);
    case "PageDown":
      return clamp(Math.max(i, 0) + PAGE);
    case "PageUp":
      return clamp(i - PAGE);
    default:
      return i;
  }
}

/** Display strings for one entry (set with textContent only). */
export function describeEntry(e) {
  const stamp = new Date(e.generatedT * 1000).toISOString().replace("T", " ").slice(0, 16);
  return {
    name: e.name,
    commits: `${e.commits} commit${e.commits === 1 ? "" : "s"}`,
    range: e.firstT === null || e.lastT === null ? "no commits" : `${formatDate(e.firstT)} to ${formatDate(e.lastT)}`,
    generated: `generated ${stamp} UTC`,
  };
}
