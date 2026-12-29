// "Paste a repository URL" on the start page. The server clones and extracts
// the repository (src/gitviz/fetch.py); this file sends the URL and follows
// the job. When the server does not offer it, the form stays hidden.

const POLL_MS = 300;
const MAX_POLL_FAILURES = 5;
const EXAMPLES = ["https://github.com/pallets/click", "https://gitlab.com/gitlab-org/cli", "https://codeberg.org/forgejo/docs"];

const $ = (id) => document.getElementById(id);

/** What to tell the user about a job. */
export function describeJob(job) {
  switch (job.state) {
    case "queued":
      return "Waiting to start…";
    case "cloning":
      return job.percent === null ? "Connecting…" : `Downloading the history… ${job.percent}%`;
    case "reading":
      return "Reading commits and branches…";
    case "failed":
      return job.error || "That did not work.";
    default:
      return "";
  }
}

/**
 * @param {{fetch: typeof fetch, onReady: (key: string) => void}} hooks
 * @returns {{ready: Promise<void>, available: boolean, focus: () => void}}
 */
export function initFetch(hooks) {
  const el = { form: $("fetch-form"), url: $("fetch-url"), go: $("fetch-go"), hosts: $("fetch-hosts"), bar: $("fetch-bar"), status: $("fetch-status") };
  let available = false;

  async function call(path, body) {
    const init = { cache: "no-store", credentials: "same-origin" }; // not a secret
    if (body) Object.assign(init, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const res = await hooks.fetch(path, init);
    let value;
    try {
      value = JSON.parse(await res.text());
    } catch {
      throw new Error(`The server did not answer as expected (HTTP ${res.status}).`);
    }
    if (!res.ok) throw new Error(value.error || `The server answered with HTTP ${res.status}.`);
    return value;
  }

  const ready = call("api/config").then(
    ({ hosts }) => {
      if (!Array.isArray(hosts) || !hosts.length) return;
      available = true;
      const list = hosts.length > 1 ? `${hosts.slice(0, -1).join(", ")} and ${hosts[hosts.length - 1]}` : hosts[0];
      el.hosts.replaceChildren(`Works with public repositories on ${list}.`);
      const examples = EXAMPLES.filter((u) => hosts.includes(new URL(u).host));
      if (examples.length) el.hosts.append(" Try ", ...examples.flatMap((u, i) => [i ? ", " : "", example(u)]), ".");
      el.form.hidden = false;
    },
    () => {}, // a plain file server, or the feature is off
  );

  function example(url) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "link";
    b.textContent = new URL(url).pathname.slice(1);
    b.addEventListener("click", () => {
      if (el.go.disabled) return;
      el.url.value = url;
      run();
    });
    return b;
  }

  function show(text, { failed = false, percent } = {}) {
    // Only changes are announced, not every poll.
    if (el.status.textContent !== text) el.status.textContent = text;
    el.status.className = failed ? "warn" : "";
    el.bar.hidden = percent === undefined;
    if (percent === null) el.bar.removeAttribute("value");
    else if (percent !== undefined) el.bar.value = percent;
  }

  async function follow(job) {
    let failures = 0;
    while (job.state !== "ready" && job.state !== "failed") {
      show(describeJob(job), { percent: job.percent });
      await new Promise((r) => setTimeout(r, POLL_MS));
      try {
        job = await call(`api/fetch/${job.key}`);
        failures = 0;
      } catch (e) {
        if (++failures >= MAX_POLL_FAILURES) throw e;
      }
    }
    return job;
  }

  async function run() {
    if (el.go.disabled) return;
    el.go.disabled = true;
    try {
      show("Starting…", { percent: null });
      const job = await follow(await call("api/fetch", { url: el.url.value }));
      if (job.state === "failed") return show(describeJob(job), { failed: true });
      show("");
      el.url.value = "";
      hooks.onReady(job.key);
    } catch (e) {
      show(e instanceof TypeError ? "Could not reach the gitviz server." : e.message, { failed: true });
    } finally {
      el.go.disabled = false;
    }
  }

  el.form.addEventListener("submit", (e) => {
    e.preventDefault();
    run();
  });

  return {
    ready,
    get available() {
      return available;
    },
    focus() {
      if (available) el.url.focus();
    },
  };
}
