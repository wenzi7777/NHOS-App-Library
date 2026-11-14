// The external LED strip: single pixels and a meter along it.
//
// Part of the executable specification like the OLED: which pixel a run
// that skipped it leaves dark, how many a meter lights for a value -- and the Desktop
// previews the strip from these same functions, so they have to be right to
// the pixel.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  CompileError,
  MAX_EXT_LEDS,
  PackageError,
  Simulator,
  canonicalBytes,
  extMeterColour,
  extMeterLit,
  renderExtLeds,
  validatePackage,
} from "../lib/index.mjs";
import { build, flatFrames, onFrame } from "./helpers.mjs";

/** @param {string} body */
const pkgOf = (body) => build(body).package;

/**
 * @param {Record<string, any>} pkg
 * @param {string} code
 */
function refuses(pkg, code) {
  assert.throws(() => validatePackage(pkg, canonicalBytes(pkg)), (error) => {
    assert.ok(error instanceof PackageError);
    assert.equal(error.code, code);
    return true;
  });
}

describe("compiling pixel and meter", () => {
  test("strip.pixel declares drive_ext_led", () => {
    const { package: pkg, report } = build(onFrame(`strip.pixel(4, Color.Red, matrix.total() > 10);`));
    assert.deepEqual(pkg.manifest.capabilities, ["drive_ext_led", "read_matrix"]);
    assert.ok(report.notes.some((/** @type {{message: string}} */ note) => note.message.includes("external LED strip")));
  });

  test("strip.meter takes a range, which may be negative", () => {
    const pkg = pkgOf(`const d = new Delta();\non("frame", () => { strip.meter(d.update(matrix.total()), -50, 50); });\n`);
    assert.deepEqual(pkg.manifest.capabilities, ["drive_ext_led", "read_matrix"]);
  });

  test("the compiler refuses what the device would", () => {
    const refusal = (/** @type {string} */ body, /** @type {RegExp} */ message) =>
      assert.throws(() => build(onFrame(body)), (error) => error instanceof CompileError && message.test(error.message));
    refusal(`strip.pixel(${MAX_EXT_LEDS}, Color.Red, true);`, /pixel index must be 0 to 8/);
    refusal(`strip.pixel(0, Color.Purple, true);`, /expected a colour/);
    refusal(`strip.pixel(matrix.argMax(), Color.Red, true);`, /a whole constant number/);
    refusal(`strip.meter(matrix.total(), 5, 5);`, /from low to high/);
  });
});

describe("validating the strip", () => {
  const base = () => pkgOf(onFrame(`strip.pixel(2, Color.Blue, matrix.total() > 10);\nstrip.meter(matrix.total(), 0, 100);`));

  test("a valid package passes", () => {
    const pkg = base();
    validatePackage(pkg, canonicalBytes(pkg));
  });

  test("the capability must be declared", () => {
    const pkg = base();
    pkg.manifest.capabilities = pkg.manifest.capabilities.filter((/** @type {string} */ c) => c !== "drive_ext_led");
    refuses(pkg, "invalid_vm:capability_not_declared");
  });

  test("older firmware is refused through min_os", () => {
    const pkg = base();
    pkg.manifest.min_os = "v2.0.0";
    refuses(pkg, "min_os_too_low:declares_v2.0.0_needs_v2.1.0");
  });
});

describe("the strip as a board shows it", () => {
  test("a meter lights the fraction rounded up, none at lo, all at hi", () => {
    assert.equal(extMeterLit(0, 0, 100, 9), 0);
    assert.equal(extMeterLit(-5, 0, 100, 9), 0);
    assert.equal(extMeterLit(0.001, 0, 100, 9), 1);
    assert.equal(extMeterLit(50, 0, 100, 9), 5);
    assert.equal(extMeterLit(99.9, 0, 100, 9), 9);
    assert.equal(extMeterLit(100, 0, 100, 3), 3);
    assert.equal(extMeterLit(1e9, 0, 100, 3), 3);
    assert.equal(extMeterLit(Number.NaN, 0, 100, 9), 0);
  });

  test("the meter runs green to red along the strip", () => {
    assert.deepEqual(extMeterColour(0, 9), [0, 255, 0]);
    assert.deepEqual(extMeterColour(8, 9), [255, 0, 0]);
    assert.deepEqual(extMeterColour(1, 3), [127, 127, 0]);
    assert.deepEqual(extMeterColour(0, 1), [0, 255, 0]);
  });

  test("pixels draw over the meter, and past the board's count are not shown", () => {
    const pixels = new Array(MAX_EXT_LEDS).fill(null);
    pixels[0] = [0, 0, 255];
    pixels[5] = [255, 255, 255];
    const strip = renderExtLeds({ meter: { value: 100, lo: 0, hi: 100 }, pixels }, 3);
    assert.deepEqual(strip, [[0, 0, 255], [127, 127, 0], [255, 0, 0]]);
    // "off" is a colour: a pixel can cut a hole in the meter.
    pixels[1] = [0, 0, 0];
    assert.deepEqual(renderExtLeds({ meter: { value: 100, lo: 0, hi: 100 }, pixels }, 3)[1], [0, 0, 0]);
  });
});

describe("simulating the strip", () => {
  test("a pixel is lit only on runs its condition is true", () => {
    const sim = new Simulator(pkgOf(onFrame(`strip.pixel(1, Color.Green, matrix.total() > 10);`)));
    const [low, high] = flatFrames([[1, 2], [20, 20]]);
    sim.step(low);
    assert.deepEqual(sim.extLeds(3), [[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
    sim.step(high);
    assert.deepEqual(sim.extLeds(3), [[0, 0, 0], [0, 255, 0], [0, 0, 0]]);
    sim.step(low);
    assert.deepEqual(sim.extLeds(3)?.[1], [0, 0, 0]);
  });

  test("a pixel the run did not reach goes dark instead of freezing", () => {
    const sim = new Simulator(pkgOf(onFrame(`if (matrix.peak() > 15) strip.pixel(0, Color.Red, matrix.total() > 10);`)));
    const [both, onlyHit] = flatFrames([[20, 1], [6, 6]]);
    sim.step(both);
    assert.deepEqual(sim.extLedFrame()?.pixels[0], [255, 0, 0]);
    sim.step(onlyHit);
    assert.equal(sim.extLedFrame()?.pixels[0], null);
  });

  test("the meter follows its value", () => {
    const sim = new Simulator(pkgOf(onFrame(`strip.meter(matrix.total(), 0, 90);`)));
    sim.step(flatFrames([[30, 15]])[0]);
    assert.deepEqual(sim.extLedFrame()?.meter, { value: 45, lo: 0, hi: 90 });
    assert.equal(sim.extLeds(9)?.filter((rgb) => rgb.some(Boolean)).length, 5);
  });

  test("a package without drive_ext_led holds nothing", () => {
    const sim = new Simulator(pkgOf(onFrame(`led.set(Color.Red, matrix.total() > 10);`)));
    sim.step(flatFrames([[20]])[0]);
    assert.equal(sim.canDriveExtLed, false);
    assert.equal(sim.extLedFrame(), null);
    assert.equal(sim.extLeds(9), null);
  });
});
