/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "load_strip",
  name: "Load Strip",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Total load as an LED meter; contact and overload pixels.",
  category: "display",
  icon: "bars",
} as const;

// Total load on the external LED strip, with contact and overload pixels.
const touching = new Threshold(0.5);
const touch = new Debounce(30);
const overloading = new Threshold(1800);

on("frame", () => {
  const touched = touch.update(touching.update(matrix.activeCells(50)));
  event("touch", touched);
  const overload = overloading.update(matrix.peak());
  event("overload", overload);
  strip.meter(matrix.total(), 0, 20000);
  strip.pixel(0, Color.Blue, touched);
  strip.pixel(8, Color.Red, overload);
});
