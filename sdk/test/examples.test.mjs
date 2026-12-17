// The example apps in sdk/examples, and through them the v2.1.0 system calls:
// storage, messages between apps, device settings, I2C and UART, against the
// simulated device the Desktop's App Studio also uses.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { SimBus, SimDevice, VmSimulator, compileSource, validatePackage } from "../lib/index.mjs";
import { ROOT, build, onFrame } from "./helpers.mjs";

const EXAMPLES = join(ROOT, "sdk", "examples");

/** @param {string} name */
const example = (name) => compileSource(readFileSync(join(EXAMPLES, `${name}.nhs`), "utf8"));

/** A 4x4 frame with `level` in every cell. @param {number} seq @param {number} level */
const frame = (seq, level) => ({ seq, timestampMs: seq * 20, values: new Array(16).fill(level), rows: 4, cols: 4 });

describe("every example", () => {
  test("compiles and validates", () => {
    const names = readdirSync(EXAMPLES).filter((f) => f.endsWith(".nhs"));
    assert.ok(names.length >= 6);
    for (const name of names) validatePackage(compileSource(readFileSync(join(EXAMPLES, name), "utf8")).package);
  });

  test("reports the dangerous capabilities it needs", () => {
    assert.deepEqual(example("csv_logger").report.dangerous, ["storage"]);
    assert.deepEqual(example("i2c_tmp117").report.dangerous, ["io_i2c"]);
    assert.deepEqual(example("uart_echo").report.dangerous, ["io_uart"]);
    assert.deepEqual(example("histogram").report.dangerous, []);
    assert.deepEqual(example("ipc_heel").report.dangerous, []);
  });
});

describe("histogram: arrays, loops and computed OLED rows", () => {
  test("draws the busiest bins and the button clears them", () => {
    const sim = new VmSimulator(example("histogram").package);
    for (let i = 1; i <= 30; i += 1) sim.step({ seq: i, timestampMs: i * 20, values: [i < 20 ? 300 : 1500], rows: 1, cols: 1 });
    const rows = sim.oledRows();
    assert.equal(rows[0]?.kind, "bar");
    assert.ok(Math.abs((rows[0]?.value ?? 0) - (19 * 100) / 30) < 1e-3, `top bin ${rows[0]?.value}`);
    assert.ok(Math.abs((rows[1]?.value ?? 0) - (11 * 100) / 30) < 1e-3);
    assert.equal(rows[2], null);
    sim.pressButton();
    sim.step({ seq: 31, timestampMs: 640, values: [1500], rows: 1, cols: 1 });
    assert.equal(sim.oledRows()[0]?.value, 100);
  });
});

describe("csv_logger: store", () => {
  test("appends a row a second while loaded and keeps the best across a restart", () => {
    const device = new SimDevice();
    const first = new VmSimulator(example("csv_logger").package, { device });
    for (let i = 1; i <= 200; i += 1) first.step({ seq: i, timestampMs: 1000 + i * 20, values: new Array(4).fill(100), rows: 2, cols: 2 });
    first.stop(6000);
    const rows = device.fileText("ex_logger", "load").trim().split("\n");
    assert.ok(rows.length >= 3 && rows.length <= 5, `${rows.length} rows`);
    assert.match(rows[0], /^\d+,400,100,4,$/, "four columns and an empty fifth");
    assert.equal(device.valuesOf("ex_logger").get("best"), 400);

    const again = new VmSimulator(example("csv_logger").package, { device });
    again.step({ seq: 1, timestampMs: 0, values: [0, 0, 0, 0], rows: 2, cols: 2 });
    assert.equal(again.oledRows()[1]?.value, 400, "best restored in on(\"start\")");
    again.pressButton();
    again.step({ seq: 2, timestampMs: 20, values: [0, 0, 0, 0], rows: 2, cols: 2 });
    assert.equal(device.fileText("ex_logger", "load"), "", "the button cleared the file");
  });

  test("the 16 KB quota stops appends and logs store_full", () => {
    const device = new SimDevice();
    const sim = new VmSimulator(build(onFrame(`emit("ok", store.append("big", matrix.total(), 123456.7, 234567.8, 345678.9) ? 1 : 0);`)).package, { device });
    let ok = 0;
    for (let i = 1; i <= 800; i += 1) ok += sim.step(frame(i, 1)).find((e) => e.event === "ok")?.value ?? 0;
    assert.ok(device.usedBytes("demo") <= 16384);
    assert.ok(ok > 300 && ok < 800, `${ok} rows fit`);
    assert.ok(sim.events.some((e) => e.event === "store_full"));
  });
});

describe("ipc: messages between apps", () => {
  test("a strike published by one app is counted by the other", () => {
    const bus = new SimBus();
    const heel = new VmSimulator(example("ipc_heel").package, { bus });
    const counter = new VmSimulator(example("ipc_counter").package, { bus });
    const loads = [0, 0, 50, 90, 60, 0, 0, 40, 30, 0, 0];
    loads.forEach((level, i) => {
      heel.step(frame(i + 1, level));
      counter.step(frame(i + 1, level));
    });
    // Rear half of a 4x4: 8 cells.
    assert.deepEqual(counter.events.filter((e) => e.event === "strike").map((e) => e.value), [720, 320]);
    assert.equal(counter.oledRows()[0]?.value, 2);
    assert.equal(counter.oledRows()[1]?.value, 520);
  });

  test("a full inbox drops messages and counts them", () => {
    const bus = new SimBus();
    const sender = new VmSimulator(build(onFrame(`for (let i = 0; i < 6; i++) app.publish("t", i);`)).package, { bus });
    const receiver = new VmSimulator(build(`on("message", "t", (v) => { emit("got", v); });\non("frame", () => {});\n`).package, { bus });
    sender.step(frame(1, 0));
    receiver.step(frame(1, 0));
    assert.deepEqual(receiver.events.map((e) => e.value), [0, 1, 2, 3]);
    assert.equal(receiver.messagesDropped, 2);
  });

  test("an app does not hear its own messages, nor topics it has no handler for", () => {
    const bus = new SimBus();
    const both = new VmSimulator(build(`on("message", "a", (v) => { emit("a", v); });\non("frame", () => { app.publish("a", 1); app.publish("b", 2); });\n`).package, { bus });
    const other = new VmSimulator(build(`on("message", "a", (v) => { emit("a", v); });\non("frame", () => {});\n`).package, { bus });
    both.step(frame(1, 0));
    both.step(frame(2, 0));
    other.step(frame(1, 0));
    assert.deepEqual(both.events, []);
    assert.deepEqual(other.events.map((e) => e.event), ["a", "a"]);
  });
});

describe("device control", () => {
  test("a setting changes within range, at most once a second, and is restored on stop", () => {
    const device = new SimDevice();
    const before = device.config["scan.target_fps"];
    const sim = new VmSimulator(build(onFrame(`emit("set", device.configSet("scan.target_fps", matrix.total()) ? 1 : 0); emit("fps", device.configGet("scan.target_fps"));`)).package, { device });
    const results = [[1, 30], [2, 25], [60, 500], [120, 20]].map(([seq, level]) => {
      const events = sim.step({ seq, timestampMs: seq * 20, values: [level], rows: 1, cols: 1 });
      return events.map((e) => e.value);
    });
    assert.deepEqual(results, [[1, 30], [0, 30], [0, 30], [1, 20]]);
    sim.stop(5000);
    assert.equal(device.config["scan.target_fps"], before);
  });

  test("a paused stream resumes when the app stops", () => {
    const device = new SimDevice();
    const sim = new VmSimulator(build(onFrame(`device.stream(false);`)).package, { device });
    sim.step(frame(1, 0));
    assert.equal(device.streaming, false);
    sim.stop(100);
    assert.equal(device.streaming, true);
  });
});

describe("i2c_tmp117", () => {
  test("reads the device id once and the temperature every half second", () => {
    const regs = new Array(256).fill(0);
    regs[0x00] = 0x0c; regs[0x01] = 0x80; // 3200 * 0.0078125 = 25 C
    regs[0x0f] = 0x01; regs[0x10] = 0x17;
    const device = new SimDevice({ i2c: { 0x48: regs } });
    const sim = new VmSimulator(example("i2c_tmp117").package, { device });
    for (let t = 1; t <= 10; t += 1) sim.tick(t * 100);
    assert.deepEqual(sim.events.filter((e) => e.event === "temp_c").map((e) => e.value), [25, 25]);
  });

  test("without the sensor it shows nothing", () => {
    const sim = new VmSimulator(example("i2c_tmp117").package, { device: new SimDevice() });
    for (let t = 1; t <= 10; t += 1) sim.tick(t * 100);
    assert.deepEqual(sim.events.filter((e) => e.event === "temp_c"), []);
  });

  test("the board's own chips are refused: a constant address at compile time, a computed one with -1", () => {
    assert.throws(() => build(onFrame(`emit("x", i2c.read8(0x68, 0));`)), /board's own chips/);
    const device = new SimDevice({ i2c: { 0x68: new Array(256).fill(7) } });
    const sim = new VmSimulator(build(onFrame(`emit("x", i2c.read8(0x60 + matrix.total(), 0));`)).package, { device });
    assert.equal(sim.step({ seq: 1, timestampMs: 0, values: [8], rows: 1, cols: 1 })[0].value, -1);
  });
});

describe("uart_echo", () => {
  test("echoes what arrives and closes the port on stop", () => {
    const device = new SimDevice({ uartLoopback: false });
    const sim = new VmSimulator(example("uart_echo").package, { device });
    sim.tick(100);
    assert.equal(device.uartBaud, 115200);
    device.uartRx.push(0x68, 0x69);
    sim.tick(200);
    assert.deepEqual(device.uartTx, [0x68, 0x69]);
    assert.equal(sim.events.at(-1)?.value, 2);
    sim.stop(300);
    assert.equal(device.uartBaud, 0);
  });

  test("a baud rate out of range does not open the port", () => {
    const device = new SimDevice();
    const sim = new VmSimulator(build(onFrame(`emit("open", uart.open(300) ? 1 : 0);`)).package, { device });
    assert.equal(sim.step(frame(1, 0))[0].value, 0);
  });
});
