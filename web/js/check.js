// Small checks shared by the validators. Pure module.

// JavaScript Date covers +-8.64e15 ms, i.e. +-8.64e12 seconds. Anything
// outside that cannot be formatted and would break the timeline.
export const MAX_ABS_T = 8.64e12;

export const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
