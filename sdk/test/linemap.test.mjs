// The pc -> source line map, and the simulator's log/fault events that match
// the device's (log() as a `log` event, a fault carrying its pc).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { LOG_EVENTS_PER_SECOND, VmSimulator, canonicalBytes, compileSource, formatPc, lineMapFor, makeLineMap, sourcePosition } from "../lib/index.mjs";
import { build } from "./helpers.mjs";

const SDK = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const frame = (seq, ms) => ({ seq, timestampMs: ms, values: [0], rows: 1, cols: 1 });

describe("line map", () => {
  test("a fault's pc maps to the statement that raised it", () => {
    const { package: pkg, debug } = build(`const a = new Float32Array(2);\non("frame", () => {\n  let i = 2;\n  a[i] = 1;\n});\n`);
    const sim = new VmSimulator(pkg);
    sim.step(frame(1, 0));
    assert.equal(sim.fault, "array_bounds");
    assert.equal(sim.events.find((e) => e.event === "fault").value, sim.faultPc);
    // The test manifest is line 1; `a[i] = 1;` is line 5 of the full source.
    assert.equal(sourcePosition(debug.lines, sim.faultPc)?.line, 5);
    assert.match(formatPc("app.nhs", debug.lines, sim.faultPc), /^app\.nhs:5:\d+$/);
  });

  test("entries ascend, and every pc lies inside the code", () => {
    for (const name of ["histogram.nhs", "csv_logger.nhs", "ipc_counter.nhs"]) {
      const { debug, report } = compileSource(readFileSync(join(SDK, "examples", name), "utf8"));
      assert.ok(debug.lines.length > 0, name);
      for (let i = 1; i < debug.lines.length; i += 1) assert.ok(debug.lines[i][0] > debug.lines[i - 1][0], name);
      assert.ok(debug.lines.every(([pc, line]) => pc >= 0 && pc < report.codeBytes && line >= 1), name);
    }
  });

  test("the package bytes do not depend on where the code sits in the source", () => {
    const body = `on("frame", () => {\n  log("x", 1);\n});\n`;
    const a = build(body);
    const b = build(`\n\n${body}`);
    assert.ok(Buffer.from(canonicalBytes(a.package)).equals(Buffer.from(canonicalBytes(b.package))));
    assert.notDeepEqual(a.debug.lines, b.debug.lines);
  });

  test("a saved map only applies to the bytes it was made for", () => {
    const map = makeLineMap({ id: "demo", version: "1.0.0", source: "app.nhs", sha256: "ABC", lines: [[0, 1, 1]] });
    assert.deepEqual(lineMapFor(map, "abc"), [[0, 1, 1]]);
    assert.equal(lineMapFor(map, "def"), null);
    assert.equal(sourcePosition([[4, 2, 1]], 3), null);
    assert.equal(formatPc("app.nhs", null, 17), "pc 17");
  });
});

describe("simulator log and fault events", () => {
  test("log() records a log event without emit_event, as the device does", () => {
    const { package: pkg } = build(`let n = 0;\non("frame", () => {\n  n += 1;\n  log("count", n);\n});\n`);
    assert.ok(!pkg.manifest.capabilities.includes("emit_event"));
    const sim = new VmSimulator(pkg);
    sim.step(frame(1, 0));
    sim.step(frame(2, 40));
    assert.deepEqual(sim.events.map((e) => [e.event, e.detail, e.value]), [["log", "count", 1], ["log", "count", 2]]);
  });

  test("log events are limited per second, the rest counted", () => {
    const { package: pkg } = build(`on("frame", () => {\n  log("a", 1);\n  log("b", 2);\n  log("c", 3);\n});\n`);
    const sim = new VmSimulator(pkg);
    for (let i = 0; i < 10; i += 1) sim.step(frame(i, i * 10)); // 30 logs in 100 ms
    assert.equal(sim.events.length, LOG_EVENTS_PER_SECOND);
    assert.equal(sim.logsDropped, 30 - LOG_EVENTS_PER_SECOND);
    sim.step(frame(11, 1100)); // a new second
    assert.equal(sim.events.length, LOG_EVENTS_PER_SECOND + 3);
  });

  test("a fault event carries the pc without emit_event", () => {
    const { package: pkg } = build(`const a = new Float32Array(2);\non("frame", () => { let i = 3; a[i] = 1; });\n`);
    const sim = new VmSimulator(pkg);
    sim.step(frame(1, 0));
    const fault = sim.events.find((e) => e.event === "fault");
    assert.equal(fault.detail, "array_bounds");
    assert.equal(fault.value, sim.faultPc);
  });
});
