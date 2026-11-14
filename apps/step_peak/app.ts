/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "step_peak",
  name: "Step Peak",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Peak cell and peak load of every step, as it ends.",
  category: "biomechanics",
  icon: "peak",
} as const;

// The peak cell and the peak total load of every step, as it ends.
const loading = new Threshold(300, 100);
const stance = new Debounce(20);
const cellPeak = new PeakSince();
const loadPeak = new PeakSince();

on("frame", () => {
  const total = matrix.total();
  const active = stance.update(loading.update(total));
  event("stance", active);
  cellPeak.update(matrix.peak(), active);
  loadPeak.update(total, active);
  if (stance.fell) {
    emit("step_cell", cellPeak.value);
    emit("step_load", loadPeak.value);
  }
  oled.text(0, "Cell pk", cellPeak.value);
  oled.text(1, "Load pk", loadPeak.value);
  oled.bar(2, "Cell", cellPeak.value, 0, 2000);
});
