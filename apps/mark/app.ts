/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "mark",
  name: "Experiment Marker",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Button press records a numbered mark in the event log.",
  category: "research",
  icon: "flag",
} as const;

// Experiment marker: each button press logs a numbered mark, and the OLED
// shows the time since the last one.
const pressed = new Edge();
const marks = new Counter();
const markedAt = new PeakSince();

on("frame", () => {
  const press = pressed.update(button.pressed());
  marks.update(press);
  if (pressed.rose) emit("mark", marks.value);
  const t = uptime();
  const at = 0 - markedAt.update(0 - t, press);
  oled.text(0, "Mark", marks.value);
  oled.text(1, "Since s", t - at, 1);
});
