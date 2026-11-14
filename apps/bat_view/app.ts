/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "bat_view",
  name: "Battery & Link",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Battery level, link state and time offline; low alert.",
  category: "diagnostics",
  icon: "battery",
} as const;

// Battery level, link state and how long the device has been offline, also
// while nothing streams (the idle handler). Low battery lights the LEDs.
const offline = new Duration();
const lowLevel = new Threshold(0.01);
const low = new Debounce(5000);

function update(): void {
  const pct = battery();
  const online = linked();
  const offlineS = offline.update(!online) / 1000;
  const isLow = low.update(lowLevel.update(Math.min(15 - pct, pct - 0.5)));
  event("low", isLow);
  if (low.rose) emit("low_battery", pct);
  led.set(Color.Red, isLow);
  strip.pixel(8, Color.Red, isLow);
  strip.pixel(0, Color.Green, online);
  oled.text(0, "Batt %", pct);
  oled.text(1, "Offline s", offlineS);
  oled.text(2, "Up h", uptime() / 3600, 2);
}

on("frame", update);
on("idle", update);
