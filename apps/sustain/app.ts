/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "sustain",
  name: "Sustained Load",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Times continuous loading; alerts after 20 minutes.",
  category: "care",
  icon: "timer",
} as const;

// Sustained load: minutes of continuous loading; an alert after 20.
const loading = new Threshold(300);
const loaded = new Debounce(30000);
const held = new Duration();
const overdue = new Threshold(20);
const alerts = new Counter();
const longest = new PeakSince();

on("frame", () => {
  const active = loaded.update(loading.update(matrix.total()));
  event("loaded", active);
  const minutes = held.update(active) / 60000;
  const late = overdue.update(minutes);
  event("overdue", late);
  alerts.update(late);
  if (overdue.rose) emit("relieve", minutes);
  longest.update(minutes, active);
  if (loaded.fell) emit("loaded_min", longest.value);
  led.set(Color.Red, late);
  strip.pixel(0, Color.Green, active);
  strip.pixel(8, Color.Red, late);
  oled.text(0, "Loaded m", minutes, 1);
  oled.text(1, "Alerts", alerts.value);
});
