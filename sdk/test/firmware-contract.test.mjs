// The constants and rules this library shares with the firmware.
//
// If these drift, an app passes here and is refused by the device -- the most
// confusing failure this system can produce, because the author has no way to
// see the other side. The test reads the firmware's own sources rather than a
// copy, so it fails the moment either side moves.
//
// Skipped when the firmware is not checked out beside this repository.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  CAPABILITIES,
  CELL_OP_NS_PER_CELL,
  DEFAULT_BUDGET_US,
  FEATURES_NS_PER_CELL,
  FEATURE_FIELDS,
  GOVERNOR_CEILING_PERMILLE,
  LED_COLOURS,
  MAX_APP_ID,
  MAX_EXT_LEDS,
  MAX_NODES,
  MAX_OLED_DIGITS,
  MAX_OLED_LABEL,
  MAX_PACKAGE_BYTES,
  MAX_PENDING_PRESSES,
  POOL_BYTES,
  MAX_WINDOW,
  OLED_COLS,
  OLED_ROWS,
  OLED_ROW_PX,
  OLED_WIDTH_PX,
  OPS,
  PRESSURE_ACTIVE_THRESHOLD,
  PRESSURE_FULL_SCALE,
  SCALAR_OP_NS,
  WINDOW_POOL,
  extMeterColour,
  extMeterLit,
  formatOledTextLine,
  formatOledValue,
  oledBarGeometry,
} from "../lib/index.mjs";
import {
  CAPABILITY_SINCE,
  IMU_FIELDS,
  MAG_FIELDS,
  MAX_REL_PERCENT,
  PERSIST_INTERVAL_MS,
  REL_COLS,
  REL_ROWS,
  TICK_FALLBACK_MS,
  panelset,
  readoutset,
} from "../lib/index.mjs";
import { VM_MAX_ARENA, VM_MAX_NODES } from "../lib/vmset.mjs";
import { imuField, magField, resolveSpan } from "../lib/flowmath.mjs";
import { CONTRACT_FILES, capabilityConstant, firmwareHeader } from "../lib/contract.mjs";
import { APPS, FIRMWARE, appsWith } from "./helpers.mjs";

const present = existsSync(FIRMWARE);
const skip = present ? false : "NewHorizonsOS-OTA is not checked out beside this repo";

/** @param {string} name */
const source = (name) => readFileSync(join(FIRMWARE, name), "utf8");

/**
 * @param {string} text
 * @param {string} name
 */
function constant(text, name) {
  const match = new RegExp(`${name}\\s*=\\s*([0-9.]+)`).exec(text);
  assert.ok(match, `${name} not found in the firmware`);
  return Number(match[1]);
}

/**
 * The body of a C++ function, from its signature to the first closing brace
 * at column 0.
 * @param {string} text
 * @param {string} signature
 */
function body(text, signature) {
  const start = text.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  const rest = text.slice(start);
  return rest.slice(0, rest.indexOf("\n}"));
}

// A C++ toolchain that can link a program, for the tests that run the
// firmware's own code. CXXFLAGS is passed through, e.g. an -isysroot for a
// working SDK.
const cxxflags = (process.env.CXXFLAGS ?? "").split(/\s+/).filter(Boolean);
const compiler = present ? ["c++", "clang++", "g++"].find((name) => {
  const dir = mkdtempSync(join(tmpdir(), "nhos-cxx-"));
  try {
    writeFileSync(join(dir, "probe.cpp"), "int main() { return 0; }\n");
    execFileSync(name, [...cxxflags, join(dir, "probe.cpp"), "-o", join(dir, "probe")], { stdio: "ignore" });
    execFileSync(join(dir, "probe"), { stdio: "ignore" });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}) : undefined;

describe("cost model contract", { skip }, () => {
  const vmH = present ? source("AppVm.h") : "";
  const coreCpp = present ? source("VmCore.cpp") : "";

  test("the firmware's AppContract.h is generated from this opset", () => {
    // Op names, input counts, costs, kinds, capability bits, field names and
    // the palette all live there; this one comparison replaces a test per table.
    assert.equal(source(CONTRACT_FILES.firmware.replace("firmware/newhorizons_os/", "")), firmwareHeader(),
      "run `node sdk/bin/nhos.mjs gen-contract`");
  });
  test("the hard limits match", () => {
    // The image limits (code, arena, stack, nodes, ...) are AppContract.h's,
    // compared above; these are the host's.
    assert.equal(constant(vmH, "kMaxPackageBytes"), MAX_PACKAGE_BYTES);
    // The registry reads the whole file before it knows the kind, so its
    // limit is the one a readout or panel meets first.
    assert.equal(constant(source("AppRegistry.h"), "kMaxPackageBytes"), MAX_PACKAGE_BYTES);
    assert.equal(constant(vmH, "kDefaultBudgetUs"), DEFAULT_BUDGET_US);
    // Every graph the compiler accepts has a node table the device can hold.
    assert.ok(MAX_NODES <= VM_MAX_NODES);
    // A window the library accepts fits the device's arena.
    assert.ok(MAX_WINDOW + 3 <= VM_MAX_ARENA);
    assert.ok(WINDOW_POOL <= VM_MAX_ARENA);
  });

  test("the governor's share matches", () => {
    assert.equal(constant(source("AppGovernor.h"), "kDefaultCeilingPermille"), GOVERNOR_CEILING_PERMILLE);
    assert.equal(constant(source("AppVm.h"), "kPoolBytes"), POOL_BYTES);
    // v2.1.0: no slots to count.
    assert.doesNotMatch(source("AppRegistry.h"), /kMaxSlots/);
  });

  test("the pressure constants the features sweep uses match", () => {
    const scanner = source("MatrixScanner.h");
    assert.equal(constant(scanner, "kPressureActiveThreshold"), PRESSURE_ACTIVE_THRESHOLD);
    assert.equal(constant(scanner, "kPressureFullScale"), PRESSURE_FULL_SCALE);
  });

  test("the app id cap matches", () => {
    // kIdLen counts the NUL, so the usable length is one less.
    assert.equal(constant(source("AppPackage.h"), "kIdLen") - 1, MAX_APP_ID);
  });

  test("the firmware decodes and checks through the generated tables", () => {
    // Generating the tables is only half of it: a verifier that kept its own
    // switch of operand sizes or capabilities would still drift.
    assert.match(coreCpp, /const VmOpInfo& info = kVmOps\[out\.opcode\];/);
    assert.match(coreCpp, /kVmNatives\[op\]\.params/);
    assert.match(coreCpp, /const uint16_t cap = kFlowOps\[op\]\.capability;/);
    assert.match(coreCpp, /const uint32_t cap = kVmSyscalls\[insn\.a\]\.capability;/);
    assert.match(coreCpp, /pops = kFlowOps\[insn\.a\]\.inputs;/);
    assert.match(body(source("AppPackage.cpp"), "uint32_t AppPackage::capabilityFromName"), /kAppCapabilityNames/);
  });

  test("the cost estimate uses each op's own cost", () => {
    // The C/JS conformance test (vm-native) compares the two estimates on
    // every library app; this pins where the device's comes from.
    assert.match(body(coreCpp, "bool vmVerify("), /info\.sweep \? static_cast<uint64_t>\(cellCount\) \* info\.nsPerCell : info\.nsFlat/);
  });
});

describe("per-op contract", () => {
  // The device persists op numbers beside counter values, so FlowOp -- which
  // is generated in OPS order -- may only ever grow at the end.
  const SHIPPED = [
    "total", "peak", "region_sum", "active_cells", "threshold", "debounce", "emit",
    "const", "add", "sub", "mul", "div", "min", "max", "abs", "clamp",
    "mean", "max_hold", "delta", "integrate", "counter",
    "features", "feature_get", "arg_max", "row_centroid", "col_centroid",
    "led", "emit_value", "select", "gate", "budget_load", "grace_left",
    "mod", "button", "oled_text", "oled_bar", "ext_pixel", "ext_meter",
    "not", "duration", "interval", "peak_since", "counter_reset", "sqrt", "atan2",
    "region_peak", "region_active", "region_row_centroid", "region_col_centroid",
    "imu", "mag", "battery", "linked", "uptime",
  ];

  test("ops are only ever appended", () => {
    assert.deepEqual(Object.keys(OPS).slice(0, SHIPPED.length), SHIPPED);
  });

  test("every capability an op needs is one a package may declare", () => {
    for (const spec of Object.values(OPS)) {
      if (spec.capability) assert.ok(Object.hasOwn(CAPABILITIES, spec.capability), `${spec.name}: ${spec.capability}`);
      if (spec.sweep) assert.equal(spec.capability, "read_matrix", spec.name);
    }
  });
});

describe("OLED contract", { skip }, () => {
  test("the panel's shape and limits match", () => {
    const display = source("AppDisplay.h");
    assert.equal(constant(display, "kOledRows"), OLED_ROWS);
    assert.equal(constant(display, "kOledCols"), OLED_COLS);
    assert.equal(constant(display, "kOledRowPx"), OLED_ROW_PX);
    assert.equal(constant(display, "kOledWidthPx"), OLED_WIDTH_PX);
    assert.equal(constant(display, "kMaxOledLabel"), MAX_OLED_LABEL);
    assert.equal(constant(display, "kMaxOledDigits"), MAX_OLED_DIGITS);
    assert.equal(constant(source("AppVm.h"), "kMaxPendingPresses"), MAX_PENDING_PRESSES);
  });

  // The strongest form of the contract: the firmware's own formatting code,
  // compiled for this machine, against oled.mjs, value for value. Skipped
  // without a C++ toolchain that can link a program; everything above still
  // runs.
  test("the firmware draws every row the way oled.mjs says", { skip: compiler ? false : "no C++ toolchain that links" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nhos-oled-"));
    try {
      writeFileSync(join(dir, "harness.cpp"), `
#include <cstdio>
#include <cstring>
#include "AppDisplay.h"
using namespace nhos;
static float fromBits(unsigned bits) { float f; std::memcpy(&f, &bits, 4); return f; }
int main() {
  char kind;
  while (std::scanf(" %c", &kind) == 1) {
    unsigned bits, a, b, c;
    if (kind == 'v') {
      std::scanf("%x %u", &bits, &a);
      char out[16];
      formatOledValue(fromBits(bits), static_cast<uint8_t>(a), out, sizeof(out));
      std::printf("%s\\n", out);
    } else if (kind == 't') {
      char label[16];
      std::scanf("%15s %x %u", label, &bits, &a);
      char out[kOledCols + 1];
      formatOledTextLine(std::strcmp(label, "-") == 0 ? "" : label, fromBits(bits), static_cast<uint8_t>(a), out);
      std::printf("[%s]\\n", out);
    } else if (kind == 'b') {
      std::scanf("%u %x %x %x", &a, &bits, &b, &c);
      const OledBarGeometry g = oledBarGeometry(static_cast<uint8_t>(a), fromBits(bits), fromBits(b), fromBits(c));
      std::printf("%d %d %d\\n", g.x0, g.width, g.fillPx);
    }
  }
}
`);
      const binary = join(dir, "harness");
      execFileSync(/** @type {string} */ (compiler), [...cxxflags, "-std=c++17", "-O2", "-I", FIRMWARE, join(dir, "harness.cpp"), join(FIRMWARE, "AppDisplay.cpp"), "-o", binary]);

      const bits = (/** @type {number} */ value) => new Uint32Array(new Float32Array([value]).buffer)[0].toString(16);
      const f32 = Math.fround;
      // Ties, near-ties, signs, the overflow edge, and a spread of magnitudes.
      /** @type {number[]} */
      const values = [0, -0, 0.5, -0.5, 1.5, 2.5, 0.125, 0.0625, 1.05, 12.345, 999.9995, 99999.99,
        999999.9, 1e6, 1e9, 4e9, -1234.5678, 1e-7, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
      let seed = 7;
      for (let i = 0; i < 400; i += 1) {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        const magnitude = 10 ** ((seed % 1000) / 100 - 3);
        values.push(f32((seed % 2 ? -1 : 1) * magnitude * ((seed % 997) / 997)));
      }
      const lines = [];
      const expected = [];
      for (const value of values) {
        for (let digits = 0; digits <= MAX_OLED_DIGITS; digits += 1) {
          lines.push(`v ${bits(value)} ${digits}`);
          expected.push(formatOledValue(value, digits));
        }
        lines.push(`t Load ${bits(value)} 1`);
        expected.push(`[${formatOledTextLine("Load", value, 1)}]`);
        lines.push(`t abcdefghij ${bits(value)} 3`);
        expected.push(`[${formatOledTextLine("abcdefghij", value, 3)}]`);
        lines.push(`t - ${bits(value)} 0`);
        expected.push(`[${formatOledTextLine("", value, 0)}]`);
        for (const [len, lo, hi] of [[0, 0, 100], [4, -50, 50], [10, 0.1, 0.7]]) {
          lines.push(`b ${len} ${bits(value)} ${bits(lo)} ${bits(hi)}`);
          const g = oledBarGeometry(len, value, lo, hi);
          expected.push(`${g.x0} ${g.width} ${g.fillPx}`);
        }
      }
      const actual = execFileSync(binary, { input: `${lines.join("\n")}\n` }).toString().trimEnd().split("\n");
      assert.equal(actual.length, expected.length);
      const mismatches = actual
        .map((line, i) => (line === expected[i] ? null : `${lines[i]}: firmware ${line}, library ${expected[i]}`))
        .filter(Boolean);
      assert.deepEqual(mismatches, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("external LED contract", { skip }, () => {
  test("the strip's pixel limit matches", () => {
    assert.equal(constant(source("AppExtLed.h"), "kMaxAppExtLeds"), MAX_EXT_LEDS);
  });

  test("the firmware lights the strip the way extled.mjs says", { skip: compiler ? false : "no C++ toolchain that links" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nhos-extled-"));
    try {
      writeFileSync(join(dir, "harness.cpp"), `
#include <cstdio>
#include <cstring>
#include "AppExtLed.h"
using namespace nhos;
static float fromBits(unsigned bits) { float f; std::memcpy(&f, &bits, 4); return f; }
int main() {
  char kind;
  while (std::scanf(" %c", &kind) == 1) {
    unsigned a, b, c, d;
    if (kind == 'm') {
      std::scanf("%x %x %x %u", &a, &b, &c, &d);
      std::printf("%u\\n", appExtMeterLit(fromBits(a), fromBits(b), fromBits(c), static_cast<uint8_t>(d)));
    } else if (kind == 'c') {
      std::scanf("%u %u", &a, &b);
      uint8_t rgb[3];
      appExtMeterColour(static_cast<uint8_t>(a), static_cast<uint8_t>(b), rgb);
      std::printf("%u %u %u\\n", rgb[0], rgb[1], rgb[2]);
    }
  }
}
`);
      const binary = join(dir, "harness");
      execFileSync(/** @type {string} */ (compiler), [...cxxflags, "-std=c++17", "-O2", "-I", FIRMWARE, join(dir, "harness.cpp"), join(FIRMWARE, "AppExtLed.cpp"), "-o", binary]);

      const bits = (/** @type {number} */ value) => new Uint32Array(new Float32Array([value]).buffer)[0].toString(16);
      const f32 = Math.fround;
      /** @type {number[]} */
      const values = [0, -0, 1, -1, 0.001, 49.999, 50, 50.001, 99.99, 100, 100.01, 1e9, -1e9, 1 / 3, 2 / 3,
        Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
      let seed = 11;
      for (let i = 0; i < 300; i += 1) {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        values.push(f32(((seed % 20001) - 5000) / 100));
      }
      const lines = [];
      const expected = [];
      for (const value of values) {
        for (const [lo, hi] of [[0, 100], [-50, 50], [0.1, 0.7], [10, 10], [5, 1]]) {
          for (const count of [1, 3, 9]) {
            lines.push(`m ${bits(value)} ${bits(lo)} ${bits(hi)} ${count}`);
            expected.push(String(extMeterLit(value, lo, hi, count)));
          }
        }
      }
      for (const count of [1, 2, 3, 9]) {
        for (let index = 0; index < count; index += 1) {
          lines.push(`c ${index} ${count}`);
          expected.push(extMeterColour(index, count).join(" "));
        }
      }
      const actual = execFileSync(binary, { input: `${lines.join("\n")}\n` }).toString().trimEnd().split("\n");
      assert.equal(actual.length, expected.length);
      const mismatches = actual
        .map((line, i) => (line === expected[i] ? null : `${lines[i]}: firmware ${line}, library ${expected[i]}`))
        .filter(Boolean);
      assert.deepEqual(mismatches, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("package contract", { skip }, () => {
  test("the firmware accepts every kind this library emits", () => {
    const packageCpp = source("AppPackage.cpp") + source("AppPackage.h");
    for (const id of appsWith("app.nha")) {
      const { kind } = JSON.parse(readFileSync(join(APPS, id, "app.nha"), "utf8"));
      assert.ok(["flow", "readout", "panel"].includes(kind), id);
      // A kind the device does not know is refused as unsupported_kind AFTER
      // upload, which is a confusing place to find out.
      assert.ok(packageCpp.includes(`"${kind}"`), kind);
    }
  });

  test("the firmware never dispatches a readout or a panel", () => {
    // Both hold a registry entry so that what a device has travels with the
    // device -- but neither has anything to run.
    const header = source("AppPackage.h");
    const isView = body(header, "inline bool appPackageIsView");
    assert.ok(isView.includes("kAppPackageReadout") && isView.includes("kAppPackagePanel"));
    const registry = source("AppRegistry.cpp");
    assert.match(registry, /if \(appPackageIsView\(entry\.manifest\.kind\)\) \{[\s\S]*?"not_activatable:"/);
  });

  test("the install-time dry run uses the declared budget or the default", () => {
    // validate.mjs refuses over_budget on the same terms; if the device ever
    // checks against something else, that rule has to move with it.
    const registry = source("AppRegistry.cpp");
    assert.match(registry, /manifest\.declaredBudgetUs != 0 \? manifest\.declaredBudgetUs\s*:\s*AppVm::kDefaultBudgetUs/);
    assert.match(source("AppPackage.cpp"), /jsonExtractInt\(manifest, "budget_us"/);
  });
});

describe("v1.6.0 contract", { skip }, () => {
  const flowH = present ? source("AppVm.h") : "";
  const flowCpp = present ? source("AppVm.cpp") : "";
  const mathH = present ? source("FlowMath.h") : "";

  test("the region, tick and persist constants match", () => {
    assert.equal(constant(mathH, "kRegionRelRows"), REL_ROWS);
    assert.equal(constant(mathH, "kRegionRelCols"), REL_COLS);
    assert.equal(constant(mathH, "kMaxRegionPercent"), MAX_REL_PERCENT);
    assert.equal(constant(flowH, "kTickFallbackMs"), TICK_FALLBACK_MS);
    assert.equal(constant(flowH, "kPersistIntervalMs"), PERSIST_INTERVAL_MS);
  });

  test("a flow slot may hold every capability a package declares", () => {
    // A capability the slot's mask drops is granted by the library and
    // silently withheld by the device.
    const start = flowCpp.indexOf("constexpr uint32_t kSlotAllowedCaps");
    assert.ok(start >= 0, "kSlotAllowedCaps not found");
    const allowed = flowCpp.slice(start, flowCpp.indexOf(";", start));
    for (const name of Object.keys(CAPABILITIES)) {
      if (name !== "write_file") assert.ok(allowed.includes(capabilityConstant(name)), `${name} is masked off in a flow slot`);
    }
    for (const name of Object.keys(CAPABILITY_SINCE)) assert.ok(Object.hasOwn(CAPABILITIES, name), name);
  });
  test("the device strips every sample an app did not declare", () => {
    const dispatch = body(source("AppManager.cpp"), "void AppManager::dispatch");
    for (const [cap, field] of [["kAppCapReadImu", "imuSample"], ["kAppCapReadMag", "magSample"],
      ["kAppCapPower", "batteryPercent"], ["kAppCapLink", "linked"]]) {
      assert.match(dispatch, new RegExp(`${cap}\\) == 0\\) \\{\\s*delivered\\.${field} =`), field);
    }
  });

  test("every command a readout may poll exists on the device", () => {
    // Firmware v1.15.0+: one row per command in ControlCommandTable.cpp.
    const table = source("ControlCommandTable.cpp");
    for (const command of readoutset.ALLOWED_SOURCES) {
      assert.ok(table.includes(`{"${command}", &ControlServer::`), command);
    }
  });

  test("every command a panel permission unlocks exists on the device", () => {
    const table = source("ControlCommandTable.cpp");
    for (const command of panelset.ACTION_COMMANDS) {
      assert.ok(table.includes(`{"${command}", &ControlServer::`), command);
    }
  });

  test("the firmware resolves regions and derives angles the way flowmath.mjs says", { skip: compiler ? false : "no C++ toolchain that links" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nhos-flowmath-"));
    try {
      writeFileSync(join(dir, "harness.cpp"), `
#include <cstdio>
#include <cstring>
#include "FlowMath.h"
using namespace nhos;
static float fromBits(unsigned bits) { float f; std::memcpy(&f, &bits, 4); return f; }
int main() {
  char kind;
  while (std::scanf(" %c", &kind) == 1) {
    if (kind == 's') {
      unsigned a, b, rel, count;
      std::scanf("%u %u %u %u", &a, &b, &rel, &count);
      const FlowSpan span = flowResolveSpan(a, b, rel != 0, count);
      std::printf("%u %u\\n", span.lo, span.hi);
    } else {
      unsigned field, bits[6];
      std::scanf("%u %x %x %x %x %x %x", &field, &bits[0], &bits[1], &bits[2], &bits[3], &bits[4], &bits[5]);
      float sample[6];
      for (int i = 0; i < 6; ++i) sample[i] = fromBits(bits[i]);
      std::printf("%.9g\\n", kind == 'i' ? flowImuField(sample, field) : flowMagField(sample, field));
    }
  }
}
`);
      const binary = join(dir, "harness");
      execFileSync(/** @type {string} */ (compiler), [...cxxflags, "-std=c++17", "-O2", "-I", FIRMWARE, join(dir, "harness.cpp"), join(FIRMWARE, "FlowMath.cpp"), "-o", binary]);

      const bits = (/** @type {number} */ value) => new Uint32Array(new Float32Array([value]).buffer)[0].toString(16);
      const lines = [];
      /** @type {({kind: "span", lo: number, hi: number} | {kind: "angle", value: number})[]} */
      const expected = [];
      // Every percentage pair on every matrix size a board has, and then some.
      for (const count of [0, 1, 2, 3, 4, 5, 7, 14, 15, 16, 31]) {
        for (let a = 0; a <= 100; a += 1) {
          for (let b = a; b <= 100; b += 7) {
            lines.push(`s ${a} ${b} 1 ${count}`);
            expected.push({ kind: "span", ...resolveSpan(a, b, true, count) });
          }
        }
      }
      lines.push("s 3 250 0 5");
      expected.push({ kind: "span", ...resolveSpan(3, 250, false, 5) });

      let seed = 11;
      const next = () => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return Math.fround(((seed % 20001) - 10000) / 2500);
      };
      const samples = [[0, 0, 1, 0, 0, 0], [0, 0, 0, 0, 0, 0], [-1, 0, 0, 0, 0, 0], [0, -1, 0, 0, 0, 0], [0, 0, -1, 0, 0, 0]];
      for (let i = 0; i < 300; i += 1) samples.push(Array.from({ length: 6 }, next));
      for (const sample of samples) {
        for (let field = 0; field < IMU_FIELDS.length; field += 1) {
          lines.push(`i ${field} ${sample.map(bits).join(" ")}`);
          expected.push({ kind: "angle", value: imuField(sample, field) });
        }
        for (let field = 0; field < MAG_FIELDS.length; field += 1) {
          lines.push(`m ${field} ${sample.map(bits).join(" ")}`);
          expected.push({ kind: "angle", value: magField(sample, field) });
        }
      }

      const output = execFileSync(binary, { input: `${lines.join("\n")}\n`, maxBuffer: 64 * 1024 * 1024 }).toString().trim().split("\n");
      assert.equal(output.length, expected.length);
      output.forEach((line, index) => {
        const want = expected[index];
        if (want.kind === "span") {
          // Integer arithmetic: exactly.
          assert.equal(line, `${want.lo} ${want.hi}`, lines[index]);
        } else {
          // float32 trigonometry and possibly fused multiply-adds on the
          // device, double-then-fround here: agree to a few ulps.
          const got = Number(line);
          const tolerance = Math.max(1e-5, Math.abs(want.value) * 1e-5);
          assert.ok(Math.abs(got - want.value) <= tolerance, `${lines[index]}: firmware ${got}, library ${want.value}`);
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
