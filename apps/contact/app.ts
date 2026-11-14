/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "contact",
  name: "Contact Area",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Emits contact from active cell count.",
  category: "sensing",
  icon: "touch",
} as const;

// Contact: more than one cell loaded, held for 40 ms.
const touching = new Threshold(1, 0.5);
const contact = new Debounce(40);

let loadedCells = 0;

on("frame", () => {
  loadedCells = matrix.activeCells(3);
  event("contact", contact.update(touching.update(loadedCells)));
});
