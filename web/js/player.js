// Moves a view (model state + animated scene) to a commit index. Shared by the
// interactive viewer and the MP4 export so both animate the same way.
// Pure module (no DOM).
//
// A view is {files, applied, scene}; app.js keeps these fields on its
// own state object and passes that in directly.

import { applyCommit, stateAt } from "./model.js";
import { createScene, setFiles, settle, touch } from "./galaxy.js";

export const EFFECT_COMMITS = 40; // only the last N commits of a jump get flashes and beams
export const MAX_BEAMS_PER_COMMIT = 80;
export const FORWARD_REPLAY_LIMIT = 5000; // bigger forward jumps use snapshots instead

/** A fresh view showing the state after `n` commits, with every animation at rest. */
export function createView(history, n = 0) {
  const applied = Math.max(0, Math.min(history.commits.length, Math.floor(n)));
  const view = { files: stateAt(history, applied), applied, scene: createScene(history.colors, history.names) };
  setFiles(view.scene, view.files);
  settle(view.scene);
  return view;
}

/**
 * Move the view to `n` applied commits (fractional n rounds down), animating
 * effects for short forward steps.
 * @param {{hidden: Set<number>, effects: boolean}} opts  hidden authors get no
 *   avatar, beams or flashes; effects=false (reduced motion) skips beams and flashes
 *   and puts everything in its place at once
 * @returns {boolean} true if the view changed
 */
export function goTo(view, history, n, { hidden, effects }) {
  const commits = history.commits;
  n = Math.max(0, Math.min(commits.length, Math.floor(n)));
  if (n === view.applied) return false;
  if (n > view.applied && n - view.applied <= FORWARD_REPLAY_LIMIT) {
    for (let i = view.applied; i < n; i++) applyCommit(view.files, commits[i], i);
    const changed = setFiles(view.scene, view.files);
    for (let i = Math.max(view.applied, n - EFFECT_COMMITS); i < n; i++) {
      const c = commits[i];
      if (hidden.has(c.a)) continue;
      const ch = c.changes;
      // A shortened history begins with the files from before it, which this author didn't touch.
      const first = i === 0 && c.n < ch.length ? ch.length - c.n : 0;
      for (let j = first; j < ch.length && j < first + MAX_BEAMS_PER_COMMIT; j++) touch(view.scene, ch[j][1], c.a, ch[j][0], j === first, effects);
    }
    if (!effects) settle(view.scene, changed ? 60 : 0);
  } else {
    view.files = stateAt(history, n);
    view.scene.authors.clear(); // whoever is there now may not have come yet at that commit
    setFiles(view.scene, view.files);
    settle(view.scene);
  }
  view.applied = n;
  return true;
}
