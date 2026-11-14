/// <reference path="../../sdk/types/nhos.d.ts" />
export const manifest = {
  id: "features",
  name: "Feature Extractor",
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Total force, peak, contact area and centre of pressure.",
  category: "sensing",
  icon: "chart",
} as const;

// Every per-frame feature of the matrix, readable live from the Desktop, and
// a contact event.
const features = new Features();
const contact = new Debounce(40);

let totalForce = 0;
let peak = 0;
let peak01 = 0;
let peakIndex = 0;
let activeCells = 0;
let centroidRow = 0;
let centroidCol = 0;
let inContact = false;

on("frame", () => {
  features.update();
  totalForce = features.totalForce;
  peak = features.peak;
  peak01 = features.peak01;
  peakIndex = features.peakIndex;
  activeCells = features.activeCells;
  centroidRow = features.centroidRow;
  centroidCol = features.centroidCol;
  inContact = features.inContact;
  event("contact", contact.update(features.inContact));
});
