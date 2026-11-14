// Stateful objects, regions, the other sensors, idle running and persisted
// counters: the behaviour the device's natives must match, stated by running
// small apps through the simulator.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CompileError, PackageError, Simulator, TICK_FALLBACK_MS, validatePackage } from "../lib/index.mjs";
import { resolveSpan } from "../lib/flowmath.mjs";
import { build, clone, flatFrames, onFrame } from "./helpers.mjs";

/** @param {string} body */
const pkgOf = (body) => build(body).package;

/** @param {string} body @param {RegExp} pattern */
function assertCompileError(body, pattern) {
  assert.throws(() => build(body), (error) => error instanceof CompileError && pattern.test(error.reason));
}

/** @param {unknown} doc @param {string} prefix */
function assertRejects(doc, prefix) {
  assert.throws(() => validatePackage(doc), (error) => error instanceof PackageError && error.code.startsWith(prefix));
}

/**
 * Frames of a `rows` x `cols` matrix, one value per frame broadcast to every cell.
 * @param {number[]} levels
 * @param {{rows?: number, cols?: number, msStep?: number}} [options]
 */
function levelFrames(levels, { rows = 1, cols = 1, msStep = 16 } = {}) {
  return levels.map((level, index) => ({
    seq: 1000 + index,
    timestampMs: index * msStep,
    values: new Float32Array(rows * cols).fill(level),
    rows,
    cols,
  }));
}

/** `event:detail` for every logged event. @param {Simulator} sim */
const trace = (sim) => sim.events.map((e) => `${e.event}:${e.detail}`);

/** The value of each run's `emit("v", ...)`. @param {Simulator} sim @param {Iterable<any>} frames */
const series = (sim, frames) => [...frames].map((frame) => sim.step(frame).find((e) => e.event === "v")?.value);

describe("events and edges", () => {
  test("a value reported once a press ends, never at start-up", () => {
    const pkg = pkgOf(`const step = new Threshold(10, 0);
const peak = new PeakSince();
on("frame", () => {
  const a = matrix.total();
  step.update(a);
  event("step", step.value);
  peak.update(a, step.rose);
  if (step.fell) emit("step_peak", peak.value);
});
`);
    const sim = new Simulator(pkg, { appName: "demo" }).run(flatFrames([[0], [0], [15], [40], [25], [0], [0], [12], [18], [0]]));
    assert.deepEqual(trace(sim), ["step:rise", "step:fall", "step_peak:40.000", "step:rise", "step:fall", "step_peak:18.000"]);
  });

  test("a condition may compare against a negative number", () => {
    const sim = new Simulator(pkgOf(onFrame(`event("low", matrix.total() - 10 < -5);`)), { appName: "demo" })
      .run(flatFrames([[8], [4], [8]]));
    assert.deepEqual(trace(sim), ["low:rise", "low:fall"]);
  });
});

describe("time without windows", () => {
  const timed = (/** @type {string} */ cls) => pkgOf(`const t = new ${cls}();\non("frame", () => { emit("v", t.update(matrix.total() > 10)); });\n`);

  test("Duration times how long its input has held", () => {
    assert.deepEqual(series(new Simulator(timed("Duration")), flatFrames([[0], [20], [20], [20], [0], [20]], { msStep: 100 })),
      [0, 0, 100, 200, 0, 0]);
  });

  test("Duration is not limited to 128 frames", () => {
    const sim = new Simulator(timed("Duration"));
    const values = series(sim, flatFrames(Array.from({ length: 2000 }, () => [20]), { msStep: 1000 }));
    assert.equal(values.at(-1), 1999000);
  });

  test("Interval measures rise to rise, and is 0 until the second rise", () => {
    assert.deepEqual(series(new Simulator(timed("Interval")), flatFrames([[20], [0], [0], [20], [0], [20]], { msStep: 50 })),
      [0, 0, 0, 150, 150, 100]);
  });

  test("Counter's reset zeroes it on the reset's rise", () => {
    const sim = new Simulator(pkgOf(`const n = new Counter();\non("frame", () => { emit("v", n.update(matrix.total() > 10, button.pressed())); });\n`));
    assert.deepEqual(series(sim, flatFrames([[20], [0], [20], [0]])), [1, 1, 2, 2]);
    sim.pressButton();
    assert.deepEqual(series(sim, flatFrames([[0]])), [0]);
  });
});

describe("regions", () => {
  test("percent bounds resolve against the frame's own shape", () => {
    assert.deepEqual(resolveSpan(0, 50, true, 15), { lo: 0, hi: 7 });
    assert.deepEqual(resolveSpan(50, 100, true, 15), { lo: 7, hi: 14 });
    assert.deepEqual(resolveSpan(0, 50, true, 4), { lo: 0, hi: 1 });
    assert.deepEqual(resolveSpan(50, 100, true, 4), { lo: 2, hi: 3 });
    // Never empty on a non-empty matrix.
    assert.deepEqual(resolveSpan(40, 41, true, 2), { lo: 0, hi: 0 });
    assert.deepEqual(resolveSpan(100, 100, true, 5), { lo: 4, hi: 4 });
    assert.deepEqual(resolveSpan(3, 9, false, 5), { lo: 3, hi: 9 });
  });

  test("one package sums the same half of a 5x7 and a 15x15 matrix", () => {
    const pkg = pkgOf(`const left = new Region({ rows: [0, 100], cols: [0, 50], percent: true });\non("frame", () => { emit("v", left.sum()); });\n`);
    for (const [rows, cols, expected] of [[5, 7, 5 * 4], [15, 15, 15 * 8]]) {
      assert.deepEqual(series(new Simulator(pkg), levelFrames([1], { rows, cols })), [expected], `${rows}x${cols}`);
    }
  });

  test("an absolute region reads fixed cells", () => {
    const pkg = pkgOf(`const heel = new Region({ rows: [1, 1], cols: [0, 2] });\non("frame", () => { emit("v", heel.sum()); });\n`);
    assert.deepEqual(series(new Simulator(pkg), levelFrames([2], { rows: 3, cols: 4 })), [6]);
  });

  test("a region is checked when compiled", () => {
    assertCompileError(`const r = new Region({ rows: [5, 2], cols: [0, 3] });\non("frame", () => { emit("v", r.sum()); });\n`, /inverted/);
    assertCompileError(`const r = new Region({ rows: [0, 120], cols: [0, 3], percent: true });\non("frame", () => { emit("v", r.sum()); });\n`, /100/);
    assertCompileError(`const r = new Region({ rows: [0, 1], cols: [0, 3], scale: 2 });\n`, /unknown Region option 'scale'/);
  });

  test("peak, active and the centroids work over a region", () => {
    const pkg = pkgOf(`const right = new Region({ rows: [0, 100], cols: [50, 100], percent: true });
on("frame", () => {
  emit("p", right.peak());
  emit("n", right.active(5));
  emit("r", right.rowCentroid());
  emit("c", right.colCentroid());
});
`);
    // 2x4: only the right half's bottom-right cell is loaded.
    const values = new Float32Array([100, 0, 0, 0, 0, 0, 3, 200]);
    const sim = new Simulator(pkg).run([{ seq: 1, timestampMs: 0, values, rows: 2, cols: 4 }]);
    // Peak 200 (the left half's 100 is outside), one cell >= 5, centroid at
    // whole-matrix row 1, column 3 (the 3 is under the contact threshold).
    assert.deepEqual(sim.events.map((e) => e.value), [200, 1, 1, 3]);
  });
});

describe("the other sensors", () => {
  test("imu needs read_imu, and holds without a sample", () => {
    const pkg = pkgOf(onFrame(`emit("x", imu.ax); emit("t", imu.pitch);`));
    assert.ok(pkg.manifest.capabilities.includes("read_imu"));
    const sim = new Simulator(pkg);
    const [x, pitch] = sim.step({ ...levelFrames([0])[0], imu: [0.5, 0, 0.8660254, 0, 0, 0] }).map((e) => e.value);
    assert.equal(x, Math.fround(0.5));
    assert.ok(Math.abs(/** @type {number} */ (pitch) - -30) < 0.01);
    assert.equal(sim.step(levelFrames([0])[0])[0].value, Math.fround(0.5), "held");

    const stripped = clone(pkg);
    stripped.manifest.capabilities = stripped.manifest.capabilities.filter((/** @type {string} */ c) => c !== "read_imu");
    assertRejects(stripped, "invalid_vm:capability_not_declared");
  });

  test("mag reads microtesla and a 0-360 heading", () => {
    const pkg = pkgOf(onFrame(`emit("h", mag.heading); emit("s", mag.strength);`));
    assert.ok(pkg.manifest.capabilities.includes("read_mag"));
    const [heading, strength] = new Simulator(pkg).step({ ...levelFrames([0])[0], mag: [0, -30, 40] }).map((e) => /** @type {number} */ (e.value));
    assert.ok(Math.abs(heading - 270) < 0.01);
    assert.ok(Math.abs(strength - 50) < 0.001);
    assertCompileError(onFrame(`emit("h", mag.north);`), /mag has/);
  });

  test("battery() is -1 without a reading, linked() false without a link", () => {
    const pkg = pkgOf(onFrame(`emit("b", battery()); event("up", linked());`));
    assert.ok(pkg.manifest.capabilities.includes("power"));
    assert.ok(pkg.manifest.capabilities.includes("link"));
    const sim = new Simulator(pkg, { appName: "demo" });
    sim.step(levelFrames([0])[0]);
    sim.setBattery(62.5);
    sim.setLinked(true);
    sim.step(levelFrames([0])[0]);
    assert.deepEqual(trace(sim), ["b:-1.000", "b:62.500", "up:rise"]);
  });

  test("Math.sqrt of a negative is 0; atan2deg is in degrees", () => {
    const sim = new Simulator(pkgOf(onFrame(`emit("r", Math.sqrt(16)); emit("n", Math.sqrt(0 - 4)); emit("a", atan2deg(1, 0));`)));
    assert.deepEqual(sim.step(levelFrames([0])[0]).map((e) => e.value),
      [4, 0, Math.fround(Math.fround(Math.PI / 2) * Math.fround(57.29578))]);
  });
});

describe("idle running", () => {
  test("on(\"idle\") declares tick", () => {
    assert.ok(pkgOf(`on("idle", () => { emit("u", uptime()); });\n`).manifest.capabilities.includes("tick"));
  });

  test("idle runs only while frames are absent, and matrix readings hold", () => {
    const pkg = pkgOf(`let last = 0;\non("frame", () => { last = matrix.total(); });\non("idle", () => { emit("a", matrix.total()); emit("u", uptime()); });\n`);
    const sim = new Simulator(pkg);
    sim.step({ seq: 1, timestampMs: 1000, values: [42], rows: 1, cols: 1 });
    assert.deepEqual(sim.tick(1000 + TICK_FALLBACK_MS - 1), []);
    assert.equal(sim.ticks, 0, "a frame arrived too recently");
    const [total, uptime] = sim.tick(1000 + TICK_FALLBACK_MS).map((e) => e.value);
    assert.equal(sim.ticks, 1);
    assert.equal(total, 42, "held from the last frame");
    assert.equal(uptime, Math.fround((1000 + TICK_FALLBACK_MS) / 1000));
  });

  test("an app without a tick handler never runs on one", () => {
    const sim = new Simulator(pkgOf(onFrame(`emit("a", matrix.total());`)));
    sim.tick(10_000);
    assert.equal(sim.ticks, 0);
    assert.deepEqual(sim.events, []);
  });
});

describe("persisted counters", () => {
  const pkg = () => pkgOf(`const n = new Counter({ persist: true });\non("frame", () => { emit("v", n.update(matrix.total() > 10)); });\n`);

  test("persist declares the capability and flags the node", () => {
    const doc = pkg();
    assert.ok(doc.manifest.capabilities.includes("persist"));
    const stripped = clone(doc);
    stripped.manifest.capabilities = stripped.manifest.capabilities.filter((/** @type {string} */ c) => c !== "persist");
    assertRejects(stripped, "capability_not_declared:persist");
  });

  test("only a Counter can persist", () => {
    assertCompileError(`const n = new Mean({ persist: true });\n`, /window/);
  });

  test("a restored count carries on", () => {
    const first = new Simulator(pkg()).run(flatFrames([[20], [0], [20], [0]]));
    const saved = first.persisted();
    assert.deepEqual(Object.values(saved), [2]);
    const rebooted = new Simulator(pkg(), { restore: saved });
    assert.deepEqual(series(rebooted, flatFrames([[20]])), [3]);
  });
});

describe("recordings feed the sensors", () => {
  test("the Acc_*, Gyro_* and Mag_* columns become imu and mag samples", async () => {
    const { parseSamplesCsv } = await import("../lib/index.mjs");
    const csv = [
      "timestamp_ms,P1,P2,P3,P4,Mag_x,Mag_y,Mag_z,Gyro_x,Gyro_y,Gyro_z,Acc_x,Acc_y,Acc_z,frame_seq",
      "1000,1,2,3,4,30,-5,12,1.5,2.5,3.5,0.1,0.2,0.97,7",
    ].join("\n");
    const [frame] = parseSamplesCsv(csv);
    assert.deepEqual([...(frame.imu ?? [])], [0.1, 0.2, 0.97, 1.5, 2.5, 3.5].map(Math.fround));
    assert.deepEqual([...(frame.mag ?? [])], [30, -5, 12]);
    const sim = new Simulator(pkgOf(onFrame(`emit("z", imu.az); emit("x", mag.x);`))).run([frame]);
    assert.deepEqual(sim.events.map((e) => e.value), [Math.fround(0.97), 30]);
  });

  test("an old recording without them has no samples", async () => {
    const { parseSamplesCsv } = await import("../lib/index.mjs");
    const [frame] = parseSamplesCsv("timestamp_ms,P1,frame_seq\n5,1,1\n");
    assert.equal(frame.imu, undefined);
    assert.equal(frame.mag, undefined);
  });
});
