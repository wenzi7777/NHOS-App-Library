// The firmware's VM (VmCore.cpp) against this library's (vm.mjs).
//
// Both read the same image and see the same runs -- events, frames, ticks,
// fuel limits -- and must report the same: verdict, host calls in order,
// every arena slot bit for bit. Corrupted images check the verifiers agree on
// what they accept, and whatever both accept runs under the sanitizers, so an
// image the verifier passes cannot take the interpreter out of bounds.
//
// Skipped when the firmware is not checked out beside this repository or no
// C++ toolchain can link (on macOS 27 see the CXX wrapper in the README).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { compileSource } from "../lib/index.mjs";
import { CAPABILITIES } from "../lib/opset.mjs";
import { VM_EVENTS } from "../lib/vmset.mjs";
import { RUN_DONE, RUN_SUSPENDED, VmMachine, VmImageError, fromBase64, verifyImage } from "../lib/vm.mjs";
import { APPS, FIRMWARE, HEADER, appsWith, randomProgram, rng } from "./helpers.mjs";

/** @param {string} source */
const imageOf = (source) => fromBase64(compileSource(source).package.vm);

const present = existsSync(join(FIRMWARE, "VmCore.cpp"));
const cxx = process.env.CXX ?? "c++";
const cxxflags = (process.env.CXXFLAGS ?? "").split(/\s+/).filter(Boolean);
const dir = mkdtempSync(join(tmpdir(), "nhos-vm-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const HARNESS = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <vector>
#include "VmCore.h"
using namespace nhos;

static uint32_t bits(float v) { uint32_t u; memcpy(&u, &v, 4); return u; }

struct Sink : VmHostSink {
  void vmEmitEvent(const char* e, bool rise) override { printf("E %s %d\n", e, rise ? 1 : 0); }
  void vmEmitValue(const char* e, float v) override { printf("V %s %08x\n", e, bits(v)); }
  void vmLog(const char* t, float v) override { printf("L %s %08x\n", t, bits(v)); }
  void vmLed(bool on, const uint8_t rgb[3], uint16_t s) override {
    printf("D %d %u %u %u %u\n", on ? 1 : 0, rgb[0], rgb[1], rgb[2], s);
  }
  // v2.1.0 hooks: deterministic stand-ins, mirrored by EXT_STUBS below.
  static void fmt(float v) { if (v != v) printf(" nan"); else printf(" %08x", bits(v)); }
  float vmStoreGet(const char* k) override { printf("SG %s\n", k); return strlen(k) * 1.5f; }
  void vmStoreSet(const char* k, float v) override { printf("SS %s", k); fmt(v); printf("\n"); }
  bool vmStoreAppend(const char* f, uint32_t now, const float v[4]) override {
    printf("SA %s %u", f, now);
    for (int i = 0; i < 4; ++i) fmt(v[i]);
    printf("\n");
    return now % 2 == 0;
  }
  void vmStoreClear(const char* f) override { printf("SC %s\n", f); }
  void vmPublish(const char* t, float v) override { printf("P %s", t); fmt(v); printf("\n"); }
  float vmConfigGet(const char* k) override { printf("CG %s\n", k); return static_cast<float>(strlen(k)); }
  bool vmConfigSet(const char* k, float v, uint32_t now) override {
    printf("CS %s", k); fmt(v); printf(" %u\n", now);
    return v > 1.0f;
  }
  void vmStream(bool on) override { printf("ST %d\n", on ? 1 : 0); }
  bool vmI2cRead(uint8_t a, uint8_t r, uint8_t* out, uint8_t n) override {
    printf("IR %u %u %u\n", a, r, n);
    if (a % 3 == 0) return false;
    for (uint8_t i = 0; i < n; ++i) out[i] = static_cast<uint8_t>((r + i * 7 + a) & 255);
    return true;
  }
  bool vmI2cWrite(uint8_t a, const uint8_t* b, uint8_t n) override {
    printf("IW %u", a);
    for (uint8_t i = 0; i < n; ++i) printf(" %u", b[i]);
    printf("\n");
    return a % 2 == 0;
  }
  bool vmUartOpen(uint32_t baud) override { printf("UO %u\n", baud); return (baud / 1200) % 2 == 0; }
  void vmUartClose() override { printf("UC\n"); }
  int32_t vmUartWrite(const uint8_t* b, uint8_t n) override {
    printf("UW");
    for (uint8_t i = 0; i < n; ++i) printf(" %u", b[i]);
    printf("\n");
    return n;
  }
  int32_t vmUartAvailable() override { printf("UA\n"); return 3; }
  int32_t vmUartRead() override { printf("UR\n"); return 65; }
};

static std::vector<float> readFloats(char*& p, int n) {
  std::vector<float> out;
  for (int i = 0; i < n; ++i) { uint32_t u = strtoul(p, &p, 16); float f; memcpy(&f, &u, 4); out.push_back(f); }
  return out;
}

int main() {
  static char line[1 << 20];
  std::vector<uint8_t> memory;
  VmMachine m;
  Sink sink;
  while (fgets(line, sizeof line, stdin)) {
    char* p = line;
    if (strncmp(p, "image ", 6) == 0) {
      p += 6;
      char* hex = strtok(p, " ");
      unsigned caps = strtoul(strtok(nullptr, " "), nullptr, 10);
      unsigned cells = strtoul(strtok(nullptr, " \n"), nullptr, 10);
      size_t len = strlen(hex) / 2;
      std::vector<uint8_t> img(len);
      for (size_t i = 0; i < len; ++i) { char b[3] = {hex[2 * i], hex[2 * i + 1], 0}; img[i] = strtoul(b, nullptr, 16); }
      VmVerified v;
      const char* error = "";
      m.unbind();
      if (!vmVerify(img.data(), len, caps, cells, v, error)) { printf("verify err\n"); fflush(stdout); continue; }
      printf("verify ok %d %u %u %u\n", v.loopFree ? 1 : 0, v.estimatedNs, v.maxStack, v.usedCapabilities);
      // Exactly the pool bytes, so the sanitizer sees any overrun.
      memory.assign(v.layout.poolBytes(), 0xA5);
      memcpy(memory.data(), img.data(), len);
      m.bind(memory.data(), v.layout);
    } else if (strncmp(p, "run ", 4) == 0 && m.bound()) {
      p += 4;
      int event = strtol(p, &p, 10), pressed = strtol(p, &p, 10);
      VmContext ctx;
      ctx.nowMs = strtoul(p, &p, 10);
      ctx.frameSeq = strtoul(p, &p, 10);
      ctx.battery = readFloats(p, 1)[0];
      ctx.linked = strtol(p, &p, 10) != 0;
      float load = readFloats(p, 1)[0];
      int grace = strtol(p, &p, 10);
      unsigned fuel = strtoul(p, &p, 10);
      int haveImu = strtol(p, &p, 10);
      std::vector<float> imu = readFloats(p, haveImu ? 6 : 0);
      int haveMag = strtol(p, &p, 10);
      std::vector<float> mag = readFloats(p, haveMag ? 3 : 0);
      int rows = strtol(p, &p, 10), cols = strtol(p, &p, 10);
      std::vector<float> values = readFloats(p, rows * cols);
      if (haveImu) ctx.imu = imu.data();
      if (haveMag) ctx.mag = mag.data();
      if (rows > 0) { ctx.values = values.data(); ctx.rows = rows; ctx.cols = cols; ctx.cells = rows * cols; }
      // The message a message run carries: "-" for none.
      while (*p == ' ') ++p;
      char* topicAt = p;
      while (*p != '\0' && *p != ' ' && *p != '\n') ++p;
      char topic[64] = {0};
      memcpy(topic, topicAt, static_cast<size_t>(p - topicAt) < sizeof(topic) - 1 ? p - topicAt : sizeof(topic) - 1);
      float messageValue = readFloats(p, 1)[0];
      if (strcmp(topic, "-") != 0) {
        ctx.hasMessage = true;
        ctx.messageTopic = vmHash(topic);
        ctx.messageValue = messageValue;
      }
      m.setBudget(load, grace);
      if (!m.suspended()) {
        if (!m.hasEntry(static_cast<VmEvent>(event))) { printf("R none\n"); fflush(stdout); continue; }
        m.begin(static_cast<VmEvent>(event), pressed != 0);
      }
      VmRunResult r = m.run(ctx, sink, fuel);
      printf("R %d %u %d %d %d %d", static_cast<int>(r), m.fault(), m.runDegraded() ? 1 : 0,
             m.persistDirty() ? 1 : 0, m.ledHeld() ? 1 : 0, m.suspended() ? 1 : 0);
      m.clearPersistDirty();
      for (int i = 0; i < 4; ++i) printf(" %u", m.displayPc(i));
      for (int i = 0; i < 9; ++i) printf(" %u", m.pixelPc(i));
      printf(" %u |", m.meterPc());
      for (uint16_t i = 0; i < m.layout().arena; ++i) printf(" %08x", bits(m.slot(i)));
      printf("\n");
      fflush(stdout);
    }
  }
  return 0;
}
`;

const binary = join(dir, "vm-harness");
const built = present && (() => {
  try {
    writeFileSync(join(dir, "harness.cpp"), HARNESS);
    // atan2f differs from fround(Math.atan2) by an ulp now and then (the
    // FlowMath contract test allows for it); here the firmware's FlowMath
    // takes the library's atan2, so everything else can be compared bit
    // for bit -- one ulp flips a threshold and the traces part ways.
    const flowMath = readFileSync(join(FIRMWARE, "FlowMath.cpp"), "utf8");
    assert.ok(flowMath.includes("atan2f(y, x)"), "FlowMath.cpp no longer calls atan2f(y, x)");
    writeFileSync(join(dir, "FlowMath.cpp"), flowMath.replace("atan2f(y, x)",
      "static_cast<float>(atan2(static_cast<double>(y), static_cast<double>(x)))"));
    execFileSync(cxx, [...cxxflags, "-std=c++17", "-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=undefined",
      "-I", FIRMWARE, join(dir, "harness.cpp"), join(FIRMWARE, "VmCore.cpp"), join(dir, "FlowMath.cpp"), "-o", binary],
    { stdio: ["ignore", "ignore", "pipe"] });
    return true;
  } catch (error) {
    const stderr = /** @type {any} */ (error).stderr?.toString() ?? "";
    // A compile error in the firmware is a failure; a missing toolchain is a skip.
    if (/error:/.test(stderr) && !/ld: |tapi|linker command failed/.test(stderr)) throw new Error(stderr);
    return false;
  }
})();
const skip = !present ? "NewHorizonsOS-OTA is not checked out beside this repo"
  : !built ? "no C++ toolchain that links (set CXX / CXXFLAGS)" : false;

const ALL_CAPS = Object.values(CAPABILITIES).reduce((a, b) => a | b, 0);
const f32bits = (/** @type {number} */ v) => {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, v, true);
  return view.getUint32(0, true).toString(16).padStart(8, "0");
};
const hex = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("hex");

/**
 * One scripted run.
 * @typedef {{event: number, pressed: boolean, nowMs: number, frameSeq: number, battery: number, linked: boolean,
 *   load: number, grace: number, fuel: number, imu: number[]|null, mag: number[]|null,
 *   frame: {rows: number, cols: number, values: number[]}|null, message?: {topic: string, value: number}|null}} Run
 */

/** @param {Run} r */
function runLine(r) {
  const parts = ["run", r.event, r.pressed ? 1 : 0, r.nowMs, r.frameSeq, f32bits(r.battery), r.linked ? 1 : 0,
    f32bits(r.load), r.grace, r.fuel,
    r.imu ? 1 : 0, ...(r.imu ?? []).map(f32bits), r.mag ? 1 : 0, ...(r.mag ?? []).map(f32bits),
    r.frame ? r.frame.rows : 0, r.frame ? r.frame.cols : 0, ...(r.frame ? r.frame.values.map(f32bits) : []),
    r.message ? r.message.topic : "-", f32bits(r.message ? r.message.value : 0)];
  return parts.join(" ");
}

/**
 * The harness Sink's v2.1.0 hooks, line for line.
 * @param {string[]} out
 */
function extStubs(out) {
  const fmt = (/** @type {number} */ v) => (Number.isNaN(v) ? "nan" : f32bits(v));
  return {
    storeGet: (/** @type {string} */ k) => { out.push(`SG ${k}`); return k.length * 1.5; },
    storeSet: (/** @type {string} */ k, /** @type {number} */ v) => { out.push(`SS ${k} ${fmt(v)}`); },
    storeAppend: (/** @type {string} */ f, /** @type {number} */ now, /** @type {number[]} */ v) => {
      out.push(`SA ${f} ${now} ${v.map(fmt).join(" ")}`);
      return now % 2 === 0;
    },
    storeClear: (/** @type {string} */ f) => { out.push(`SC ${f}`); },
    publish: (/** @type {string} */ t, /** @type {number} */ v) => { out.push(`P ${t} ${fmt(v)}`); },
    configGet: (/** @type {string} */ k) => { out.push(`CG ${k}`); return k.length; },
    configSet: (/** @type {string} */ k, /** @type {number} */ v, /** @type {number} */ now) => {
      out.push(`CS ${k} ${fmt(v)} ${now}`);
      return v > 1;
    },
    stream: (/** @type {boolean} */ on) => { out.push(`ST ${on ? 1 : 0}`); },
    i2cRead: (/** @type {number} */ a, /** @type {number} */ r, /** @type {number} */ n) => {
      out.push(`IR ${a} ${r} ${n}`);
      if (a % 3 === 0) return null;
      return Array.from({ length: n }, (_, i) => (r + i * 7 + a) & 255);
    },
    i2cWrite: (/** @type {number} */ a, /** @type {number[]} */ b) => {
      out.push(`IW ${a}${b.map((x) => ` ${x}`).join("")}`);
      return a % 2 === 0;
    },
    uartOpen: (/** @type {number} */ baud) => { out.push(`UO ${baud}`); return Math.floor(baud / 1200) % 2 === 0; },
    uartClose: () => { out.push("UC"); },
    uartWrite: (/** @type {number[]} */ b) => { out.push(`UW${b.map((x) => ` ${x}`).join("")}`); return b.length; },
    uartAvailable: () => { out.push("UA"); return 3; },
    uartRead: () => { out.push("UR"); return 65; },
  };
}

/**
 * What vm.mjs says for the same script, in the harness's format.
 * @param {Uint8Array} image
 * @param {number} caps
 * @param {number} cells
 * @param {Run[]} runs
 */
function expected(image, caps, cells, runs) {
  /** @type {string[]} */
  const out = [];
  let machine;
  try {
    const v = verifyImage(image, { capabilities: caps, cellCount: cells });
    out.push(`verify ok ${v.loopFree ? 1 : 0} ${v.estimatedNs} ${v.maxStack} ${v.capabilities}`);
    machine = new VmMachine(image, { capabilities: caps, cellCount: cells });
  } catch (error) {
    if (!(error instanceof VmImageError)) throw error;
    out.push("verify err");
    return out;
  }
  const host = {
    emitEvent: (/** @type {string} */ e, /** @type {string} */ d) => out.push(`E ${e} ${d === "rise" ? 1 : 0}`),
    emitValue: (/** @type {string} */ e, /** @type {number} */ v) => out.push(`V ${e} ${f32bits(v)}`),
    log: (/** @type {string} */ t, /** @type {number} */ v) => out.push(`L ${t} ${f32bits(v)}`),
    led: (/** @type {boolean} */ on, /** @type {readonly number[]} */ rgb, /** @type {number} */ s) =>
      out.push(`D ${on ? 1 : 0} ${rgb[0]} ${rgb[1]} ${rgb[2]} ${s}`),
    ext: extStubs(out),
  };
  for (const r of runs) {
    machine.budgetLoad = Math.fround(r.load);
    machine.graceLeft = r.grace;
    if (!machine.suspended) {
      if (!machine.hasEntry(r.event)) { out.push("R none"); continue; }
      machine.begin(r.event, r.pressed);
    }
    const ctx = {
      nowMs: r.nowMs, frameSeq: r.frameSeq, battery: Math.fround(r.battery), linked: r.linked,
      imu: r.imu ? Float32Array.from(r.imu) : null, mag: r.mag ? Float32Array.from(r.mag) : null,
      frame: r.frame ? { rows: r.frame.rows, cols: r.frame.cols, values: Float32Array.from(r.frame.values) } : null,
      message: r.message ? { topic: r.message.topic, value: Math.fround(r.message.value) } : null,
    };
    const result = machine.run(ctx, host, r.fuel);
    const code = result === RUN_DONE ? 0 : result === RUN_SUSPENDED ? 1 : 2;
    const slots = Array.from(machine.f, f32bits).join(" ");
    out.push(`R ${code} ${machine.fault} ${machine.runDegraded ? 1 : 0} ${machine.persistDirty ? 1 : 0} ${machine.ledHeld ? 1 : 0} `
      + `${machine.suspended ? 1 : 0} ${machine.displayPc.join(" ")} ${machine.pixelPc.join(" ")} ${machine.meterPc} |${slots ? ` ${slots}` : ""}`);
    machine.persistDirty = false;
  }
  return out;
}

/**
 * A random script: frames, ticks and presses, some with tight fuel.
 * @param {() => number} random
 * @param {number} count
 */
function script(random, count) {
  const shapes = [[5, 7], [14, 14], [15, 15], [1, 8]];
  const [rows, cols] = shapes[Math.floor(random() * shapes.length)];
  /** @type {Run[]} */
  const runs = [];
  let now = 1000 + Math.floor(random() * 5e6);
  let seq = 1;
  let pressure = 0;
  for (let i = 0; i < count; i += 1) {
    now += 8 + Math.floor(random() * 300);
    const kind = random();
    if (random() < 0.1) pressure = random() < 0.5 ? 0 : random() * 3000;
    const frame = kind < 0.75 ? {
      rows, cols,
      values: Array.from({ length: rows * cols }, () => {
        const x = random();
        if (x < 0.3) return 0;
        if (x < 0.35) return -random() * 10;
        return Math.max(0, pressure * random() + (random() - 0.3) * 200);
      }),
    } : null;
    const other = random();
    runs.push({
      event: frame ? VM_EVENTS.frame : kind < 0.9 ? VM_EVENTS.idle_tick
        : other < 0.4 ? VM_EVENTS.tick : other < 0.7 ? VM_EVENTS.button : other < 0.85 ? VM_EVENTS.start : VM_EVENTS.stop,
      pressed: random() < 0.05,
      nowMs: now,
      frameSeq: frame ? seq++ : seq,
      battery: random() < 0.2 ? -1 : Math.round(random() * 100),
      linked: random() < 0.5,
      load: random() * 2,
      grace: Math.floor(random() * 6),
      fuel: random() < 0.15 ? 1 + Math.floor(random() * 40) : 1e6,
      imu: random() < 0.9 ? [random() - 0.5, random() - 0.5, 1, random() * 200 - 100, random(), random()] : null,
      mag: random() < 0.9 ? [random() * 80 - 40, random() * 80 - 40, random() * 60] : null,
      frame,
    });
  }
  return runs;
}

/**
 * Feeds every case to one harness process and compares case by case.
 * @param {{name: string, image: Uint8Array, caps: number, cells: number, runs: Run[]}[]} cases
 */
function check(cases) {
  const input = cases.map((c) => [`image ${hex(c.image)} ${c.caps} ${c.cells}`, ...c.runs.map(runLine)].join("\n")).join("\n");
  const actual = execFileSync(binary, { input: `${input}\n`, maxBuffer: 512 * 1024 * 1024 }).toString().trimEnd().split("\n");
  // Split the output at each verdict, one group per case.
  /** @type {string[][]} */
  const groups = [];
  for (const line of actual) {
    if (line.startsWith("verify ")) groups.push([]);
    groups[groups.length - 1].push(line);
  }
  assert.equal(groups.length, cases.length, "one verdict per case");
  cases.forEach((c, index) => {
    const want = expected(c.image, c.caps, c.cells, c.runs);
    const got = groups[index];
    for (let i = 0; i < Math.max(want.length, got.length); i += 1) {
      if (got[i] === want[i]) continue;
      const a = (got[i] ?? "").split(" ");
      const b = (want[i] ?? "").split(" ");
      const diff = a.map((t, k) => (t !== b[k] ? `#${k}: ${t} != ${b[k]}` : "")).filter(Boolean).slice(0, 6);
      assert.fail(`${c.name}, line ${i}: firmware ${a.slice(0, 3).join(" ")} / library ${b.slice(0, 3).join(" ")}\n  ${diff.join("\n  ")}`);
    }
  });
}

describe("firmware VM matches the library VM", { skip }, () => {
  test("every library app", () => {
    const cases = [];
    for (const id of appsWith("app.ts")) {
      const image = imageOf(readFileSync(join(APPS, id, "app.ts"), "utf8"));
      for (let seed = 1; seed <= 6; seed += 1) {
        const random = rng(seed * 104729 + id.length);
        cases.push({ name: `${id} seed ${seed}`, image, caps: ALL_CAPS, cells: 225, runs: script(random, 300) });
      }
    }
    check(cases);
  });

  test("300 random programs", () => {
    const random = rng(7);
    const cases = [];
    for (let g = 0; g < 300; g += 1) {
      const image = imageOf(randomProgram(random));
      const fuel = random() < 0.3;
      const runs = script(random, 150).map((r) => (fuel ? r : { ...r, fuel: 1e6 }));
      cases.push({ name: `program ${g}`, image, caps: ALL_CAPS, cells: 196, runs });
    }
    check(cases);
  });

  test("the v2.1.0 system calls and messages", () => {
    const image = imageOf(`${HEADER}const buf = new Float32Array(8);
let n = 0;
let denied = 0x14;
on("frame", () => {
  const t = matrix.total();
  store.set("total", t);
  n = store.get("total") + store.get("k");
  if (!store.append("log", t, n)) store.clear("log");
  store.append("all", t, n, t / 2, n * 3);
  app.publish("heel", t);
  if (device.configSet("scan.target_fps", t % 120)) n += device.configGet("filter.alpha");
  device.stream(t > 500);
  n += i2c.read8(0x48, 1) + i2c.read16(0x49, 2) + i2c.write8(0x4a, 3, t % 256);
  n += i2c.write8(denied, 0, 1) + i2c.read8(denied + 0x60, 0);
  n += i2c.read(0x50, 0, buf, 4) + i2c.read(0x51, 9, buf, 3);
  buf[0] = Math.floor(t % 256);
  buf[1] = 300;
  n += i2c.write(0x52, buf, 2);
  buf[1] = 7;
  n += i2c.write(0x52, buf, 2) + i2c.write(0x53, buf, 2);
});
on("tick", () => {
  if (uart.open(115200)) {
    uart.write(65);
    uart.writeBytes(buf, 3);
    n += uart.available() + uart.read();
  }
  if (uart.open(1000)) n += 1;
  if (uart.open(2400)) n += 2;
  uart.close();
});
on("message", "heel", (v) => {
  n += v;
  store.set("heel", v);
});
on("message", "toe", (v) => {
  n -= v;
});
`);
    const random = rng(21);
    const runs = script(random, 400).map((r, i) => (i % 5 === 4
      ? { ...r, event: VM_EVENTS.message, frame: null, message: { topic: ["heel", "toe", "ab"][i % 3], value: random() * 100 } }
      : r));
    check([{ name: "ext", image, caps: ALL_CAPS, cells: 196, runs }]);
  });

  test("corrupted images: both verifiers agree, and what passes runs in bounds", () => {
    const random = rng(99);
    const bases = appsWith("app.ts").map((id) => imageOf(readFileSync(join(APPS, id, "app.ts"), "utf8")));
    for (let g = 0; g < 40; g += 1) bases.push(imageOf(randomProgram(random)));
    const cases = [];
    for (let i = 0; i < 3000; i += 1) {
      const image = Uint8Array.from(bases[Math.floor(random() * bases.length)]);
      const flips = 1 + Math.floor(random() * 4);
      for (let k = 0; k < flips; k += 1) {
        const at = Math.floor(random() * image.length);
        image[at] = random() < 0.5 ? Math.floor(random() * 256) : image[at] ^ (1 << Math.floor(random() * 8));
      }
      const caps = random() < 0.8 ? ALL_CAPS : Math.floor(random() * (ALL_CAPS + 1)) & ALL_CAPS;
      cases.push({ name: `corrupt ${i}`, image, caps, cells: 64, runs: script(random, 8) });
    }
    check(cases);
  });

  test("an unbounded loop stops at its fuel and resumes where it stopped", () => {
    // Hand-built: loop { loadg 0; push1; add; storeg 0; jmp loop }
    const code = Uint8Array.from([7, 0, 0, 3, 13, 8, 0, 0, 40, 0xf5, 0xff, 0]);
    const parts = {
      code, consts: [], strings: [], functions: [{ pc: 0, base: 0, args: 0, locals: 0, rets: 0 }],
      entries: { frame: 0 }, init: [], nodes: [], arena: 1, stack: 2,
    };
    return import("../lib/vm.mjs").then(({ encodeImage }) => {
      const runs = script(rng(3), 20).map((r) => ({ ...r, event: VM_EVENTS.frame, fuel: 1 + (r.frameSeq % 97) }));
      check([{ name: "loop", image: encodeImage(parts), caps: ALL_CAPS, cells: 64, runs }]);
    });
  });
});
