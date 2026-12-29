import { test } from "node:test";
import assert from "node:assert/strict";
import { screenToWorld, worldToScreen, zoomAt, panBy, followCam, MIN_SCALE, MAX_SCALE } from "../js/camera.js";

const W = 800, H = 600;
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("screen and world transforms invert each other", () => {
  const cam = { x: 10, y: -5, scale: 2.5 };
  const w = screenToWorld(cam, 123, 456, W, H);
  const s = worldToScreen(cam, w.x, w.y, W, H);
  close(s.x, 123);
  close(s.y, 456);
  const c = screenToWorld(cam, W / 2, H / 2, W, H);
  close(c.x, 10);
  close(c.y, -5);
});

test("zoomAt keeps the point under the cursor fixed", () => {
  const cam = { x: 3, y: 4, scale: 1 };
  const before = screenToWorld(cam, 100, 50, W, H);
  const z = zoomAt(cam, 100, 50, W, H, 3);
  close(z.scale, 3);
  const after = screenToWorld(z, 100, 50, W, H);
  close(after.x, before.x);
  close(after.y, before.y);
});

test("zoomAt clamps the scale", () => {
  assert.equal(zoomAt({ x: 0, y: 0, scale: 1 }, 0, 0, W, H, 1e9).scale, MAX_SCALE);
  assert.equal(zoomAt({ x: 0, y: 0, scale: 1 }, 0, 0, W, H, 1e-9).scale, MIN_SCALE);
});

test("panBy moves the world with the pointer", () => {
  const cam = { x: 0, y: 0, scale: 2 };
  const p = panBy(cam, 20, -10);
  assert.deepEqual(p, { x: -10, y: 5, scale: 2 });
});

test("followCam eases towards the target and jumps when instant", () => {
  const cam = { x: 0, y: 0, scale: 1 };
  const t = { x: 10, y: -10, scale: 2 };
  const a = followCam(cam, t, 1 / 30);
  assert.ok(a.x > 0 && a.x < 10 && a.scale > 1 && a.scale < 2);
  close(a.x, 10 * (1 - Math.exp(-3 / 30)));
  assert.deepEqual(followCam(cam, t, 1 / 30, true), t);
  assert.deepEqual(followCam(cam, t, 0), cam);
});
