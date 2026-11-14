/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "fall",
  name: "Fall Detector",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Impact followed by stillness raises a fall alert.",
  category: "care",
  icon: "alert",
} as const;

// Fall: an impact, then lying still within 7 s of it for at least 2 s.
const impacting = new Threshold(2.5);
const spinning = new Threshold(15);
const still = new Duration();
const lastHit = new PeakSince();
const falling = new Threshold(0.05);

function update(): void {
  const impact = impacting.update(imu.accMag);
  event("impact", impact);
  const moving = spinning.update(imu.gyroMag);
  event("moving", moving);
  const stillS = still.update(!moving) / 1000;
  const t = uptime();
  const hitAt = lastHit.update(impact ? t : -1000000000, impact);
  const since = t - hitAt;
  const fallen = falling.update(Math.min(7 - since, stillS - 2));
  event("fallen", fallen);
  led.set(Color.Red, fallen);
  strip.pixel(8, Color.Red, fallen);
}

on("frame", update);
on("idle", update);
