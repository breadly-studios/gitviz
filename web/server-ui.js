// The start page's section for the whole server. DOM wiring only; the logic is in
// js/server.js.

import { MAX_DAYS, countDays, daysText } from "./js/server.js";

const $ = (id) => document.getElementById(id);
const count = (n, one, many) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** Offer 1 to 7 days in a select. */
export function fillDays(select) {
  select.replaceChildren(
    ...Array.from({ length: MAX_DAYS }, (_, i) => {
      const o = document.createElement("option");
      o.value = String(i + 1);
      const text = daysText(i + 1);
      o.textContent = text[0].toUpperCase() + text.slice(1);
      return o;
    }),
  );
  select.value = String(MAX_DAYS);
}

/**
 * @param {{load: () => Promise<object | null>, onOpen: (days: number) => void}} hooks
 *   load gets the server document, or null when there is none
 */
export function initServer(hooks) {
  const el = { root: $("server"), days: $("server-days"), go: $("server-go"), count: $("server-count") };
  let doc = null;

  function describe() {
    const n = countDays(doc, Number(el.days.value));
    el.go.disabled = n.commits === 0;
    el.count.textContent = n.commits === 0 ? "No commits in this time." : `${count(n.commits, "commit", "commits")} in ${count(n.repos, "repository", "repositories")} of ${count(n.orgs, "owner", "owners")}`;
  }

  fillDays(el.days);
  el.days.addEventListener("change", describe);
  el.go.addEventListener("click", () => hooks.onOpen(Number(el.days.value)));

  return {
    /** Ask for the latest commits, and show the section once they are there. */
    async show() {
      try {
        doc = await hooks.load();
      } catch (e) {
        doc = null;
        console.warn("The commits of the whole server are unavailable:", e);
      }
      el.root.hidden = doc === null || doc.commits.length === 0;
      if (!el.root.hidden) describe();
    },
  };
}
