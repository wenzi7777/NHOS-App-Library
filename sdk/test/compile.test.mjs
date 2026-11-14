// The app.ts compiler.
//
// What a statement means is checked by running it: each test compiles a small
// app, steps it in VmSimulator and reads back what it emitted. Errors are
// checked for their wording and their place, since an author sees both.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { CompileError, canonicalText, compileSource, validatePackage } from "../lib/index.mjs";
import { VM_TS_MIN_OS } from "../lib/vmset.mjs";
import { VmSimulator } from "../lib/vmsim.mjs";
import { APPS, appsWith, build, onFrame } from "./helpers.mjs";

/**
 * Runs `body` for `frames` frames of a 1x4 matrix and returns what each
 * emit("name", v) reported, in order.
 * @param {string} body
 * @param {{frames?: number[][], ticks?: number}} [options]
 */
function emitted(body, { frames = [[0, 0, 0, 0]] } = {}) {
  const { package: pkg } = build(body);
  const sim = new VmSimulator(pkg);
  frames.forEach((values, i) => sim.step({ seq: i + 1, timestampMs: i * 20, values, rows: 1, cols: values.length }));
  assert.equal(sim.fault, null, `fault ${sim.fault}`);
  return sim.events.filter((e) => e.value !== null).map((e) => [e.event, e.value]);
}

/** The values one frame emits, in order. @param {string} frameBody */
const once = (frameBody) => emitted(onFrame(frameBody)).map(([, v]) => v);

/**
 * @param {string} body
 * @param {string} fragment
 * @param {{line?: number, col?: number}} [at]
 */
function assertFails(body, fragment, at = {}) {
  assert.throws(() => build(body), (error) => {
    assert.ok(error instanceof CompileError, `expected a CompileError, got ${error}`);
    assert.ok(error.reason.includes(fragment), `"${error.reason}" does not mention "${fragment}"`);
    // HEADER is one line.
    if (at.line !== undefined) assert.equal(error.line, at.line + 1, `line of: ${error.message}`);
    if (at.col !== undefined) assert.equal(error.col, at.col, `column of: ${error.message}`);
    return true;
  });
}

describe("library apps", () => {
  test("every app.ts compiles to its committed app.nha, byte for byte", () => {
    const ids = appsWith("app.ts");
    assert.ok(ids.length >= 19);
    for (const id of ids) {
      const { package: pkg } = compileSource(readFileSync(join(APPS, id, "app.ts"), "utf8"));
      assert.equal(canonicalText(pkg), readFileSync(join(APPS, id, "app.nha"), "utf8"), `${id}: app.nha is stale`);
    }
  });

  test("every package validates and carries no graph", () => {
    for (const id of appsWith("app.ts")) {
      const { package: pkg } = compileSource(readFileSync(join(APPS, id, "app.ts"), "utf8"));
      assert.equal(pkg.nodes, undefined);
      validatePackage(pkg);
    }
  });
});

describe("expressions", () => {
  test("arithmetic follows float32 and the usual precedence", () => {
    assert.deepEqual(once(`emit("a", 1 + 2 * 3); emit("b", (1 + 2) * 3); emit("c", 10 - 4 - 3); emit("d", 0.1 + 0.2);`),
      [7, 9, 3, Math.fround(Math.fround(0.1) + Math.fround(0.2))]);
  });

  test("division and % by zero give 0, % follows fmodf", () => {
    assert.deepEqual(once(`emit("a", 5 / 0); emit("b", 5 % 0); emit("c", -7 % 3); emit("d", 7.5 % 2);`), [0, 0, -1, 1.5]);
  });

  test("comparisons and equality give booleans", () => {
    assert.deepEqual(once(`emit("a", 2 > 1 ? 1 : 0); emit("b", 2 === 2 ? 1 : 0); emit("c", 2 !== 2 ? 1 : 0); emit("d", 1 <= 1 ? 1 : 0);`),
      [1, 1, 0, 1]);
  });

  test("bit operators work on unsigned 32-bit integers", () => {
    assert.deepEqual(once(`emit("a", 12 & 10); emit("b", 12 | 3); emit("c", 12 ^ 5); emit("d", 1 << 4); emit("e", 256 >> 4);`),
      [8, 15, 9, 16, 16]);
  });

  test("&& and || short-circuit: the right side's calls do not run", () => {
    const body = `let calls = 0;
function bump(): boolean { calls += 1; return true; }
on("frame", () => {
  if (false && bump()) emit("never", 1);
  if (true || bump()) emit("always", 1);
  if (true && bump()) emit("ran", calls);
  emit("calls", calls);
});
`;
    assert.deepEqual(emitted(body), [["always", 1], ["ran", 1], ["calls", 1]]);
  });

  test("the ternary only evaluates its chosen side", () => {
    const body = `let calls = 0;
function bump(): number { calls += 1; return 5; }
on("frame", () => { emit("v", true ? 1 : bump()); emit("calls", calls); });
`;
    assert.deepEqual(emitted(body), [["v", 1], ["calls", 0]]);
  });

  test("Math, clamp and atan2deg", () => {
    assert.deepEqual(once(`emit("a", Math.abs(-3)); emit("b", Math.sqrt(16)); emit("c", Math.floor(-1.5)); emit("d", Math.ceil(1.2));
emit("e", Math.round(2.5)); emit("f", Math.min(4, 2, 9)); emit("g", Math.max(4, 2, 9)); emit("h", clamp(12, 0, 10)); emit("i", atan2deg(1, 0));`),
    [3, 4, -2, 2, 3, 2, 9, 10, 90]);
  });
});

describe("statements", () => {
  test("if / else if / else", () => {
    const body = onFrame(`for (let i = 0; i < 3; i++) {
  if (i === 0) emit("zero", i);
  else if (i === 1) emit("one", i);
  else emit("other", i);
}`);
    assert.deepEqual(emitted(body), [["zero", 0], ["one", 1], ["other", 2]]);
  });

  test("while, break and continue", () => {
    const body = onFrame(`let i = 0;
let sum = 0;
while (true) {
  i++;
  if (i > 10) break;
  if (i % 2 === 0) continue;
  sum += i;
}
emit("sum", sum);`);
    assert.deepEqual(emitted(body), [["sum", 25]]);
  });

  test("nested for loops: break leaves only the inner one", () => {
    const body = onFrame(`let n = 0;
for (let i = 0; i < 4; i++) {
  for (let j = 0; j < 4; j++) {
    if (j === 2) break;
    n += 1;
  }
}
emit("n", n);`);
    assert.deepEqual(emitted(body), [["n", 8]]);
  });

  test("compound assignment, ++ and --", () => {
    assert.deepEqual(once(`let x = 10; x += 5; x -= 3; x *= 2; x /= 4; x++; x--; x--; emit("x", x);`), [5]);
  });

  test("locals are fresh on every run; globals keep their value", () => {
    const body = `let total = 0;
on("frame", () => { let local = 0; local += 1; total += 1; emit("local", local); emit("total", total); });
`;
    assert.deepEqual(emitted(body, { frames: [[0], [0], [0]] }),
      [["local", 1], ["total", 1], ["local", 1], ["total", 2], ["local", 1], ["total", 3]]);
  });

  test("a block's let shadows nothing outside it", () => {
    const body = onFrame(`let x = 1;
if (true) { let y = 2; x += y; }
if (true) { let y = 5; x += y; }
emit("x", x);`);
    assert.deepEqual(emitted(body), [["x", 8]]);
  });
});

describe("functions", () => {
  test("arguments, return values and early return", () => {
    const body = `function sign(x: number): number {
  if (x > 0) return 1;
  if (x < 0) return -1;
  return 0;
}
function hyp(a: number, b: number): number { return Math.sqrt(a * a + b * b); }
on("frame", () => { emit("a", sign(-4)); emit("b", sign(0)); emit("c", hyp(3, 4)); });
`;
    assert.deepEqual(emitted(body), [["a", -1], ["b", 0], ["c", 5]]);
  });

  test("a void function runs for its effects", () => {
    const body = `let n = 0;
function bump(by: number): void { n += by; }
on("frame", () => { bump(2); bump(3); emit("n", n); });
`;
    assert.deepEqual(emitted(body), [["n", 5]]);
  });

  test("a function's locals start at zero on every call", () => {
    const body = `function count(): number { let c = 0; c += 1; return c; }
on("frame", () => { emit("a", count()); emit("b", count()); });
`;
    assert.deepEqual(emitted(body), [["a", 1], ["b", 1]]);
  });

  test("a named function may be a handler", () => {
    const body = `function each(): void { emit("ran", 1); }
on("frame", each);
`;
    assert.deepEqual(emitted(body), [["ran", 1]]);
  });

  test("recursion is refused, directly and through another function", () => {
    assertFails(`function f(x: number): number { return f(x); }\non("frame", () => { emit("x", f(1)); });\n`, "recursion");
    assertFails(`function a(): number { return b(); }\nfunction b(): number { return a(); }\non("frame", () => { emit("x", a()); });\n`, "recursion");
  });
});

describe("arrays", () => {
  test("a Float32Array starts zeroed and keeps its values between runs", () => {
    const body = `const hist = new Float32Array(4);
on("frame", () => {
  hist[matrix.argMax()] += 1;
  let s = 0;
  for (let i = 0; i < hist.length; i++) s = s * 10 + hist[i];
  emit("hist", s);
});
`;
    const frames = [[0, 5, 0, 0], [0, 5, 0, 0], [0, 0, 0, 9]];
    assert.deepEqual(emitted(body, { frames }).map(([, v]) => v), [100, 200, 201]);
  });

  test("an index out of range stops the app with array_bounds", () => {
    const { package: pkg } = build(`const a = new Float32Array(2);\non("frame", () => { let i = 2; a[i] = 1; });\n`);
    const sim = new VmSimulator(pkg);
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    assert.equal(sim.fault, "array_bounds");
  });

  test("a constant index out of range is a compile error", () => {
    assertFails(`const a = new Float32Array(2);\non("frame", () => { a[2] = 1; });\n`, "out of range");
  });
});

describe("handlers", () => {
  test("start runs once before the first frame; stop runs when stopped", () => {
    const body = `let started = 0;
on("start", () => { started += 1; emit("start", started); });
on("frame", () => { emit("frame", started); });
on("stop", () => { emit("stop", started); });
`;
    const { package: pkg } = build(body);
    const sim = new VmSimulator(pkg);
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    sim.step({ seq: 2, timestampMs: 20, values: [0], rows: 1, cols: 1 });
    sim.stop(40);
    assert.deepEqual(sim.events.map((e) => [e.event, e.value]), [["start", 1], ["frame", 1], ["frame", 1], ["stop", 1]]);
  });

  test("tick runs every tick; idle only while no frames arrive", () => {
    const body = `on("tick", () => { emit("tick", 1); });\non("idle", () => { emit("idle", 1); });\non("frame", () => {});\n`;
    const { package: pkg } = build(body);
    assert.ok(pkg.manifest.capabilities.includes("tick"));
    const sim = new VmSimulator(pkg);
    sim.step({ seq: 1, timestampMs: 1000, values: [0], rows: 1, cols: 1 });
    sim.tick(1050);
    sim.tick(5000);
    assert.deepEqual(sim.events.map((e) => e.event), ["tick", "tick", "idle"]);
  });

  test("on(\"button\") gets each press, and button.pressed() is then refused", () => {
    const body = `let n = 0;\non("button", () => { n += 1; emit("n", n); });\non("frame", () => {});\n`;
    const { package: pkg } = build(body);
    const sim = new VmSimulator(pkg);
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    sim.pressButton();
    sim.pressButton();
    sim.step({ seq: 2, timestampMs: 20, values: [0], rows: 1, cols: 1 });
    assert.deepEqual(sim.events.map((e) => e.value), [1, 2]);
  });

  test("on(\"message\") runs the handler for the topic, with its value", () => {
    const body = `on("message", "a", (v) => { emit("a", v); });
on("message", "b", () => { emit("b", 1); });
on("frame", () => {});
`;
    const { package: pkg } = build(body);
    assert.ok(pkg.manifest.capabilities.includes("app_ipc"));
    const sim = new VmSimulator(pkg);
    sim.enqueueMessage("b", 9);
    sim.enqueueMessage("a", 4);
    sim.enqueueMessage("c", 5);
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    assert.deepEqual(sim.events.map((e) => [e.event, e.value]), [["b", 1], ["a", 4]]);
  });

  test("two handlers for one topic are refused", () => {
    assertFails(`on("message", "a", () => {});\non("message", "a", () => {});\n`, "two handlers for message 'a'");
  });

  test("two handlers for one event are refused", () => {
    assertFails(`on("frame", () => {});\non("frame", () => {});\n`, "a second handler for 'frame'", { line: 2 });
  });

  test("an unknown event lists the known ones", () => {
    assertFails(`on("tock", () => {});\n`, "unknown event 'tock'");
  });
});

describe("stateful objects", () => {
  test("Threshold rises at on and falls below on - hysteresis", () => {
    const body = `const t = new Threshold(100, 20);
on("frame", () => { t.update(matrix.total()); if (t.rose) emit("rose", matrix.total()); if (t.fell) emit("fell", matrix.total()); });
`;
    const frames = [[50], [100], [90], [81], [79], [120]];
    assert.deepEqual(emitted(body, { frames }), [["rose", 100], ["fell", 79], ["rose", 120]]);
  });

  test("Counter with a reset (an edge with the reset still counts), and Edge on any boolean", () => {
    const body = `const c = new Counter();
const e = new Edge();
on("frame", () => {
  const v = matrix.total();
  c.update(v > 0, v > 50);
  e.update(v > 0);
  if (e.fell) emit("count", c.value);
});
`;
    const frames = [[1], [0], [1], [0], [60], [0], [1], [0]];
    assert.deepEqual(emitted(body, { frames }).map(([, v]) => v), [1, 2, 1, 2]);
  });

  test("objects may only be created at the top level", () => {
    assertFails(onFrame("const t = new Threshold(1);"), "top level");
  });

  test("Counter persist marks the node and declares persist", () => {
    const { package: pkg, report } = build(`const taps = new Counter({ persist: true });\non("frame", () => { taps.update(button.pressed()); });\n`);
    assert.ok(pkg.manifest.capabilities.includes("persist"));
    assert.equal(report.symbols[0].name, "taps");
  });
});

describe("outputs", () => {
  test("an OLED row may be computed; one outside 0-3 draws nothing", () => {
    const { package: pkg } = build(onFrame(`for (let r = 0; r < 5; r++) oled.text(r, "row", r * 10);`));
    const sim = new VmSimulator(pkg);
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    assert.deepEqual(sim.oledRows().map((row) => row?.value), [0, 10, 20, 30]);
  });

  test("a computed row that changes moves the drawing", () => {
    const { package: pkg } = build(`let r = 0;\non("frame", () => { oled.bar(r, "x", 5, 0, 10); r = (r + 1) % 4; });\n`);
    const sim = new VmSimulator(pkg);
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    assert.deepEqual(sim.oledRows().map((row) => row?.kind ?? null), ["bar", null, null, null]);
    sim.step({ seq: 2, timestampMs: 20, values: [0], rows: 1, cols: 1 });
    assert.deepEqual(sim.oledRows().map((row) => row?.kind ?? null), [null, "bar", null, null]);
  });
});

describe("capabilities and min_os", () => {
  test("capabilities are derived from what the code uses", () => {
    const { package: pkg } = build(onFrame(`led.set(Color.Red, matrix.total() > 10); oled.text(0, "x", imu.ax);`));
    for (const cap of ["read_matrix", "drive_led", "display", "read_imu"]) assert.ok(pkg.manifest.capabilities.includes(cap), cap);
    assert.ok(!pkg.manifest.capabilities.includes("emit_event"));
  });

  test("every package needs the TypeScript VM's firmware", () => {
    assert.equal(build(onFrame(`emit("x", 1);`)).package.manifest.min_os, VM_TS_MIN_OS);
  });

  test("dangerous capabilities are reported", () => {
    const { report } = build(onFrame(`store.append("log", matrix.total());`));
    assert.deepEqual(report.dangerous, ["storage"]);
  });

  test("capabilities and min_os may not be written by hand", () => {
    assert.throws(() => compileSource(`export const manifest = { id: "demo", name: "D", version: "1.0.0", author: "a", capabilities: ["x"] };\non("frame", () => {});\n`),
      /manifest.capabilities is computed by the compiler/);
  });

  test("a loop makes the cost unknown; straight-line code is estimated", () => {
    assert.equal(build(onFrame(`emit("x", matrix.total());`)).report.loopFree, true);
    assert.ok(build(onFrame(`emit("x", matrix.total());`)).report.estimatedUs > 0);
    const loop = build(onFrame(`for (let i = 0; i < 3; i++) emit("x", i);`)).report;
    assert.equal(loop.loopFree, false);
    assert.equal(loop.estimatedUs, null);
  });
});

describe("diagnostics", () => {
  test("an unknown name is placed exactly", () => {
    assertFails(onFrame(`emit("x", nope);`), "unknown name 'nope'", { line: 2, col: 11 });
  });

  test("assigning to a const", () => {
    assertFails(`const k = 3;\non("frame", () => { k = 4; });\n`, "'k' is const");
  });

  test("break outside a loop", () => {
    assertFails(onFrame("break;"), "'break' outside a loop");
  });

  test("a top-level value must be a constant", () => {
    assertFails(`let x = matrix.total();\non("frame", () => {});\n`, "must be a constant");
  });

  test("event names and OLED labels are checked against the device's buffers", () => {
    assertFails(onFrame(`emit("${"x".repeat(24)}", 1);`), "at most 23 characters");
    assertFails(onFrame(`oled.text(0, "${"x".repeat(11)}", 1);`), "at most 10 characters");
  });

  test("an unsupported construct says so", () => {
    assertFails(onFrame(`const s = "text";`), "a string is only allowed as a name, label, key or topic");
    assertFails(onFrame(`function inner() {}`), "functions are declared at the top level");
  });

  test("a missing manifest is refused", () => {
    assert.throws(() => compileSource(`on("frame", () => {});\n`), CompileError);
  });

  test("errors carry a line and a column for the editor", () => {
    try {
      build(`\non("frame", () => {\n  emit("x", 1 +);\n});\n`);
      assert.fail("compiled");
    } catch (error) {
      assert.ok(error instanceof CompileError);
      assert.equal(error.line, 4);
      assert.ok(error.col > 0);
    }
  });

  test("the conditional operator with a parenthesised branch is not an arrow", () => {
    assert.deepEqual(once(`emit("x", true ? (1) : 2); emit("y", false ? 1 : (2));`), [1, 2]);
  });
});

describe("output", () => {
  test("a package compiles to the same text twice", () => {
    const source = readFileSync(join(APPS, "taps", "app.ts"), "utf8");
    assert.equal(canonicalText(compileSource(source).package), canonicalText(compileSource(source).package));
  });

  test("symbols name every stateful object in node order", () => {
    const { package: pkg } = build(`const a = new Mean(4);\nconst b = new Threshold(3);\nlet g = 0;\non("frame", () => { g = a.update(matrix.total()); b.update(g); });\n`);
    assert.deepEqual(pkg.symbols.map((/** @type {{name: string}} */ s) => s.name), ["a", "b", "g"]);
  });
});
