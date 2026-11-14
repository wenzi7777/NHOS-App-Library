/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "compass",
  name: "Compass",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Heading and field strength; detects a nearby magnet.",
  category: "sensing",
  icon: "compass",
} as const;

// Heading and field strength from the magnetometer. A nearby magnet raises
// the field well above the earth's; each one is counted and its peak logged.
const northward = new Threshold(165);
const nearMagnet = new Threshold(150, 20);
const magnets = new Counter();
const strongest = new PeakSince();

function update(): void {
  const heading = mag.heading;
  const field = mag.strength;
  const north = northward.update(Math.abs(heading - 180));
  event("north", north);
  const magnet = nearMagnet.update(field);
  event("magnet", magnet);
  magnets.update(magnet);
  strongest.update(field, magnet);
  if (nearMagnet.fell) emit("magnet_ut", strongest.value);
  strip.meter(heading, 0, 360);
  strip.pixel(0, Color.Blue, north);
  strip.pixel(8, Color.Red, magnet);
  oled.text(0, "Heading", heading);
  oled.text(1, "Field uT", field, 1);
  oled.text(2, "Magnets", magnets.value);
}

on("frame", update);
on("idle", update);
