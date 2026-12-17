import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compileSource, sourceKind } from "../lib/index.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const APPS = join(ROOT, "apps");
export const FIRMWARE = resolve(ROOT, "..", "NewHorizonsOS-OTA", "firmware", "newhorizons_os");

export const HEADER = `export const manifest = { id: "demo", name: "Demo", version: "1.0.0", author: "wenzi7777", summary: "test fixture" };
`;

/**
 * Compiles an app.nhs body under a test manifest.
 * @param {string} body
 * @param {{cellCount?: number}} [options]
 */
export function build(body, options) {
  return compileSource(HEADER + body, options);
}

/** A body's frame handler alone: `build(onFrame("emit(...)"))`. @param {string} body */
export const onFrame = (body) => `on("frame", () => {\n${body}\n});\n`;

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
 * A random app.nhs the compiler accepts: stateful objects, arrays, functions,
 * loops, short-circuits and every output, spread over several handlers. Only
 * the v2.0.0 host calls (no store/ipc/device/io) so the firmware harness can
 * run it.
 * @param {() => number} random
 * @param {{handlers?: string[]}} [options]
 */
export function randomProgram(random, { handlers = ["frame", "tick", "idle", "button", "start", "stop"] } = {}) {
  const pick = (/** @type {any[]} */ list) => list[Math.floor(random() * list.length)];
  const int = (/** @type {number} */ lo, /** @type {number} */ hi) => lo + Math.floor(random() * (hi - lo + 1));
  const num = () => (random() < 0.5 ? String(int(0, 20)) : String(Math.round(random() * 20000) / 10));
  const lines = ['export const manifest = { id: "rand", name: "Random", version: "1.0.0", author: "test" };'];
  const numericObjects = [];
  const boolObjects = [];
  const objects = int(1, 6);
  for (let i = 0; i < objects; i += 1) {
    const kind = pick(["Threshold", "Debounce", "Edge", "Mean", "MaxHold", "Integrate", "Delta", "Counter", "CounterP", "Duration", "Interval", "PeakSince"]);
    const name = `o${i}`;
    const ctor = {
      Threshold: `new Threshold(${int(0, 2000)}, ${int(0, 100)})`,
      Debounce: `new Debounce(${int(0, 200)})`,
      Edge: "new Edge()",
      Mean: `new Mean(${int(1, 20)})`,
      MaxHold: `new MaxHold(${int(1, 20)})`,
      Integrate: `new Integrate(${int(1, 20)})`,
      Delta: random() < 0.5 ? "new Delta()" : `new Delta(${num()})`,
      Counter: "new Counter()",
      CounterP: "new Counter({ persist: true })",
      Duration: "new Duration()",
      Interval: "new Interval()",
      PeakSince: "new PeakSince()",
    }[kind];
    lines.push(`const ${name} = ${ctor};`);
    const takes = ["Threshold", "Mean", "MaxHold", "Integrate", "Delta", "PeakSince"].includes(kind) ? "number" : "boolean";
    (["Threshold", "Debounce", "Edge"].includes(kind) ? boolObjects : numericObjects).push({ name, kind, takes });
  }
  const hasRegion = random() < 0.5;
  if (hasRegion) lines.push(random() < 0.5
    ? `const reg = new Region({ rows: [0, ${int(0, 4)}], cols: [${int(0, 2)}, ${int(3, 6)}] });`
    : `const reg = new Region({ rows: [0, ${int(10, 100)}], cols: [${int(0, 40)}, 100], percent: true });`);
  const hasFeatures = random() < 0.4;
  if (hasFeatures) lines.push("const feat = new Features();");
  const arrayLength = int(2, 12);
  lines.push(`const arr = new Float32Array(${arrayLength});`);
  const globals = int(1, 4);
  for (let i = 0; i < globals; i += 1) lines.push(random() < 0.8 ? `let g${i} = ${num()};` : `let b${i} = ${random() < 0.5};`);
  const numGlobals = Array.from({ length: globals }, (_, i) => lines.some((l) => l.startsWith(`let g${i} `)) ? `g${i}` : null).filter(Boolean);
  const boolGlobals = Array.from({ length: globals }, (_, i) => lines.some((l) => l.startsWith(`let b${i} `)) ? `b${i}` : null).filter(Boolean);
  let events = 0;
  let loops = 0;
  /** Functions the code being generated may call (none from f0, f0 from f1). */
  let callable = ["f0", "f1"];

  /** @param {number} depth @param {string[]} locals */
  const numeric = (depth, locals) => {
    const r = random();
    if (depth > 2 || r < 0.25) {
      return pick([
        num, () => pick(numGlobals.length ? numGlobals : ["0"]), () => (locals.length ? pick(locals) : num()),
        () => "matrix.total()", () => "matrix.peak()", () => `matrix.activeCells(${int(0, 500)})`, () => "matrix.argMax()",
        () => "matrix.rowCentroid()", () => "matrix.colCentroid()", () => "matrix.rows", () => "matrix.cols",
        () => `imu.${pick(["ax", "ay", "az", "gx", "gy", "gz", "accMag", "gyroMag", "pitch", "roll"])}`,
        () => `mag.${pick(["x", "y", "z", "strength", "heading"])}`,
        () => pick(["battery()", "uptime()", "now()", "frameSeq()", "budget.load", "budget.graceLeft"]),
        () => `arr[${int(0, arrayLength - 1)}]`, () => "arr.length",
        () => (numericObjects.length ? `${pick(numericObjects).name}.value` : num()),
        () => (hasRegion ? `reg.${pick(["sum()", "peak()", `active(${int(0, 400)})`, "rowCentroid()", "colCentroid()"])}` : num()),
        () => (hasFeatures ? `feat.${pick(["totalForce", "peak", "peak01", "peakIndex", "activeCells", "centroidRow", "centroidCol", "value"])}` : num()),
        () => "Math.PI",
      ])();
    }
    const a = () => numeric(depth + 1, locals);
    return pick([
      () => `(${a()} ${pick(["+", "-", "*", "/", "%"])} ${a()})`,
      () => `Math.${pick(["abs", "sqrt", "floor", "ceil", "round"])}(${a()})`,
      () => `Math.${pick(["min", "max"])}(${a()}, ${a()}${random() < 0.3 ? `, ${a()}` : ""})`,
      () => `clamp(${a()}, ${num()}, ${num()})`,
      () => `atan2deg(${a()}, ${a()})`,
      () => `(${boolean(depth + 1, locals)} ? ${a()} : ${a()})`,
      () => `-(${a()})`,
      () => (numericObjects.length ? (() => {
        const o = pick(numericObjects);
        return o.kind === "PeakSince" ? `${o.name}.update(${a()}, ${boolean(depth + 1, locals)})`
          : o.takes === "number" ? `${o.name}.update(${a()})` : `${o.name}.update(${boolean(depth + 1, locals)})`;
      })() : a()),
      () => (hasFeatures ? "feat.update()" : a()),
      () => (callable.length ? `${pick(callable)}(${a()}, ${a()})` : a()),
      () => `(${a()} ${pick(["&", "|", "^"])} ${int(0, 255)})`,
      () => `matrix.cell(0, ${int(0, 7)})`,
    ])();
  };
  /** @param {number} depth @param {string[]} locals @returns {string} */
  const boolean = (depth, locals) => {
    const r = random();
    if (depth > 2 || r < 0.3) {
      return pick([
        () => `${numeric(depth + 1, locals)} ${pick([">", ">=", "<", "<=", "===", "!=="])} ${num()}`,
        () => (boolObjects.length ? `${pick(boolObjects).name}.${pick(["value", "rose", "fell"])}` : "true"),
        () => (boolGlobals.length ? pick(boolGlobals) : "false"),
        () => "button.pressed()", () => "linked()",
        () => (hasFeatures ? "feat.inContact" : "true"),
      ])();
    }
    const b = () => boolean(depth + 1, locals);
    return pick([
      () => `(${b()} ${pick(["&&", "||"])} ${b()})`,
      () => `!${b()}`,
      () => (boolObjects.length ? (() => {
        const o = pick(boolObjects);
        return o.kind === "Threshold" ? `${o.name}.update(${numeric(depth + 1, locals)})` : `${o.name}.update(${b()})`;
      })() : b()),
      () => `${numeric(depth + 1, locals)} > ${numeric(depth + 1, locals)}`,
    ])();
  };
  /** @param {number} depth @param {string[]} locals @param {string} indent @param {boolean} inLoop */
  const statements = (depth, locals, indent, inLoop) => {
    const out = [];
    const count = int(1, depth === 0 ? 6 : 3);
    for (let s = 0; s < count; s += 1) {
      const r = random();
      if (r < 0.15 && numGlobals.length) out.push(`${indent}${pick(numGlobals)} ${pick(["=", "+=", "-=", "*="])} ${numeric(0, locals)};`);
      else if (r < 0.2 && boolGlobals.length) out.push(`${indent}${pick(boolGlobals)} = ${boolean(0, locals)};`);
      else if (r < 0.27) out.push(`${indent}arr[${int(0, arrayLength - 1)}] = ${numeric(0, locals)};`);
      else if (r < 0.33) {
        const name = `l${loops++}`;
        out.push(`${indent}let ${name} = ${numeric(0, locals)};`);
        locals = [...locals, name];
      } else if (r < 0.43 && depth < 2) {
        out.push(`${indent}if (${boolean(0, locals)}) {`, ...statements(depth + 1, locals, `${indent}  `, inLoop));
        if (random() < 0.5) out.push(`${indent}} else {`, ...statements(depth + 1, locals, `${indent}  `, inLoop));
        out.push(`${indent}}`);
      } else if (r < 0.5 && depth < 2) {
        const i = `i${loops++}`;
        const n = int(1, Math.min(arrayLength, 8));
        out.push(`${indent}for (let ${i} = 0; ${i} < ${n}; ${i}++) {`, `${indent}  arr[${i}] = arr[${i}] + ${numeric(1, [...locals, i])};`,
          ...statements(depth + 1, [...locals, i], `${indent}  `, true), `${indent}}`);
      } else if (r < 0.54 && depth < 2) {
        const k = `k${loops++}`;
        out.push(`${indent}let ${k} = 0;`, `${indent}while (${k} < ${int(1, 6)}) {`, `${indent}  ${k} += 1;`,
          ...statements(depth + 1, [...locals, k], `${indent}  `, true), `${indent}}`);
      } else if (r < 0.56 && inLoop) out.push(`${indent}if (${boolean(1, locals)}) ${pick(["break", "continue"])};`);
      else if (r < 0.64) out.push(`${indent}emit("v${events++}", ${numeric(0, locals)});`);
      else if (r < 0.68) out.push(`${indent}event("e${events++}", ${boolean(0, locals)});`);
      else if (r < 0.71) out.push(`${indent}led.set(Color.${pick(["Red", "Green", "Blue", "White"])}, ${boolean(0, locals)});`);
      else if (r < 0.74) out.push(`${indent}strip.pixel(${int(0, 8)}, Color.${pick(["Red", "Green", "Blue", "White", "Off"])}, ${boolean(0, locals)});`);
      else if (r < 0.76) out.push(`${indent}strip.meter(${numeric(0, locals)}, ${int(-100, 0)}, ${int(1, 2000)});`);
      else if (r < 0.81) out.push(`${indent}oled.text(${int(0, 3)}, "v${s}", ${numeric(0, locals)}, ${int(0, 3)});`);
      else if (r < 0.84) out.push(`${indent}oled.bar(${int(0, 3)}, "b", ${numeric(0, locals)}, ${int(-50, 0)}, ${int(1, 1500)});`);
      else if (r < 0.86) out.push(`${indent}log("x", ${numeric(0, locals)});`);
      else if (r < 0.93 && (numericObjects.length || boolObjects.length)) {
        const o = pick([...numericObjects, ...boolObjects]);
        if (o.kind === "PeakSince") out.push(`${indent}${o.name}.update(${numeric(0, locals)}, ${boolean(0, locals)});`);
        else if (o.kind === "Counter" || o.kind === "CounterP") out.push(`${indent}${o.name}.update(${boolean(0, locals)}${random() < 0.3 ? `, ${boolean(1, locals)}` : ""});`);
        else if (o.takes === "number") out.push(`${indent}${o.name}.update(${numeric(0, locals)});`);
        else out.push(`${indent}${o.name}.update(${boolean(0, locals)});`);
      } else out.push(`${indent}${pick(numGlobals.length ? numGlobals : ["arr[0]"])} = f${int(0, 1)}(${numeric(1, locals)}, ${numeric(1, locals)});`);
    }
    return out;
  };
  callable = [];
  lines.push("function f0(a: number, b: number): number {", `  return ${numeric(1, ["a", "b"])};`, "}");
  callable = ["f0"];
  lines.push("function f1(a: number, b: number): number {", `  if (${boolean(1, ["a", "b"])}) return f0(b, a);`, `  return ${numeric(1, ["a", "b"])};`, "}");
  callable = ["f0", "f1"];
  const chosen = handlers.filter((h) => h === "frame" || random() < 0.4);
  for (const h of chosen) lines.push(`on("${h}", () => {`, ...statements(0, [], "  ", false), "});");
  return `${lines.join("\n")}\n`;
}

/** The library apps written as flows (the rest are readouts and panels). */
export function flowApps() {
  return appsWith("app.nhs").filter((id) => sourceKind(appSource(id)) === "flow");
}

/** @param {string} id */
export function appSource(id) {
  return readFileSync(join(APPS, id, "app.nhs"), "utf8");
}
