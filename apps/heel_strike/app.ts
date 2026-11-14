/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "heel_strike",
  name: "Heel Strike",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Emits heel_strike on the rear half of the mat.",
  category: "biomechanics",
  icon: "foot",
} as const;

// Heel strike: load on the rear half of the mat.
const heel = new Region({ rows: [54, 100], cols: [0, 100], percent: true });
const loading = new Threshold(40, 6);
const strike = new Debounce(30);

let heelLoad = 0;

on("frame", () => {
  heelLoad = heel.sum();
  event("heel_strike", strike.update(loading.update(heelLoad)));
});
