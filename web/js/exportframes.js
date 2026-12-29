// Draws output frame i of an MP4 export. Uses the same stepping (player.js,
// galaxy.js, camera.js) and drawing (galaxyrender.js) as the live viewer, but with a
// fixed dt per frame instead of wall-clock time. No DOM: it only needs a 2D
// context, so it runs in Node with a fake one.

import { formatDate, formatMoment } from "./timeline.js";
import { fitGalaxy, step } from "./galaxy.js";
import { createPainter, drawGalaxy } from "./galaxyrender.js";
import { GALAXY_FOLLOW, followCam } from "./camera.js";
import { createView, goTo } from "./player.js";
import { positionAt } from "./exportplan.js";
import { drawHud } from "./render.js";
import { reposShown } from "./server.js";
import { createWebScene, fitWeb, showCommits, stepWeb } from "./webscene.js";
import { drawWeb } from "./webrender.js";

export const HUD_HEIGHT = 720; // frames are laid out for 720 logical pixels and scaled

const LEGEND_WIDTH = 236; // what the overlay's author list covers on the right
const CAPTION_HEIGHT = 80; // and its commit message at the bottom

/** The galaxy of files. */
function galaxyPicture({ ctx, history, hidden, plan, makeCanvas }, w, h, right) {
  const view = createView(history, plan.start);
  const painter = makeCanvas ? createPainter(makeCanvas) : null;
  const caption = right ? CAPTION_HEIGHT : 0;
  const fit = () => {
    const c = fitGalaxy(view.scene, w, h - caption, right);
    return { ...c, y: c.y + caption / 2 / c.scale };
  };
  let cam = fit();
  return {
    get applied() {
      return view.applied;
    },
    get extra() {
      if (!history.names) return `${view.files.size} files`;
      const n = reposShown(view.scene);
      return `${n} ${n === 1 ? "repository" : "repositories"}`;
    },
    move(pos, dt) {
      goTo(view, history, pos, { hidden, effects: true });
      step(view.scene, dt);
      cam = followCam(cam, fit(), dt, false, GALAXY_FOLLOW);
    },
    draw(v) {
      drawGalaxy(ctx, { ...v, cam, scene: view.scene, right, hover: null, keyBottom: right ? 96 : 14 }, painter);
    },
  };
}

/** The spider web of commits and branches. */
function webPicture({ ctx, hidden, plan, web: { graph, web, rings } }, w, h, right) {
  const { commits, branches } = graph;
  const scene = createWebScene();
  showCommits(scene, web, commits, plan.start, { hidden, effects: false });
  stepWeb(scene, web, 0, true);
  let cam = fitWeb(web, scene.shown, w, h, right);
  return {
    get applied() {
      return scene.shown;
    },
    get extra() {
      return `${web.spans.filter((s) => s.first < scene.shown).length} branches`;
    },
    move(pos, dt) {
      showCommits(scene, web, commits, pos, { hidden, effects: true });
      stepWeb(scene, web, dt);
      cam = followCam(cam, fitWeb(web, scene.shown, w, h, right), dt);
    },
    draw(v) {
      drawWeb(ctx, { ...v, cam, web, scene, commits, branches, rings, hover: -1 });
    },
  };
}

/**
 * @param {object} o
 * @param {CanvasRenderingContext2D} o.ctx  context of a width x height canvas
 * @param {{commits: object[]}} o.history  from buildHistory(); not needed with o.web
 * @param {{graph: object, web: object, rings: object[]}} [o.web]  draw the spider web
 *   of this graph (see weblayout.js) instead of the galaxy
 * @param {(w: number, h: number) => object} [o.makeCanvas]  makes canvases for the galaxy's
 *   glow; without it nothing glows
 * @param {string} o.repo
 * @param {Map<number, {name, initials, color, count}>} o.authors
 * @param {Set<number>} o.hidden  authors left out of the video
 * @param {object} o.palette  theme colors (see app.js readPalette)
 * @param {boolean} o.dark
 * @param {{start: number, commits: number, pace: number, fps: number}} o.plan
 * @param {number} o.width
 * @param {number} o.height
 * @param {boolean} o.hud  draw the overlay
 * @returns {(i: number) => void}  call with i = 0, 1, 2, ... in order
 */
export function createFrameRenderer(o) {
  const { ctx, history, repo, authors, hidden, palette, dark, plan, width, height, hud } = o;
  const dateText = !o.web && history.names ? formatMoment : formatDate; // a few days need the hour too
  const commits = o.web ? o.web.graph.commits : history.commits;
  const dpr = height / HUD_HEIGHT;
  const w = width / dpr;
  const h = HUD_HEIGHT;
  const dt = 1 / plan.fps;
  const picture = o.web ? webPicture(o, w, h, hud ? LEGEND_WIDTH : 0) : galaxyPicture(o, w, h, hud ? LEGEND_WIDTH : 0);
  const legend = [...authors]
    .filter(([id]) => !hidden.has(id))
    .sort((x, y) => y[1].count - x[1].count || x[0] - y[0])
    .map(([, a]) => a);

  // Latest commit by a visible author, for the overlay. The view only moves
  // forward during an export, so one pass over the commits is enough.
  let shown = -1;
  let scanned = 0;
  const lastVisible = () => {
    for (; scanned < picture.applied; scanned++) if (!hidden.has(commits[scanned].a)) shown = scanned;
    return shown;
  };

  let next = 0;
  return (i) => {
    if (i !== next) throw new Error(`export frames must be drawn in order: expected ${next}, got ${i}`);
    next++;
    if (i > 0) picture.move(positionAt(plan, i), dt);
    picture.draw({ w, h, dpr, palette, dark, authors, hidden });
    if (!hud) return;
    const cur = commits[Math.max(0, picture.applied - 1)];
    const k = lastVisible();
    drawHud(ctx, {
      w,
      h,
      dpr,
      palette,
      repo,
      date: cur ? dateText(cur.t) : "",
      counter: `${picture.applied} / ${commits.length} commits, ${picture.extra}`,
      commit: k >= 0 ? { msg: commits[k].msg, author: authors.get(commits[k].a) } : null,
      legend,
      frac: plan.commits > 0 ? (picture.applied - plan.start) / plan.commits : 1,
    });
  };
}
