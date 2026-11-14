/// <reference path="../types/nhos.d.ts" />
// Publishes each heel strike's peak to other apps (see ipc_counter.ts).

export const manifest = {
  id: "ex_heel",
  name: "Heel Publisher",
  version: "1.0.0",
  author: "wenzi7777",
  summary: "Publishes 'heel' with the strike's peak when a strike ends.",
  category: "example",
} as const;

const heel = new Region({ rows: [50, 100], cols: [0, 100], percent: true });
const strike = new Threshold(300, 100);
const peak = new PeakSince();

on("frame", () => {
  const load = heel.sum();
  strike.update(load);
  peak.update(load, strike.rose);
  if (strike.fell) app.publish("heel", peak.value);
});
