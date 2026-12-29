// Planning math for the MP4 export: frame counts, pacing, caps, bitrate,
// H.264 codec selection and progress. Pure module (no DOM, no WebCodecs).

/** Output sizes; keys are the frame height. 854 keeps 480p even-sized for H.264. */
export const RESOLUTIONS = Object.freeze({
  480: Object.freeze({ width: 854, height: 480 }),
  720: Object.freeze({ width: 1280, height: 720 }),
  1080: Object.freeze({ width: 1920, height: 1080 }),
});
export const FPS_OPTIONS = Object.freeze([30, 60]);
export const MAX_VIDEO_SECONDS = 30 * 60; // hard cap on the output length
export const TAIL_SECONDS = 2; // hold the last frame so the animations can settle
export const TARGET_SECONDS = 45; // default pace aims for a video of about this length
export const MIN_DEFAULT_PACE = 0.5; // commits/second; tiny histories give short videos
export const KEYFRAME_SECONDS = 2;
export const TIMESCALE = 90000; // MP4 media ticks per second, divisible by 30 and 60
export const SIZE_WARN_BYTES = 1024 ** 3;

const BITRATES = { 480: 2_500_000, 720: 5_000_000, 1080: 8_000_000 };

/** Commits per second so the range plays in about TARGET_SECONDS, rounded to 2 significant digits. */
export function defaultPace(commits) {
  if (!(commits > 0)) return 1;
  const pace = Number((commits / TARGET_SECONDS).toPrecision(2));
  return Math.max(MIN_DEFAULT_PACE, pace);
}

/**
 * Frames and duration for `commits` commits at `pace` commits/second.
 * @returns {{frames: number, seconds: number, error?: string}}
 */
export function planExport({ commits, pace, fps }) {
  if (!FPS_OPTIONS.includes(fps)) return { frames: 0, seconds: 0, error: `Unsupported frame rate ${fps}; use ${FPS_OPTIONS.join(" or ")} fps.` };
  if (!(commits > 0)) return { frames: 0, seconds: 0, error: "There are no commits in this range to export." };
  if (!(pace > 0) || !Number.isFinite(pace)) return { frames: 0, seconds: 0, error: "Commits per second must be a number greater than 0." };
  const frames = Math.ceil((commits / pace) * fps) + TAIL_SECONDS * fps;
  const seconds = frames / fps;
  if (frames > MAX_VIDEO_SECONDS * fps) {
    const min = Math.ceil((commits / (MAX_VIDEO_SECONDS - TAIL_SECONDS)) * 100) / 100;
    return {
      frames,
      seconds,
      error: `The video would be ${formatDuration(seconds)} long; the limit is ${MAX_VIDEO_SECONDS / 60} min. Use at least ${min} commits per second.`,
    };
  }
  return { frames, seconds };
}

/** Playhead (in commits, fractional) for output frame i. plan: {start, commits, pace, fps}. */
export function positionAt(plan, i) {
  return plan.start + Math.min(plan.commits, (i * plan.pace) / plan.fps);
}

/** Target bitrate in bits/second: 2.5 / 5 / 8 Mbps for 480p / 720p / 1080p, x1.5 at 60 fps. */
export function bitrateFor(height, fps) {
  const base = BITRATES[height] ?? BITRATES[720];
  return fps > 30 ? Math.round(base * 1.5) : base;
}

/** Rough output size in bytes (container overhead is well under 1%). */
export function estimateBytes(bitrate, seconds) {
  return Math.ceil((bitrate * seconds) / 8);
}

// H.264 levels (Table A-1): level_idc, max frame size and max rate in macroblocks.
const LEVELS = [
  [30, 1620, 40500],
  [31, 3600, 108000],
  [32, 5120, 216000],
  [40, 8192, 245760],
  [42, 8704, 522240],
  [50, 22080, 589824],
  [51, 36864, 983040],
];

/** Lowest H.264 level_idc that fits the frame size and frame rate. */
export function avcLevel(width, height, fps) {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  for (const [idc, fs, rate] of LEVELS) if (mbs <= fs && mbs * fps <= rate) return idc;
  return 51;
}

/** Codec strings to try, best first: High, Main, Constrained Baseline. */
export function codecCandidates(width, height, fps) {
  const lv = avcLevel(width, height, fps).toString(16).padStart(2, "0");
  return [`avc1.6400${lv}`, `avc1.4d00${lv}`, `avc1.42e0${lv}`];
}

/** VideoEncoder config. `avc.format: "avc"` gives length-prefixed samples plus an avcC description. */
export function encoderConfig(codec, width, height, fps, bitrate) {
  return {
    codec,
    width,
    height,
    bitrate,
    framerate: fps,
    hardwareAcceleration: "no-preference",
    latencyMode: "quality",
    alpha: "discard",
    avc: { format: "avc" },
  };
}

/**
 * First supported encoder config, or null.
 * @param {(cfg: object) => Promise<{supported: boolean}>} isConfigSupported  VideoEncoder.isConfigSupported
 */
export async function pickConfig({ width, height, fps, bitrate }, isConfigSupported) {
  if (typeof isConfigSupported !== "function") return null;
  for (const codec of codecCandidates(width, height, fps)) {
    const cfg = encoderConfig(codec, width, height, fps, bitrate);
    try {
      const r = await isConfigSupported(cfg);
      if (r?.supported) return cfg;
    } catch {
      // A malformed or unknown config throws instead of returning false; try the next one.
    }
  }
  return null;
}

export const isKeyFrame = (i, fps) => i % (fps * KEYFRAME_SECONDS) === 0;

/** VideoFrame timestamp in microseconds. */
export const frameTimestamp = (i, fps) => Math.round((i * 1_000_000) / fps);

/** Per-sample duration in TIMESCALE ticks. */
export const sampleDuration = (fps) => TIMESCALE / fps;

/** @returns {{percent: number, eta: number|null}} eta in seconds, null until something is done */
export function progress(done, total, elapsedMs) {
  const percent = total > 0 ? Math.floor((done / total) * 100) : 0;
  if (done <= 0) return { percent, eta: null };
  return { percent, eta: Math.round(((elapsedMs / done) * (total - done)) / 1000) };
}

/** Seconds as m:ss or h:mm:ss. */
export function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** `<repo>-history.mp4` with anything unusual in the name replaced. */
export function fileName(repo) {
  const safe = String(repo ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return `${safe || "gitviz"}-history.mp4`;
}
