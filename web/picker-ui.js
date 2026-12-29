// Repository picker: a filter box (combobox) over a listbox of repositories.
// DOM wiring only; filtering, sorting and key handling are in js/picker.js.
// Every value from the index is untrusted and is only set with textContent.

import { describeEntry, moveActive, pickerView, playlist } from "./js/picker.js";

const $ = (id) => document.getElementById(id);

/**
 * @param {{onOpen: (item: object) => void, onPlayAll: (item: object, query: string) => void}} hooks
 *   onOpen gets the chosen item (it has a `search` string such as "?data=data/<name>.json");
 *   onPlayAll gets the first one to play and the filter that picks the others
 * @returns {{show: (items: object[]) => void, hide: () => void, readonly visible: boolean}}
 */
export function initPicker(hooks) {
  const el = {
    root: $("picker"),
    title: $("picker-title"),
    filter: $("picker-filter"),
    sort: $("picker-sort"),
    list: $("picker-list"),
    status: $("picker-status"),
    playAll: $("picker-play-all"),
  };
  let items = [];
  let shown = [];
  let active = -1;

  function status(v) {
    const q = el.filter.value.trim();
    if (v.total === 0) return "No repositories to show.";
    if (v.matched === 0) return `No repository name contains "${q}".`;
    const what = q ? `${v.matched} of ${v.total} repositories match` : `${v.total} ${v.total === 1 ? "repository" : "repositories"}`;
    return v.shown.length < v.matched ? `${what}; showing the first ${v.shown.length}, type to narrow the list.` : `${what}.`;
  }

  function option(item, i) {
    const d = describeEntry(item);
    const li = document.createElement("li");
    li.id = `picker-opt-${i}`;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", "false");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = d.name;
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${d.commits} · ${d.range} · ${d.generated}`;
    li.append(name, meta);
    li.addEventListener("click", () => open(i));
    return li;
  }

  function render() {
    const v = pickerView(items, el.filter.value, el.sort.value);
    shown = v.shown;
    el.list.replaceChildren(...shown.map(option));
    el.status.textContent = status(v);
    el.playAll.hidden = playlist(items, el.filter.value).length < 2;
    setActive(shown.length ? 0 : -1);
  }

  function setActive(i) {
    const prev = el.list.children[active];
    if (prev) prev.setAttribute("aria-selected", "false");
    active = i;
    const cur = el.list.children[active];
    if (cur) {
      cur.setAttribute("aria-selected", "true");
      el.filter.setAttribute("aria-activedescendant", cur.id);
      cur.scrollIntoView?.({ block: "nearest" });
    } else {
      el.filter.removeAttribute("aria-activedescendant");
    }
  }

  function open(i) {
    const item = shown[i];
    if (item) hooks.onOpen(item);
  }

  el.playAll.addEventListener("click", () => {
    const query = el.filter.value.trim();
    const [first] = playlist(items, query);
    if (first) hooks.onPlayAll(first, query);
  });
  el.filter.addEventListener("input", render);
  el.sort.addEventListener("change", render);
  el.filter.addEventListener("keydown", (e) => {
    // Enter (and arrows) during IME composition belong to the input method.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp":
      case "PageDown":
      case "PageUp":
        e.preventDefault();
        setActive(moveActive(active, e.key, shown.length));
        break;
      case "Enter":
        e.preventDefault();
        open(active);
        break;
      case "Escape":
        if (el.filter.value) {
          e.preventDefault();
          el.filter.value = "";
          render();
        }
        break;
    }
  });

  return {
    show(list) {
      items = list;
      el.root.hidden = false;
      render();
      (items.length ? el.filter : el.title).focus();
    },
    hide() {
      el.root.hidden = true;
    },
    get visible() {
      return !el.root.hidden;
    },
  };
}
