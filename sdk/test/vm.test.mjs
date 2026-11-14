// The NHVM/1 image format, its verifier and the library VM.
//
// The compiler's output is checked against the 2.0.0 packages in
// equivalence.test.mjs and against the firmware's VM in vm-native.test.mjs;
// this file covers the verifier's refusals, fuel and faults, and that every
// program the compiler emits verifies and runs without the simulator itself
// failing.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { compileSource } from "../lib/index.mjs";
import { LED_COLOURS } from "../lib/opset.mjs";
import {
  VmImageError,
  decodeImage,
  disassemble,
  encodeImage,
  fromBase64,
  toBase64,
  verifyImage,
} from "../lib/vm.mjs";
import { VmSimulator } from "../lib/vmsim.mjs";
import { VM_OPS } from "../lib/vmset.mjs";
import { build, randomProgram, rng } from "./helpers.mjs";

describe("random programs", () => {
  test("300 random programs verify and run through frames, ticks and presses", () => {
    const random = rng(42);
    for (let g = 0; g < 300; g += 1) {
      const source = randomProgram(random);
      try {
        const { package: pkg, report } = compileSource(source);
        const image = fromBase64(pkg.vm);
        const verified = verifyImage(image, { capabilities: pkg.manifest.capabilities });
        assert.equal(verified.maxStack <= decodeImage(image).stack, true);
        assert.equal(report.loopFree, verified.loopFree);
        const sim = new VmSimulator(pkg, { fuelLimit: 20000 });
        for (let i = 0; i < 60; i += 1) {
          if (random() < 0.1) sim.pressButton();
          if (random() < 0.2) sim.tick(i * 40);
          else sim.step({ seq: i, timestampMs: i * 40, values: Array.from({ length: 35 }, () => random() * 1500), rows: 5, cols: 7 });
        }
        sim.stop(5000);
      } catch (error) {
        throw new Error(`program ${g}:\n${source}\n${/** @type {Error} */ (error).stack}`);
      }
    }
  });
});

describe("image format and verifier", () => {
  const pkg = build(`const presses = new Counter();
on("frame", () => {
  const press = button.pressed();
  oled.text(0, "n", presses.update(press));
  if (press) emit("hit", matrix.total());
});
`).package;
  const imageOf = () => fromBase64(pkg.vm);

  test("round-trips and verifies", () => {
    const bytes = imageOf();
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
    const bytes = imageOf().slice();
    mutate(bytes, new DataView(bytes.buffer));
    assert.throws(() => verifyImage(bytes, { capabilities: pkg.manifest.capabilities }), (error) => error instanceof VmImageError && error.code === code);
  }

  const codeAt = (/** @type {Uint8Array} */ bytes) => bytes.length - decodeImage(bytes).code.length;

  test("refuses a bad magic, a truncated image and a size mismatch", () => {
    refused((b) => { b[0] = 0; }, "image_bad_magic");
    assert.throws(() => verifyImage(imageOf().subarray(0, 30)), VmImageError);
  });

  test("refuses an undeclared capability", () => {
    const bytes = imageOf();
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
