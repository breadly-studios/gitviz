// Static checks on the page: every element the scripts look up exists, and
// the Content-Security-Policy is still the strict one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const html = read("index.html");
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

test("every $(id) used by app.js, and the -ui.js files exists in index.html", () => {
  for (const file of ["app.js", "export-ui.js", "picker-ui.js", "fetch-ui.js", "server-ui.js"]) {
    const used = [...read(file).matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
    assert.ok(used.length > 0);
    for (const id of used) assert.ok(ids.has(id), `${file} uses #${id}, which index.html lacks`);
  }
});

test("ids are unique", () => {
  const all = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(all.length, ids.size);
});

test("CSP is unchanged: no blob:, no workers, no remote origins", () => {
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.equal(csp, "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'");
});

test("export controls are labelled and the status is announced politely", () => {
  assert.match(html, /<button id="export-btn"[^>]*>Export MP4<\/button>/);
  assert.match(html, /id="x-status" role="status" aria-live="polite"/);
  for (const id of ["x-range", "x-res", "x-fps", "x-pace"]) assert.match(html, new RegExp(`<label for="${id}">`));
  assert.doesNotMatch(html, /id="x-ptext"[^>]*aria-live/, "per-frame progress is not announced");
});

test("picker controls are labelled and keyboard operable", () => {
  assert.match(html, /<button id="repos-btn" type="button"[^>]*>Repos<\/button>/);
  assert.match(html, /<label[^>]*for="picker-filter">Filter<\/label>/);
  assert.match(html, /<label[^>]*for="picker-sort">Sort<\/label>/);
  assert.match(html, /id="picker-filter"[^>]*role="combobox"[^>]*aria-controls="picker-list"/);
  assert.match(html, /<ul id="picker-list" role="listbox" aria-labelledby="picker-title">/);
  assert.match(html, /<h2 id="picker-title" tabindex="-1">/, "focus target when the list is empty");
  assert.match(html, /id="picker-status" role="status" aria-live="polite"/);
  assert.match(html, /<a id="picker-sample" href="\?data=sample\.json">/);
});

test("no file builds markup from strings", () => {
  for (const file of ["app.js", "export-ui.js", "picker-ui.js", "fetch-ui.js", "server-ui.js"]) {
    assert.doesNotMatch(read(file), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
  }
});

test("the page has an icon for tabs and home screens, and the files exist", () => {
  for (const [rel, file] of [["icon", "icon.svg"], ["apple-touch-icon", "icon-180.png"]]) {
    assert.match(html, new RegExp(`<link rel="${rel}" href="${file}"`));
    assert.ok(readFileSync(new URL(`../${file}`, import.meta.url)).length > 0);
  }
});

test("the design language comes before our own styles, with its fonts and pictures next to it", () => {
  assert.ok(html.indexOf('href="breadly/breadly.css"') > 0);
  assert.ok(html.indexOf('href="breadly/breadly.css"') < html.indexOf('href="style.css"'));
  const css = read("breadly/breadly.css");
  for (const [, file] of css.matchAll(/url\(((?:fonts|images)\/[^)]+)\)/g)) {
    assert.ok(readFileSync(new URL(`../breadly/${file}`, import.meta.url)).length > 0, file);
  }
});

test("the city behind the start page lives: its element comes first, and its script is the one of the design language", () => {
  assert.match(html, /<div class="picker-page br-backdrop"><div class="br-living" aria-hidden="true"><\/div>/);
  assert.match(html, /<script src="breadly\/breadly-living\.js" defer><\/script>/);
  assert.ok(read("breadly/breadly-living.js").includes(".br-living"));
});

test("no text has a fixed size, so all of it follows the text size of the browser", () => {
  assert.doesNotMatch(read("style.css"), /\bfont(-size)?:[^;]*\dpx/);
});

test("the days and mirrors of the whole server are labelled", () => {
  assert.match(html, /<select id="days" aria-label="[^"]+"/);
  assert.match(html, /<label[^>]*><input id="mirrors" type="checkbox" checked> Mirrors<\/label>/);
  assert.match(html, /<label[^>]*for="server-days">/);
});

test("the start page and the help link to the source code, as the license asks", () => {
  assert.equal([...html.matchAll(/<a href="https:\/\/github\.com\/[^"]+" rel="noreferrer">Source code<\/a>/g)].length, 2);
});
