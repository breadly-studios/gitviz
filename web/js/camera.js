// 2D camera math for pan and zoom. Pure module.
// cam = {x, y, scale}: world point (x, y) is drawn at the canvas centre.

export const MIN_SCALE = 0.01;
export const MAX_SCALE = 40;

const clamp = (v) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, v));

export function screenToWorld(cam, sx, sy, w, h) {
  return { x: (sx - w / 2) / cam.scale + cam.x, y: (sy - h / 2) / cam.scale + cam.y };
}

export function worldToScreen(cam, wx, wy, w, h) {
  return { x: (wx - cam.x) * cam.scale + w / 2, y: (wy - cam.y) * cam.scale + h / 2 };
}

/** Zoom by `factor` around screen point (sx, sy), keeping it fixed. */
export function zoomAt(cam, sx, sy, w, h, factor) {
  const scale = clamp(cam.scale * factor);
  const p = screenToWorld(cam, sx, sy, w, h);
  return { x: p.x - (sx - w / 2) / scale, y: p.y - (sy - h / 2) / scale, scale };
}

/** Pan so the world follows a pointer moved by (dx, dy) screen pixels. */
export function panBy(cam, dx, dy) {
  return { x: cam.x - dx / cam.scale, y: cam.y - dy / cam.scale, scale: cam.scale };
}

export const FOLLOW_RATE = 3; // per second; how fast the auto-fit camera catches up

export const GALAXY_FOLLOW = 1.4; // slower: the galaxy never stands still

/** Ease `cam` towards `target` over dt seconds; `instant` jumps (reduced motion). */
export function followCam(cam, target, dt, instant = false, rate = FOLLOW_RATE) {
  const k = instant ? 1 : 1 - Math.exp(-rate * dt);
  return { x: cam.x + (target.x - cam.x) * k, y: cam.y + (target.y - cam.y) * k, scale: cam.scale + (target.scale - cam.scale) * k };
}
