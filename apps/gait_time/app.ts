/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "gait_time",
  name: "Gait Timing",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Stance time and stride time for every step.",
  category: "biomechanics",
  icon: "clock",
} as const;

// Stance time (foot down) and stride time (rise to rise) of every step.
const loading = new Threshold(300, 100);
const stance = new Debounce(20);
const down = new Duration();
const stanceMs = new PeakSince();
const stride = new Interval();

on("frame", () => {
  const active = stance.update(loading.update(matrix.total()));
  event("stance", active);
  stanceMs.update(down.update(active), active);
  const strideMs = stride.update(active);
  const duty = stanceMs.value / strideMs;
  if (stance.fell) emit("stance_ms", stanceMs.value);
  if (stance.rose) emit("stride_ms", strideMs);
  oled.text(0, "Stance", stanceMs.value);
  oled.text(1, "Stride", strideMs);
  oled.bar(2, "Duty", duty, 0, 1);
});
