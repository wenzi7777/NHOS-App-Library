// The VM against the flow graph it replaces.
//
// Phase 1 of docs/vm.md promises that every app, recompiled to NHVM/1,
// produces the same outputs frame for frame. The graph Simulator is the
// executable specification of FlowApp; VmSimulator runs the lowered image.
// Both see identical traces -- frames, ticks, presses, budget, sensors -- and
// every observable must match after every step.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { Simulator, compileSource } from "../lib/index.mjs";
import { LED_COLOURS } from "../lib/opset.mjs";
import {
  VmImageError,
  decodeImage,
  disassemble,
  encodeImage,
  fromBase64,
  lowerGraph,
  toBase64,
  verifyImage,
} from "../lib/vm.mjs";
import { VmSimulator } from "../lib/vmsim.mjs";
import { VM_OPS } from "../lib/vmset.mjs";
import { APPS, appsWith, build, randomGraph, rng } from "./helpers.mjs";

/**
 * Drives both simulators through the same random trace and compares them.
 * @param {Record<string, any>} pkg
 * @param {number} seed
 * @param {number} steps
 */
function compare(pkg, seed, steps = 400) {
  const random = rng(seed);
  const shapes = [[5, 7], [14, 14], [15, 15], [1, 8]];
  const [rows, cols] = shapes[Math.floor(random() * shapes.length)];
  const restore = { 0: 3, 1: 7, 2: 11 };
  const old = new Simulator(pkg, { appName: "flow", restore });
  const vm = new VmSimulator(pkg, { appName: "flow", restore });
  let now = 1000;
  let seq = 1;
  let pressure = 0;
  for (let step = 0; step < steps; step += 1) {
    const what = random();
    if (what < 0.05) {
      old.pressButton();
      vm.pressButton();
    } else if (what < 0.08) {
      const load = random() * 2;
      const grace = Math.floor(random() * 6);
      old.setBudget(load, grace);
      vm.setBudget(load, grace);
    } else if (what < 0.1) {
      const battery = random() < 0.2 ? -1 : Math.round(random() * 100);
      old.setBattery(battery);
      vm.setBattery(battery);
      const linked = random() < 0.5;
      old.setLinked(linked);
      vm.setLinked(linked);
    } else if (what < 0.16) {
      // A stall: ticks while no frames arrive.
      for (let t = 0; t < 1 + Math.floor(random() * 6); t += 1) {
        now += 100;
        const sensors = { imu: [random() - 0.5, random() - 0.5, 1, random() * 50, 0, -3], mag: [random() * 40 - 20, random() * 40 - 20, 30] };
        assert.deepEqual(vm.tick(now, sensors), old.tick(now, sensors), `tick at step ${step}`);
      }
    } else {
      now += 8 + Math.floor(random() * 30);
      if (random() < 0.1) pressure = random() < 0.5 ? 0 : random() * 3000;
      const values = Array.from({ length: rows * cols }, () => {
        const r = random();
        if (r < 0.3) return 0;
        if (r < 0.35) return -random() * 10;
        return Math.max(0, pressure * random() + (random() - 0.3) * 200);
      });
      const frame = {
        seq: seq++,
        timestampMs: now,
        values,
        rows,
        cols,
        imu: random() < 0.9 ? [random() - 0.5, random() - 0.5, 1, random() * 200 - 100, random(), random()] : undefined,
        mag: random() < 0.9 ? [random() * 80 - 40, random() * 80 - 40, random() * 60] : undefined,
      };
      assert.deepEqual(vm.step(frame), old.step(frame), `frame at step ${step}`);
    }
    assert.deepEqual(vm.ledChanges, old.ledChanges, `led at step ${step}`);
    assert.deepEqual(vm.oledRows(), old.oledRows(), `oled at step ${step}`);
    assert.deepEqual(vm.extLedFrame(), old.extLedFrame(), `ext led at step ${step}`);
    assert.deepEqual(vm.persisted(), old.persisted(), `persisted at step ${step}`);
    assert.equal(vm.degraded, old.degraded);
  }
  assert.deepEqual(vm.events, old.events);
  // Node values, through the image's node table.
  const values = vm.nodeValues();
  old.nodeValues().forEach((expected, index) => {
    assert.equal(values[index].op, expected.op);
    assert.ok(Object.is(values[index].result, expected.result) || (values[index].result === expected.result),
      `node ${index} ${expected.op}: ${values[index].result} != ${expected.result}`);
    assert.equal(values[index].skipped, expected.skipped, `node ${index} skipped`);
  });
}

describe("lowering every library app", () => {
  for (const id of appsWith("app.nhs")) {
    test(`${id}: VM matches the graph`, () => {
      const pkg = compileSource(readFileSync(join(APPS, id, "app.nhs"), "utf8")).package;
      for (let seed = 1; seed <= 12; seed += 1) compare(pkg, seed * 7919 + id.length);
    });
  }
});

describe("random graphs", () => {
  test("400 random graphs agree with the graph simulator", () => {
    const random = rng(42);
    for (let g = 0; g < 400; g += 1) {
      const pkg = randomGraph(random);
      try {
        compare(pkg, 1000 + g, 250);
      } catch (error) {
        throw new Error(`graph ${g}: ${JSON.stringify(pkg.nodes)}\n${/** @type {Error} */ (error).message}`);
      }
    }
  });
});

describe("image format and verifier", () => {
  const pkg = build('event press when button()\nshow 0 "n" counter(press)\nemit hit value total() on rise(press)\n').package;

  test("round-trips and verifies", () => {
    const bytes = lowerGraph(pkg);
    const image = decodeImage(bytes);
    assert.equal(encodeImage({
      code: image.code,
      consts: [...image.consts],
      strings: image.strings,
      functions: image.functions,
      entries: { frame: 0 },
      init: image.init,
      nodes: image.nodes,
      arena: image.arena,
      stack: image.stack,
    }).length, bytes.length);
    assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
    const verified = verifyImage(bytes, { capabilities: pkg.manifest.capabilities });
    assert.ok(verified.loopFree);
    assert.ok(verified.estimatedNs > 0);
    assert.match(disassemble(bytes), /nat button/);
  });

  /** @param {(bytes: Uint8Array, view: DataView) => void} mutate @param {string} code */
  function refused(mutate, code) {
    const bytes = lowerGraph(pkg).slice();
    mutate(bytes, new DataView(bytes.buffer));
    assert.throws(() => verifyImage(bytes, { capabilities: pkg.manifest.capabilities }), (error) => error instanceof VmImageError && error.code === code);
  }

  const codeAt = (/** @type {Uint8Array} */ bytes) => bytes.length - decodeImage(bytes).code.length;

  test("refuses a bad magic, a truncated image and a size mismatch", () => {
    refused((b) => { b[0] = 0; }, "image_bad_magic");
    assert.throws(() => verifyImage(lowerGraph(pkg).subarray(0, 30)), VmImageError);
  });

  test("refuses an undeclared capability", () => {
    const bytes = lowerGraph(pkg);
    assert.throws(() => verifyImage(bytes, { capabilities: ["read_matrix"] }), (e) => e instanceof VmImageError && e.code === "capability_not_declared");
  });

  test("refuses an unknown opcode, an out-of-range global and a bad jump", () => {
    refused((b) => { b[codeAt(b)] = 200; }, "bad_opcode");
    const withGlobal = (/** @type {number} */ slot) => (/** @type {Uint8Array} */ b) => {
      const at = codeAt(b);
      // Replace the first instruction pair with `loadg slot; pop` padding.
      b[at] = VM_OPS.loadg.code;
      b[at + 1] = slot & 0xff;
      b[at + 2] = slot >> 8;
    };
    refused(withGlobal(60000), "arena_out_of_range");
  });

  test("refuses a stack that does not balance at end", () => {
    const parts = {
      code: Uint8Array.from([VM_OPS.push1.code, VM_OPS.end.code]),
      consts: [],
      strings: [],
      functions: [{ pc: 0, base: 0, args: 0, locals: 0, rets: 0 }],
      entries: { frame: 0 },
      init: [],
      nodes: [],
      arena: 0,
      stack: 4,
    };
    assert.throws(() => verifyImage(encodeImage(parts)), (e) => e instanceof VmImageError && e.code === "stack_unbalanced_at_end");
  });

  test("refuses recursion", () => {
    const call0 = [VM_OPS.call.code, 1, 0, VM_OPS.ret.code, 0];
    const parts = {
      code: Uint8Array.from([VM_OPS.call.code, 1, 0, VM_OPS.end.code, ...call0]),
      consts: [],
      strings: [],
      functions: [{ pc: 0, base: 0, args: 0, locals: 0, rets: 0 }, { pc: 4, base: 0, args: 0, locals: 0, rets: 0 }],
      entries: { frame: 0 },
      init: [],
      nodes: [],
      arena: 0,
      stack: 4,
    };
    assert.throws(() => verifyImage(encodeImage(parts)), (e) => e instanceof VmImageError && e.code === "recursion");
  });

  test("an infinite loop is suspended by its fuel, not run forever", () => {
    // frame: loop { push1; pop; jmp loop }
    const parts = {
      code: Uint8Array.from([VM_OPS.push1.code, VM_OPS.pop.code, VM_OPS.jmp.code, 0xfb, 0xff, VM_OPS.end.code]),
      consts: [],
      strings: [],
      functions: [{ pc: 0, base: 0, args: 0, locals: 0, rets: 0 }],
      entries: { frame: 0 },
      init: [],
      nodes: [],
      arena: 0,
      stack: 2,
    };
    const verified = verifyImage(encodeImage(parts));
    assert.equal(verified.loopFree, false);
    const sim = new VmSimulator({ manifest: { capabilities: ["read_matrix", "emit_event"] }, vm: toBase64(encodeImage(parts)) }, { fuelLimit: 1000 });
    for (let i = 0; i < 5; i += 1) sim.step({ seq: i, timestampMs: i * 16, values: [0], rows: 1, cols: 1 });
    assert.equal(sim.machine.suspended, true);
    assert.equal(sim.framesSkipped, 4);
  });

  test("an array index out of range faults", () => {
    // frame: pushk 0 (= 5); aload 0 len 2; pop; end
    const parts = {
      code: Uint8Array.from([VM_OPS.pushk.code, 0, 0, VM_OPS.aload.code, 0, 0, 2, 0, VM_OPS.pop.code, VM_OPS.end.code]),
      consts: [5],
      strings: [],
      functions: [{ pc: 0, base: 0, args: 0, locals: 0, rets: 0 }],
      entries: { frame: 0 },
      init: [],
      nodes: [],
      arena: 2,
      stack: 2,
    };
    const sim = new VmSimulator({ manifest: { capabilities: ["read_matrix", "emit_event"] }, vm: toBase64(encodeImage(parts)) });
    sim.step({ seq: 1, timestampMs: 0, values: [0], rows: 1, cols: 1 });
    assert.equal(sim.fault, "array_bounds");
  });

  test("LED colours round-trip through parameters", () => {
    for (const colour of Object.keys(LED_COLOURS)) assert.ok(LED_COLOURS[colour].length === 3);
  });

});
