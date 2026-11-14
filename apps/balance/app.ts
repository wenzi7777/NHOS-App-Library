/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "balance",
  name: "Left/Right Balance",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Normalised left-right load difference, -1 to +1.",
  category: "biomechanics",
  icon: "scale",
} as const;

// Left/right balance: the normalised difference between the two halves of
// the mat, smoothed over 30 frames. lean_left fires on a lasting lean.
const left = new Region({ rows: [0, 100], cols: [0, 46], percent: true });
const right = new Region({ rows: [0, 100], cols: [54, 100], percent: true });
const steady = new Mean(30);
const leaning = new Threshold(0.25, 0.05);
const lean = new Debounce(250);

let bias = 0;

on("frame", () => {
  const l = left.sum();
  const r = right.sum();
  bias = steady.update((l - r) / (l + r));
  event("lean_left", lean.update(leaning.update(bias)));
});
