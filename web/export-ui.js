// "Export MP4" dialog: options, progress, cancel and download. DOM wiring only;
// planning is in js/exportplan.js, frame drawing in js/exportframes.js, the
// encode loop in js/encode.js and the muxer in js/mp4.js.
//
// The video is rendered offline at a fixed time step per output frame, so it
// does not depend on the machine's speed. prefers-reduced-motion does not turn
// the video's animation off: exporting is an explicit request for an animated
// video, and nothing moves on this page while it runs.

import { createFrameRenderer } from "./js/exportframes.js";
import { makeCanvas } from "./canvas.js";
import { encodeVideo } from "./js/encode.js";
import {
  RESOLUTIONS,
  SIZE_WARN_BYTES,
  defaultPace,
  planExport,
  bitrateFor,
  estimateBytes,
  pickConfig,
  codecCandidates,
  progress,
  formatDuration,
  fileName,
} from "./js/exportplan.js";

const REVOKE_MS = 10_000; // keep a download URL alive long enough for the browser to start

const $ = (id) => document.getElementById(id);

function formatBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

const hasWebCodecs = () => typeof VideoEncoder === "function" && typeof VideoFrame === "function" && typeof VideoEncoder.isConfigSupported === "function";
const probe = (cfg) => VideoEncoder.isConfigSupported(cfg);

/**
 * @param {object} st  the viewer state (read live: data, commits, mode, graph, web, rings, history, applied, hidden, authors, palette, dark, reduced)
 * @param {{pause: () => void}} hooks
 * @returns {{refresh: () => void, leave: (reason: string) => void}}  call refresh()
 *   after a new history is loaded, and leave() before the page switches away
 *   from the current history (it cancels a running export and closes the dialog)
 */
export function initExport(st, hooks) {
  const el = {
    btn: $("export-btn"),
    note: $("export-note"),
    dlg: $("export"),
    range: $("x-range"),
    res: $("x-res"),
    fps: $("x-fps"),
    pace: $("x-pace"),
    hud: $("x-hud"),
    summary: $("x-summary"),
    warn: $("x-warn"),
    motion: $("x-motion"),
    prog: $("x-progress"),
    bar: $("x-bar"),
    ptext: $("x-ptext"),
    status: $("x-status"),
    start: $("x-start"),
    cancel: $("x-cancel"),
    save: $("x-save"),
    close: $("x-close"),
  };
  const fields = [el.range, el.res, el.fps, el.pace, el.hud];
  let support = "checking"; // "checking" | "yes" | message
  let running = null; // AbortController while encoding
  let result = null; // {blob, name} after a finished export
  let shownData = null; // the data the open dialog was prepared for
  let cancelReason = ""; // status text when the export is cancelled by the page, not the user

  function setUnsupported(msg) {
    support = msg;
    el.note.textContent = msg;
    el.note.hidden = false;
    refresh();
  }

  function refresh() {
    const ok = support === "yes" && !!st.data && st.commits.length > 0;
    el.btn.disabled = !ok;
    if (support === "checking") el.btn.title = "Checking whether this browser can encode H.264 video";
    else if (support !== "yes") el.btn.title = support;
    else if (!ok) el.btn.title = "Load a history with at least one commit first";
    else el.btn.title = "Render the history into an H.264 MP4 video";
    if (shownData && st.data !== shownData) dataChanged();
  }

  // A new file was loaded while the dialog is open. A running export would
  // still finish with the old history, but its options and the page no longer
  // match it, so it is cancelled cleanly; an idle dialog just updates.
  function dataChanged() {
    shownData = st.data;
    dropResult();
    if (running) {
      cancelReason = "Export cancelled because a new file was loaded.";
      running.abort();
    } else if (el.dlg.open) {
      prepareOptions();
    }
  }

  if (!hasWebCodecs()) {
    setUnsupported("MP4 export needs WebCodecs (VideoEncoder), which this browser does not provide.");
  } else {
    const { width, height } = RESOLUTIONS[720];
    pickConfig({ width, height, fps: 30, bitrate: bitrateFor(720, 30) }, probe).then(
      (cfg) => {
        if (cfg) {
          support = "yes";
          refresh();
        } else setUnsupported("MP4 export is unavailable: this browser cannot encode H.264 video.");
      },
      (e) => setUnsupported(`MP4 export is unavailable: ${e?.message || e}`),
    );
  }
  refresh();

  // ---------- options ----------

  function range() {
    const total = st.commits.length;
    const start = el.range.value === "from" ? Math.min(st.applied, total) : 0;
    return { start, commits: total - start };
  }

  function options() {
    const r = range();
    const height = Number(el.res.value);
    const fps = Number(el.fps.value);
    const pace = Number(el.pace.value);
    const plan = planExport({ commits: r.commits, pace, fps });
    const bitrate = bitrateFor(height, fps);
    return { ...r, ...RESOLUTIONS[height], height, fps, pace, plan, bitrate, hud: el.hud.checked };
  }

  function showWarn(msg) {
    el.warn.textContent = msg;
    el.warn.hidden = !msg;
  }

  function updateSummary() {
    if (!st.data) return;
    const o = options();
    if (o.plan.error) {
      el.summary.textContent = `${o.commits} commits in range.`;
      showWarn(o.plan.error);
      el.start.disabled = true;
      return;
    }
    const size = estimateBytes(o.bitrate, o.plan.seconds);
    el.summary.textContent =
      `${o.commits} commits, ${o.plan.frames} frames: a ${formatDuration(o.plan.seconds)} video ` +
      `at ${o.width}x${o.height}, about ${formatBytes(size)} (${(o.bitrate / 1e6).toFixed(1)} Mbps).`;
    showWarn(size > SIZE_WARN_BYTES ? `This file will be about ${formatBytes(size)}. The browser keeps the whole video in memory until it is saved; a lower resolution or a faster pace makes it smaller.` : "");
    el.start.disabled = !!running;
  }

  function resetPace() {
    el.pace.value = String(defaultPace(range().commits));
  }

  for (const f of fields) f.addEventListener("input", updateSummary);
  el.range.addEventListener("change", () => {
    resetPace();
    updateSummary();
  });

  // ---------- dialog ----------

  function setRunning(on) {
    for (const f of fields) f.disabled = on;
    el.start.hidden = on;
    el.cancel.hidden = !on;
    el.close.hidden = on;
    el.prog.hidden = !on;
    st.exporting = on;
  }

  function dropResult() {
    result = null;
    el.save.hidden = true;
  }

  el.btn.addEventListener("click", () => {
    if (el.btn.disabled || !st.data) return;
    hooks.pause();
    dropResult();
    showWarn("");
    el.status.textContent = "";
    prepareOptions();
    shownData = st.data;
    el.dlg.showModal();
  });

  function prepareOptions() {
    if (!st.data) return;
    if (st.applied >= st.commits.length) el.range.value = "all";
    el.range.querySelector('option[value="from"]').textContent = `From commit ${st.applied} to the end`;
    el.motion.hidden = !st.reduced;
    resetPace();
    updateSummary();
  }

  el.close.addEventListener("click", () => el.dlg.close());
  el.cancel.addEventListener("click", () => running?.abort());
  // Escape must not throw away a long export by accident: use Cancel instead.
  el.dlg.addEventListener("cancel", (e) => {
    if (running) e.preventDefault();
  });
  el.dlg.addEventListener("close", () => {
    running?.abort(); // if the browser closed the dialog anyway
    dropResult(); // free the video's memory
    shownData = null;
  });

  // The page is leaving this history (for example back to the repository
  // list). A running export is cancelled through the same abort path as the
  // Cancel button, so the encoder is closed and st.exporting is reset when
  // the encode loop stops; closing the dialog also frees a finished video.
  function leave(reason) {
    if (running) {
      cancelReason = reason;
      running.abort();
    }
    if (el.dlg.open) el.dlg.close();
  }

  // ---------- export ----------

  el.start.addEventListener("click", async () => {
    if (running || !st.data) return;
    const o = options();
    if (o.plan.error) return updateSummary();
    showWarn("");
    dropResult();
    el.start.disabled = true;
    const data = st.data;
    const config = await pickConfig({ width: o.width, height: o.height, fps: o.fps, bitrate: o.bitrate }, probe).catch(() => null);
    el.start.disabled = false;
    // The dialog may have been closed, or another file loaded, while we waited.
    if (!el.dlg.open || data !== st.data || running) return;
    if (!config) {
      showWarn(`This browser cannot encode H.264 at ${o.height}p and ${o.fps} fps (tried ${codecCandidates(o.width, o.height, o.fps).join(", ")}). Choose a lower resolution or frame rate.`);
      return;
    }

    const canvas = document.createElement("canvas");
    canvas.width = o.width;
    canvas.height = o.height;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      showWarn("Could not create a drawing surface for the video.");
      return;
    }

    // Snapshot everything the video depends on, so changes on the page while
    // it encodes (theme, author filter, a newly loaded file) cannot change it halfway.
    const name = fileName(st.data.repo);
    const renderFrame = createFrameRenderer({
      ctx,
      history: st.history,
      web: st.mode === "web" ? { graph: st.graph, web: st.web, rings: st.rings } : undefined,
      repo: st.data.repo || "(unnamed repository)",
      authors: new Map([...st.authors].map(([id, a]) => [id, { ...a }])),
      hidden: new Set(st.hidden),
      palette: { ...st.palette },
      dark: st.dark,
      makeCanvas,
      plan: { start: o.start, commits: o.commits, pace: o.pace, fps: o.fps },
      width: o.width,
      height: o.height,
      hud: o.hud,
    });

    const ac = new AbortController();
    running = ac;
    cancelReason = "";
    setRunning(true);
    el.bar.value = 0;
    el.ptext.textContent = `Frame 0 of ${o.plan.frames}`;
    el.status.textContent = `Export started: ${o.plan.frames} frames, ${formatDuration(o.plan.seconds)} of video.`;
    el.cancel.focus();
    const t0 = performance.now();
    try {
      const r = await encodeVideo({
        Encoder: VideoEncoder,
        Frame: VideoFrame,
        source: canvas,
        config,
        frames: o.plan.frames,
        fps: o.fps,
        renderFrame,
        signal: ac.signal,
        onProgress: (done, total) => {
          const p = progress(done, total, performance.now() - t0);
          el.bar.value = p.percent;
          el.ptext.textContent = `Frame ${done} of ${total} (${p.percent}%)` + (p.eta === null ? "" : `, about ${formatDuration(p.eta)} left`);
        },
      });
      const blob = new Blob(r.parts, { type: "video/mp4" });
      result = { blob, name };
      running = null;
      el.status.textContent =
        `Export finished: ${name}, ${formatBytes(blob.size)}, ${formatDuration(o.plan.seconds)} ` +
        `(codec ${r.codec}, ${r.format === "avc" ? "AVCC" : "Annex B converted"}${r.reordered ? ", B-frames" : ""}${r.offset ? `, encoder timestamps offset by ${r.offset > 0 ? "+" : ""}${r.offset} frame${Math.abs(r.offset) === 1 ? "" : "s"}, normalized` : ""}). ` +
        "The download starts now; use Save MP4 to save it again.";
      setRunning(false);
      el.save.hidden = false;
      el.save.focus();
      download(result);
    } catch (e) {
      running = null;
      setRunning(false);
      updateSummary(); // before showWarn below, which it would otherwise clear
      if (e?.name === "AbortError") {
        el.status.textContent = cancelReason || "Export cancelled.";
        if (cancelReason) prepareOptions();
      } else {
        console.error("MP4 export failed:", e);
        el.status.textContent = "Export failed.";
        showWarn(`Export failed (codec ${config.codec}): ${e?.name || "Error"}: ${e?.message || e}`);
      }
      el.start.focus();
    } finally {
      running = null;
      el.start.disabled = false;
    }
  });

  // ---------- saving ----------

  function download({ blob, name }) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.hidden = true;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_MS);
  }

  el.save.addEventListener("click", async () => {
    if (!result) return;
    const r = result;
    if (typeof window.showSaveFilePicker === "function") {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: r.name, types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }] });
        const out = await handle.createWritable();
        await out.write(r.blob);
        await out.close();
        el.status.textContent = `Saved ${handle.name}.`;
        return;
      } catch (e) {
        if (e?.name === "AbortError") return; // the user closed the picker
        console.warn("Save dialog failed, falling back to a download:", e);
      }
    }
    download(r);
  });

  return { refresh, leave };
}
