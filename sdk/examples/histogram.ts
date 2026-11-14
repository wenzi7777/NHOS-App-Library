/// <reference path="../types/nhos.d.ts" />
// A histogram of the peak cell over the last few seconds, drawn as four OLED
// bars; the button clears it. Arrays and loops, nothing to grant.

export const manifest = {
  id: "ex_histogram",
  name: "Peak Histogram",
  version: "1.0.0",
  author: "wenzi7777",
  summary: "Peak pressure in 8 bins; the OLED shows the busiest four.",
  category: "example",
} as const;

const BINS = 8;
const FULL = 2000;
const bins = new Float32Array(8);
let total = 0;

function clear(): void {
  for (let i = 0; i < BINS; i++) bins[i] = 0;
  total = 0;
}

on("button", clear);

on("frame", () => {
  const peak = matrix.peak();
  if (peak < 50) return;
  const bin = Math.min(BINS - 1, Math.floor((peak / FULL) * BINS));
  bins[bin] += 1;
  total += 1;
  // Decay so old frames fade out.
  if (total > 600) {
    for (let i = 0; i < BINS; i++) bins[i] = bins[i] * 0.5;
    total = total * 0.5;
  }
  // The four bins with the most counts, top first (a small selection sort).
  let shown = 0;
  let last = 1e9;
  while (shown < 4) {
    let best = -1;
    let bestCount = -1;
    for (let i = 0; i < BINS; i++) {
      if (bins[i] > 0 && bins[i] < last && bins[i] > bestCount) {
        best = i;
        bestCount = bins[i];
      }
    }
    if (best < 0) break;
    oled.bar(shown, "%", (bestCount * 100) / Math.max(total, 1), 0, 100);
    last = bestCount;
    shown++;
  }
  emit("hist_top", (last * 100) / Math.max(total, 1));
});
