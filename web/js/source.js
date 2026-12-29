// Resolve the ?data= parameter. Pure module.
// Only same-origin http(s) URLs are allowed, so the viewer never talks to
// another host (the page CSP enforces the same rule in the browser).

export const DEFAULT_DATA = "sample.json";

export function resolveDataUrl(search, pageHref) {
  const params = new URLSearchParams(search);
  const raw = params.has("data") ? params.get("data").trim() : DEFAULT_DATA;
  if (raw === "") throw new Error("The data parameter is empty.");
  let url;
  try {
    url = new URL(raw, pageHref);
  } catch {
    throw new Error(`The data parameter is not a valid URL: ${raw}`);
  }
  const page = new URL(pageHref);
  if (!/^https?:$/.test(url.protocol) || url.origin !== page.origin) {
    throw new Error(`The data URL must be on the same origin as this page: ${raw}`);
  }
  return url.href;
}
