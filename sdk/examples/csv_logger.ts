/// <reference path="../types/nhos.d.ts" />
// Logs one row a second to /appdata/ex_logger/load.csv while the mat is
// loaded, and keeps the session's best across reboots. Needs `storage`.

export const manifest = {
  id: "ex_logger",
  name: "Load Logger",
  version: "1.0.0",
  author: "wenzi7777",
  summary: "One CSV row a second of total, peak and contact area.",
  category: "example",
} as const;

const avg = new Mean(30);
const loaded = new Threshold(200, 50);
let lastRow = 0;
let best = 0;
let full = false;

on("start", () => {
  best = store.get("best");
});

on("frame", () => {
  const total = avg.update(matrix.total());
  loaded.update(total);
  if (total > best) best = total;
  if (loaded.value && !full && now() - lastRow >= 1000) {
    lastRow = now();
    full = !store.append("load", total, matrix.peak(), matrix.activeCells(50));
  }
  oled.text(0, "Total", total);
  oled.text(1, "Best", best);
  if (full) oled.text(2, "Full", 1);
  else oled.text(2, "Logging", loaded.value ? 1 : 0);
});

on("button", () => {
  store.clear("load");
  full = false;
});

on("stop", () => {
  store.set("best", best);
});
