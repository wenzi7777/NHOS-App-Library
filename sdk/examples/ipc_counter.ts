/// <reference path="../types/nhos.d.ts" />
// Counts the strikes ipc_heel.ts publishes and shows the mean peak.

export const manifest = {
  id: "ex_counter",
  name: "Strike Counter",
  version: "1.0.0",
  author: "wenzi7777",
  summary: "Counts 'heel' messages and averages their peaks.",
  category: "example",
} as const;

let strikes = 0;
let sum = 0;

on("message", "heel", (peak) => {
  strikes += 1;
  sum += peak;
  emit("strike", peak);
  oled.text(0, "Strikes", strikes);
  oled.text(1, "Mean pk", sum / strikes);
});

on("button", () => {
  strikes = 0;
  sum = 0;
});
