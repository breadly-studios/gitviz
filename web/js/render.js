// Canvas drawing shared by both views: the timeline and the overlay of the MP4
// export. Only touches the 2D context it is given.

/**
 * Timeline: commit density bars, played part highlighted, playhead.
 * @param {object} v {w, h, dpr, bars: number[], frac: number (0..1 playhead), palette}
 */
export function drawTimeline(ctx, v) {
  const { w, h, dpr, bars, frac, palette } = v;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(1, ...bars);
  const bw = w / Math.max(1, bars.length);
  const px = frac * w;
  for (let i = 0; i < bars.length; i++) {
    if (bars[i] === 0) continue;
    const bh = Math.max(2, (Math.sqrt(bars[i]) / Math.sqrt(max)) * (h - 4));
    const x = i * bw;
    ctx.fillStyle = x + bw / 2 <= px ? palette.accent : palette.edge;
    ctx.fillRect(x, h - bh, Math.max(1, bw - 1), bh);
  }
  ctx.fillStyle = palette.text;
  ctx.fillRect(Math.round(px) - 1, 0, 2, h);
}

/** Cut `text` to fit `maxW` pixels in the current font, with an ellipsis. */
function fit(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + "…";
}

function panel(ctx, palette, x, y, w, h) {
  ctx.fillStyle = palette.panel;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = palette.edge;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
}

function chip(ctx, x, y, r, { color, ink, initials: label }) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = ink ?? "#fff";
  ctx.textAlign = "center";
  ctx.font = `bold ${Math.round(r * 0.9)}px Overpass, system-ui, sans-serif`;
  ctx.fillText(label, x, y + 0.5);
  ctx.textAlign = "left";
}

const LEGEND_MAX = 12;

/**
 * Video overlay for the MP4 export: repository, date and progress (top left),
 * current commit (bottom left), author legend (right) and a progress line.
 * @param {object} v {w, h, dpr, palette, repo, date, counter, commit: {msg, author: {name, initials, color}} | null,
 *                    legend: {name, initials, color}[], frac: 0..1}
 */
export function drawHud(ctx, v) {
  const { w, h, dpr, palette, repo, date, counter, commit, legend, frac } = v;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const m = 16;

  // Top left: repository, date, counter.
  const tw = Math.min(360, w * 0.4);
  panel(ctx, palette, m, m, tw, 78);
  ctx.fillStyle = palette.accent;
  ctx.font = "600 15px Overpass, system-ui, sans-serif";
  ctx.fillText(fit(ctx, repo, tw - 24), m + 12, m + 18);
  ctx.fillStyle = palette.text;
  ctx.font = "600 22px Overpass, system-ui, sans-serif";
  ctx.fillText(date, m + 12, m + 42);
  ctx.fillStyle = palette.textDim;
  ctx.font = "13px Overpass, system-ui, sans-serif";
  ctx.fillText(fit(ctx, counter, tw - 24), m + 12, m + 64);

  // Right: author legend.
  const lw = Math.min(220, w * 0.25);
  if (legend.length) {
    const shown = legend.slice(0, LEGEND_MAX);
    const more = legend.length - shown.length;
    const rows = shown.length + (more > 0 ? 1 : 0);
    const lx = w - m - lw;
    panel(ctx, palette, lx, m, lw, 30 + rows * 24);
    ctx.fillStyle = palette.textDim;
    ctx.font = "600 11px Overpass, system-ui, sans-serif";
    ctx.fillText("AUTHORS", lx + 10, m + 15);
    shown.forEach((a, i) => {
      const y = m + 38 + i * 24;
      chip(ctx, lx + 20, y, 9, a);
      ctx.fillStyle = palette.text;
      ctx.font = "13px Overpass, system-ui, sans-serif";
      ctx.fillText(fit(ctx, a.name, lw - 44), lx + 36, y);
    });
    if (more > 0) {
      ctx.fillStyle = palette.textDim;
      ctx.font = "12px Overpass, system-ui, sans-serif";
      ctx.fillText(`+${more} more`, lx + 12, m + 38 + shown.length * 24);
    }
  }

  // Bottom left: the current commit.
  if (commit) {
    const bw = Math.min(760, w - 2 * m);
    const by = h - m - 6 - 58;
    panel(ctx, palette, m, by, bw, 58);
    chip(ctx, m + 24, by + 29, 13, commit.author);
    ctx.fillStyle = palette.text;
    ctx.font = "600 15px Overpass, system-ui, sans-serif";
    ctx.fillText(fit(ctx, commit.msg || "(no message)", bw - 60), m + 46, by + 19);
    ctx.fillStyle = palette.textDim;
    ctx.font = "13px Overpass, system-ui, sans-serif";
    ctx.fillText(fit(ctx, commit.author.name, bw - 60), m + 46, by + 41);
  }

  // Progress line along the bottom edge.
  ctx.fillStyle = palette.edge;
  ctx.fillRect(0, h - 4, w, 4);
  ctx.fillStyle = palette.accent;
  ctx.fillRect(0, h - 4, w * Math.max(0, Math.min(1, frac)), 4);
}
