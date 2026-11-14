import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compileSource } from "../lib/index.mjs";
import { FEATURE_FIELDS, IMU_FIELDS, MAG_FIELDS, OPS, minOsFor } from "../lib/opset.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const APPS = join(ROOT, "apps");
export const FIRMWARE = resolve(ROOT, "..", "NewHorizonsOS-OTA", "firmware", "newhorizons_os");

export const HEADER = `app demo {
  name    "Demo"
  version 1.0.0
  author  wenzi7777
  summary "test fixture"
}
`;

/** @param {string} body */
export function build(body) {
  return compileSource(HEADER + body);
}

/** @param {string} id */
export function loadPackage(id) {
  return JSON.parse(readFileSync(join(APPS, id, "app.nha"), "utf8"));
}

/** The v1 sysmon readout, kept as a fixture since sysmon became a panel. */
export function loadReadoutFixture() {
  return JSON.parse(readFileSync(join(ROOT, "sdk", "test", "fixtures", "readout-sysmon-v1.json"), "utf8"));
}

/** App directories containing `name`. */
export function appsWith(name) {
  return readdirSync(APPS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(APPS, entry.name, name)))
    .map((entry) => entry.name)
    .sort();
}

/**
 * @param {number[][]} valuesPerFrame
 * @param {{msStep?: number, rows?: number, cols?: number}} [shape]
 */
export function flatFrames(valuesPerFrame, { msStep = 16, rows = 1, cols } = {}) {
  return valuesPerFrame.map((values, index) => ({
    seq: 1000 + index,
    timestampMs: index * msStep,
    values,
    rows,
    cols: cols ?? values.length,
  }));
}

/** @param {unknown} value */
export const clone = (value) => structuredClone(value);

/** Deterministic PRNG (mulberry32). @param {number} seed */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A random graph the compiler could have produced: boolean consumers only
 * read boolean nodes, feature_get only reads features, gates skip forward.
 * @param {() => number} random
 */
export function randomGraph(random) {
  /** @type {Record<string, any>[]} */
  const nodes = [];
  const numeric = () => {
    const candidates = nodes.map((n, i) => [n, i]).filter(([n]) => n.op !== "emit" && n.op !== "emit_value" && n.op !== "led").map(([, i]) => i);
    return candidates[Math.floor(random() * candidates.length)];
  };
  const boolean = () => {
    const candidates = nodes.map((n, i) => [n, i]).filter(([n]) => OPS[n.op].boolean || (n.op === "feature_get" && n.field === "in_contact") || n.op === "gate").map(([, i]) => i);
    return candidates.length ? candidates[Math.floor(random() * candidates.length)] : null;
  };
  const pick = (/** @type {any[]} */ list) => list[Math.floor(random() * list.length)];
  nodes.push({ op: "features" });
  nodes.push({ op: "feature_get", in: 0, field: "in_contact" });
  nodes.push({ op: "threshold", in: [numeric()], value: 400, hysteresis: 50 });
  const count = 6 + Math.floor(random() * 18);
  let hasFeatures = true;
  while (nodes.length < count) {
    const kind = random();
    const i = nodes.length;
    if (kind < 0.12) {
      nodes.push(pick([
        { op: "total" }, { op: "peak" }, { op: "arg_max" }, { op: "row_centroid" }, { op: "col_centroid" },
        { op: "active_cells", value: 300 },
        { op: "region_sum", r0: 0, c0: 0, r1: 3, c1: 4 },
        { op: "region_peak", r0: 0, c0: 50, r1: 100, c1: 100, rel: 3 },
        { op: "region_active", r0: 0, c0: 0, r1: 50, c1: 30, rel: 1, value: 200 },
        { op: "region_row_centroid", r0: 1, c0: 1, r1: 9, c1: 9 },
        { op: "region_col_centroid", r0: 0, c0: 0, r1: 100, c1: 49, rel: 2 },
      ]));
    } else if (kind < 0.2 && hasFeatures) {
      nodes.push({ op: "feature_get", in: 0, field: pick([...FEATURE_FIELDS]) });
    } else if (kind < 0.35) {
      nodes.push({ op: pick(["add", "sub", "mul", "div", "min", "max", "mod", "atan2"]), in: [numeric(), numeric()] });
    } else if (kind < 0.42) {
      nodes.push(pick([
        { op: "abs", in: numeric() }, { op: "sqrt", in: numeric() }, { op: "delta", in: numeric(), value: random() < 0.5 ? 0 : 12.5 },
        { op: "clamp", in: numeric(), lo: -5, hi: 900 }, { op: "const", value: Math.round(random() * 1000) / 10 },
      ]));
    } else if (kind < 0.5) {
      nodes.push({ op: pick(["mean", "max_hold", "integrate"]), in: numeric(), window: 1 + Math.floor(random() * 20) });
    } else if (kind < 0.6) {
      nodes.push({ op: "threshold", in: numeric(), value: Math.round(random() * 2000), hysteresis: Math.round(random() * 100) });
    } else {
      const b = boolean();
      if (b === null) continue;
      const choice = random();
      if (choice < 0.08) nodes.push({ op: "debounce", in: b, ms: Math.floor(random() * 200) });
      else if (choice < 0.15) nodes.push({ op: "not", in: b });
      else if (choice < 0.22) nodes.push({ op: "counter", in: b, persist: random() < 0.5 ? 1 : 0 });
      else if (choice < 0.28) {
        const r = boolean();
        nodes.push({ op: "counter_reset", in: [b, r], persist: random() < 0.5 ? 1 : 0 });
      } else if (choice < 0.34) nodes.push({ op: "duration", in: b });
      else if (choice < 0.4) nodes.push({ op: "interval", in: b });
      else if (choice < 0.46) nodes.push({ op: "peak_since", in: [numeric(), b] });
      else if (choice < 0.52) nodes.push({ op: "select", in: [b, numeric(), numeric()] });
      else if (choice < 0.58) nodes.push({ op: "emit", in: b, event: `e${i}` });
      else if (choice < 0.64) nodes.push({ op: "emit_value", in: [b, numeric()], event: `v${i}`, ...(random() < 0.3 ? { fall: 1 } : {}) });
      else if (choice < 0.7) nodes.push({ op: "led", in: b, rgb: pick(["red", "green", "blue", "white"]) });
      else if (choice < 0.76) nodes.push({ op: "gate", in: [b, b], span: 1 + Math.floor(random() * 5) });
      else if (choice < 0.8) nodes.push({ op: "ext_pixel", in: b, index: Math.floor(random() * 9), rgb: pick(["red", "green", "blue"]) });
      else if (choice < 0.84) nodes.push({ op: "ext_meter", in: numeric(), lo: 0, hi: 1000 });
      else if (choice < 0.9) nodes.push({ op: "oled_text", in: numeric(), row: Math.floor(random() * 4), label: "v", digits: Math.floor(random() * 4) });
      else if (choice < 0.94) nodes.push({ op: "oled_bar", in: numeric(), row: Math.floor(random() * 4), label: "bar", lo: 0, hi: 500 });
      else nodes.push(pick([
        { op: "button" }, { op: "linked" }, { op: "battery" }, { op: "uptime" }, { op: "budget_load" }, { op: "grace_left" },
        { op: "imu", field: pick([...IMU_FIELDS]) }, { op: "mag", field: pick([...MAG_FIELDS]) },
      ]));
    }
    hasFeatures = true;
  }
  return {
    nhapp: 1,
    kind: "flow",
    manifest: {
      id: "rand",
      capabilities: ["read_matrix", "emit_event", "drive_led", "button", "display", "drive_ext_led", "tick", "power", "link", "read_imu", "read_mag", "persist"],
    },
    nodes,
  };
}


/**
 * The firmware the graph's ops need. Every compiled package now declares at
 * least v2.0.0 (the VM); this is what its nodes alone would ask for.
 * @param {Record<string, any>} pkg
 */
export const opsMinOs = (pkg) => minOsFor(pkg.nodes, pkg.manifest.capabilities ?? []);
