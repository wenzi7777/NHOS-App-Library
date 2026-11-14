/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "taps",
  name: "Tap Counter",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Counts presses and times each hold; button resets.",
  category: "rehab",
  icon: "touch",
} as const;

// Taps and holds, for finger-tapping and press-and-hold exercises. Every
// press anywhere on the sensor is counted; how long each one was held and how
// long since the one before are reported as it ends.
const touching = new Threshold(0.5);
const press = new Debounce(20);
const taps = new Counter();
const hold = new Duration();
const held = new PeakSince();
const gap = new Interval();

on("frame", () => {
  const down = press.update(touching.update(matrix.activeCells(50)));
  event("press", down);
  taps.update(down, button.pressed());
  held.update(hold.update(down), down);
  const rate = 60000 / gap.update(down);
  if (press.rose) emit("tap", taps.value);
  if (press.fell) emit("hold_ms", held.value);
  strip.pixel(0, Color.Blue, down);
  oled.text(0, "Taps", taps.value);
  oled.text(1, "Hold ms", held.value);
  oled.text(2, "Per min", rate);
});
