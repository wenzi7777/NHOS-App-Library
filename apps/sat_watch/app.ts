/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "sat_watch",
  name: "Saturation Watch",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Flags cells reading at the readout ceiling while it happens.",
  category: "research",
  icon: "alert",
} as const;

// Saturation: cells reading at the readout ceiling. Each episode is counted;
// its worst cell count and its length are logged as it ends.
const clippingNow = new Threshold(0.5);
const clipping = new Debounce(50);
const episodes = new Counter();
const worst = new PeakSince();
const lasting = new Duration();
const length = new PeakSince();

on("frame", () => {
  const clipped = matrix.activeCells(1050);
  const active = clipping.update(clippingNow.update(clipped));
  event("clipping", active);
  episodes.update(active);
  worst.update(clipped, active);
  length.update(lasting.update(active), active);
  if (clipping.fell) {
    emit("clip_cells", worst.value);
    emit("clip_ms", length.value);
  }
  led.set(Color.Red, active);
  strip.pixel(8, Color.Red, active);
  oled.text(0, "Clipped", clipped);
  oled.text(1, "Peak", matrix.peak());
  oled.text(2, "Episodes", episodes.value);
});
