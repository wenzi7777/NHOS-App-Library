/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "lr_gait",
  name: "Left/Right Symmetry",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Left/right load share and peaks; flags lasting asymmetry.",
  category: "biomechanics",
  icon: "scale",
} as const;

// Left/right symmetry: the left foot's share of the load over 60 frames,
// each side's peak, and an event when the share stays lopsided for 2 s.
const left = new Region({ rows: [0, 100], cols: [0, 50], percent: true });
const right = new Region({ rows: [0, 100], cols: [50, 100], percent: true });
const shareMean = new Mean(60);
const leaning = new Threshold(0.15);
const lopsided = new Debounce(2000);

let share = 0;

on("frame", () => {
  const l = left.sum();
  const r = right.sum();
  share = shareMean.update(l / (l + r));
  const off = lopsided.update(leaning.update(Math.abs(share - 0.5)));
  event("lopsided", off);
  if (lopsided.rose) emit("share", share);
  oled.text(0, "L peak", left.peak());
  oled.text(1, "R peak", right.peak());
  oled.bar(2, "L share", share, 0, 1);
  strip.pixel(8, Color.Red, off);
});
