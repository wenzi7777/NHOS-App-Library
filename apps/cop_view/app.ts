/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "cop_view",
  name: "Centre of Pressure",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Front/back and left/right load bias, with lean events.",
  category: "biomechanics",
  icon: "target",
} as const;

// Centre of pressure as two biases, front/back and left/right, each from -1
// to +1 and smoothed over 30 frames; a lasting lean in any direction is an event.
const front = new Region({ rows: [0, 50], cols: [0, 100], percent: true });
const back = new Region({ rows: [50, 100], cols: [0, 100], percent: true });
const left = new Region({ rows: [0, 100], cols: [0, 50], percent: true });
const right = new Region({ rows: [0, 100], cols: [50, 100], percent: true });
const fbMean = new Mean(30);
const lrMean = new Mean(30);
const leanFront = new Threshold(0.3, 0.05);
const leanBack = new Threshold(0.3, 0.05);
const leanRight = new Threshold(0.3, 0.05);
const leanLeft = new Threshold(0.3, 0.05);

let fb = 0;
let lr = 0;

on("frame", () => {
  const f = front.sum();
  const b = back.sum();
  const l = left.sum();
  const r = right.sum();
  const load = f + b;
  fb = fbMean.update((f - b) / load);
  lr = lrMean.update((r - l) / load);
  event("lean_front", leanFront.update(fb));
  event("lean_back", leanBack.update(0 - fb));
  event("lean_right", leanRight.update(lr));
  event("lean_left", leanLeft.update(0 - lr));
  oled.text(0, "Front+", fb, 2);
  oled.text(1, "Right+", lr, 2);
});
