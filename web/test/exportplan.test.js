import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RESOLUTIONS,
  MAX_VIDEO_SECONDS,
  TAIL_SECONDS,
  TIMESCALE,
  SIZE_WARN_BYTES,
  defaultPace,
  planExport,
  positionAt,
  bitrateFor,
  estimateBytes,
  avcLevel,
  codecCandidates,
  encoderConfig,
  pickConfig,
  isKeyFrame,
  frameTimestamp,
  sampleDuration,
  progress,
  formatDuration,
  fileName,
} from "../js/exportplan.js";

test("resolutions are even-sized 16:9 frames", () => {
  for (const [k, r] of Object.entries(RESOLUTIONS)) {
    assert.equal(r.height, Number(k));
    assert.equal(r.width % 2, 0);
    assert.equal(r.height % 2, 0);
    assert.ok(Math.abs(r.width / r.height - 16 / 9) < 0.01);
  }
  assert.deepEqual(RESOLUTIONS[720], { width: 1280, height: 720 });
  assert.deepEqual(RESOLUTIONS[1080], { width: 1920, height: 1080 });
  assert.deepEqual(RESOLUTIONS[480], { width: 854, height: 480 });
});

test("default pace gives a 30-60 s video for normal histories", () => {
  for (const n of [15, 40, 100, 999, 1234, 20000, 250000]) {
    const pace = defaultPace(n);
    const plan = planExport({ commits: n, pace, fps: 30 });
    const motion = plan.seconds - TAIL_SECONDS;
    assert.ok(motion >= 30 && motion <= 60, `${n} commits at ${pace}/s gives ${motion} s`);
  }
});

test("default pace is a readable number and has a floor for tiny histories", () => {
  assert.equal(defaultPace(0), 1);
  assert.equal(defaultPace(3), 0.5);
  const p = defaultPace(1234);
  assert.equal(Number(p.toPrecision(2)), p);
});

test("planExport counts frames, adds a tail and reports the duration", () => {
  const p = planExport({ commits: 100, pace: 10, fps: 30 });
  assert.equal(p.error, undefined);
  assert.equal(p.frames, 10 * 30 + TAIL_SECONDS * 30);
  assert.equal(p.seconds, 10 + TAIL_SECONDS);
  const q = planExport({ commits: 7, pace: 3, fps: 60 });
  assert.equal(q.frames, Math.ceil((7 / 3) * 60) + TAIL_SECONDS * 60);
});

test("planExport refuses empty ranges, bad pace and videos over the cap", () => {
  assert.match(planExport({ commits: 0, pace: 1, fps: 30 }).error, /no commits/i);
  assert.match(planExport({ commits: 10, pace: 0, fps: 30 }).error, /commits per second/i);
  assert.match(planExport({ commits: 10, pace: NaN, fps: 30 }).error, /commits per second/i);
  assert.match(planExport({ commits: 10, pace: 1, fps: 25 }).error, /frame rate/i);
  const over = planExport({ commits: 100000, pace: 10, fps: 30 });
  assert.match(over.error, /30 min/);
  // The suggested minimum pace really fits under the cap.
  const min = Number(/at least ([\d.]+)/.exec(over.error)[1]);
  const ok = planExport({ commits: 100000, pace: min, fps: 30 });
  assert.equal(ok.error, undefined);
  assert.ok(ok.seconds <= MAX_VIDEO_SECONDS);
  // Exactly at the cap is allowed.
  const edge = planExport({ commits: (MAX_VIDEO_SECONDS - TAIL_SECONDS) * 2, pace: 2, fps: 60 });
  assert.equal(edge.error, undefined);
  assert.equal(edge.frames, MAX_VIDEO_SECONDS * 60);
});

test("positionAt walks the range linearly and holds at the end", () => {
  const plan = { start: 40, commits: 100, pace: 10, fps: 30 };
  assert.equal(positionAt(plan, 0), 40);
  assert.equal(positionAt(plan, 3), 41);
  assert.equal(positionAt(plan, 30), 50);
  assert.equal(positionAt(plan, 300), 140);
  assert.equal(positionAt(plan, 360), 140);
});

test("bitrate by resolution, higher for 60 fps", () => {
  assert.equal(bitrateFor(480, 30), 2_500_000);
  assert.equal(bitrateFor(720, 30), 5_000_000);
  assert.equal(bitrateFor(1080, 30), 8_000_000);
  assert.equal(bitrateFor(1080, 60), 12_000_000);
});

test("size estimate and warning threshold", () => {
  assert.ok(Math.abs(estimateBytes(8_000_000, 60) - 60_000_000) / 60_000_000 < 0.1);
  assert.ok(estimateBytes(bitrateFor(1080, 60), MAX_VIDEO_SECONDS) > SIZE_WARN_BYTES);
  assert.ok(estimateBytes(bitrateFor(720, 30), 60) < SIZE_WARN_BYTES);
  // Even the largest allowed export stays below 4 GiB.
  assert.ok(estimateBytes(bitrateFor(1080, 60), MAX_VIDEO_SECONDS) < 2 ** 32);
});

test("AVC level is the lowest that fits frame size and macroblock rate", () => {
  assert.equal(avcLevel(854, 480, 30), 31);
  assert.equal(avcLevel(1280, 720, 30), 31);
  assert.equal(avcLevel(1280, 720, 60), 32);
  assert.equal(avcLevel(1920, 1080, 30), 40);
  assert.equal(avcLevel(1920, 1080, 60), 42);
});

test("codec candidates: High, Main, Constrained Baseline at the needed level", () => {
  assert.deepEqual(codecCandidates(1920, 1080, 30), ["avc1.640028", "avc1.4d0028", "avc1.42e028"]);
  assert.deepEqual(codecCandidates(1280, 720, 30), ["avc1.64001f", "avc1.4d001f", "avc1.42e01f"]);
});

test("encoder config asks for AVCC output, quality latency and no hardware preference", () => {
  const c = encoderConfig("avc1.640028", 1920, 1080, 30, 8_000_000);
  assert.deepEqual(c, {
    codec: "avc1.640028",
    width: 1920,
    height: 1080,
    bitrate: 8_000_000,
    framerate: 30,
    hardwareAcceleration: "no-preference",
    latencyMode: "quality",
    alpha: "discard",
    avc: { format: "avc" },
  });
});

test("pickConfig returns the first supported codec and survives probe errors", async () => {
  const seen = [];
  const probe = async (cfg) => {
    seen.push(cfg.codec);
    if (cfg.codec.startsWith("avc1.64")) throw new TypeError("bad");
    return { supported: cfg.codec.startsWith("avc1.42") };
  };
  const cfg = await pickConfig({ width: 1280, height: 720, fps: 30, bitrate: 5e6 }, probe);
  assert.equal(cfg.codec, "avc1.42e01f");
  assert.deepEqual(seen, ["avc1.64001f", "avc1.4d001f", "avc1.42e01f"]);
  assert.equal(await pickConfig({ width: 1280, height: 720, fps: 30, bitrate: 5e6 }, async () => ({ supported: false })), null);
  assert.equal(await pickConfig({ width: 1280, height: 720, fps: 30, bitrate: 5e6 }, null), null);
});

test("keyframe every 2 s, timestamps and sample durations", () => {
  assert.equal(isKeyFrame(0, 30), true);
  assert.equal(isKeyFrame(59, 30), false);
  assert.equal(isKeyFrame(60, 30), true);
  assert.equal(isKeyFrame(120, 60), true);
  assert.equal(isKeyFrame(60, 60), false);
  assert.equal(frameTimestamp(0, 30), 0);
  assert.equal(frameTimestamp(1, 30), 33333);
  assert.equal(frameTimestamp(30, 30), 1_000_000);
  assert.equal(TIMESCALE % 30, 0);
  assert.equal(TIMESCALE % 60, 0);
  assert.equal(sampleDuration(30), TIMESCALE / 30);
  assert.equal(sampleDuration(60), TIMESCALE / 60);
});

test("progress and ETA", () => {
  assert.deepEqual(progress(0, 100, 0), { percent: 0, eta: null });
  assert.deepEqual(progress(25, 100, 1000), { percent: 25, eta: 3 });
  assert.deepEqual(progress(100, 100, 4000), { percent: 100, eta: 0 });
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(61.4), "1:01");
  assert.equal(formatDuration(3725), "1:02:05");
});

test("file name is derived from the repo name and safe", () => {
  assert.equal(fileName("gitviz"), "gitviz-history.mp4");
  assert.equal(fileName("my repo/../x"), "my-repo-..-x-history.mp4");
  assert.equal(fileName(""), "gitviz-history.mp4");
  assert.equal(fileName(undefined), "gitviz-history.mp4");
  assert.equal(fileName("..."), "gitviz-history.mp4");
});
