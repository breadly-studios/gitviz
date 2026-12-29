// Where the picker's repositories come from. Pure module: fetch is injected.
//
// A source is a plain object:
//   { id: string, label: string, list(): Promise<Item[]> }
// and an item is a normalized index entry (see repoindex.js) plus
//   { source: <source id>, search: <query string that opens it, "?data=..."> }.
// The search string must resolve through resolveDataUrl() in source.js, which
// keeps every data request on the page's own origin.
//
// Today there is one source, the local index written by the extract service.
// A later source (for example search results from another server) only needs
// to implement list(); the picker merges the items of all sources.

import { parseIndex, repoSearch } from "./repoindex.js";
import { parseData } from "./schema.js";
import { SERVER_URL } from "./server.js";

export const INDEX_URL = "data/index.json";

/** The index does not exist (HTTP 404): local development, or no repositories yet. */
export class IndexMissing extends Error {
  constructor(url) {
    super(`${url} was not found`);
    this.name = "IndexMissing";
    this.url = url;
  }
}

/**
 * A fetch that knows Doorman, the login that may sit in front of this server. When the sign-in
 * has ended, only opening the page again leads to the login page.
 */
export const signedInFetch = (fetch) => async (url, init) => {
  const res = await fetch(url, init);
  if (res.headers?.get("Doorman-Sign-In")) throw new Error("You are signed out. Reload the page to sign in again.");
  return res;
};

/** The repositories listed in data/index.json on this server. */
export function localIndexSource({ fetch, url = INDEX_URL }) {
  return {
    id: "local",
    label: `${url} on this server`,
    async list() {
      const res = await fetch(url, { cache: "no-cache", credentials: "same-origin" }); // not a secret
      if (res.status === 404) throw new IndexMissing(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
      return parseIndex(await res.text()).map((e) => ({ ...e, name: e.title, source: "local", search: repoSearch(e.name) }));
    },
  };
}

/** The recent commits of all repositories together, or null when this server has no such file. */
export async function fetchServer({ fetch, url = SERVER_URL }) {
  const res = await fetch(url, { cache: "no-cache", credentials: "same-origin" }); // not a secret
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
  return parseData(await res.text());
}

const KEY_RE = /^[a-z0-9][a-z0-9._-]{0,120}-[0-9a-f]{10}$/;

/** Path of a repository that was opened by URL. */
export function fetchedSearch(key) {
  if (typeof key !== "string" || !KEY_RE.test(key)) throw new Error("not a valid result key");
  return `?data=fetched/${key}.json`;
}

/** Repositories that were opened by URL on this server (see src/gitviz/fetch.py). */
export function fetchedSource({ fetch, url = "api/fetched" }) {
  return {
    id: "fetched",
    label: `${url} on this server`,
    async list() {
      const res = await fetch(url, { cache: "no-cache", credentials: "same-origin" }); // not a secret
      if (res.status === 404) throw new IndexMissing(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
      const rows = JSON.parse(await res.text());
      if (!Array.isArray(rows)) throw new Error("the list of opened repositories is not a list");
      return rows.map((e) => {
        const [firstT, lastT, generatedT] = [e.first, e.last, e.generated].map((s) => Date.parse(s) / 1000);
        if (![firstT, lastT, generatedT].every(Number.isFinite)) throw new Error("the list of opened repositories has a bad date");
        return { name: `${e.host}/${e.name}`, commits: Number(e.commits), firstT, lastT, generatedT, source: "fetched", search: fetchedSearch(e.key) };
      });
    },
  };
}

/** Ask every source; one failing source does not hide the others' items. */
export async function collectSources(sources) {
  const results = await Promise.allSettled(sources.map((s) => s.list()));
  const items = [];
  const failures = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") items.push(...r.value);
    else failures.push({ source: sources[i], error: r.reason });
  });
  return { items, failures };
}

/**
 * What the page shows without ?data=:
 * "picker" when there is something to pick, "sample" when there is simply no
 * list (missing or empty), "error" when a list exists but could not be read.
 */
export function landing({ items, failures }) {
  if (items.length > 0) return "picker";
  return failures.every((f) => f.error instanceof IndexMissing) ? "sample" : "error";
}
