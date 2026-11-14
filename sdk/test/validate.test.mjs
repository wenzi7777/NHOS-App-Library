// Negative cases for the package validator.
//
// A validator that never rejects is worse than none: it teaches authors to
// trust it and then hands them an opaque device error instead.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  MAX_PACKAGE_BYTES,
  PackageError,
  canonicalBytes,
  compileSource,
  validatePackage,
} from "../lib/index.mjs";
import { encodeImage, fromBase64, toBase64 } from "../lib/vm.mjs";
import { VM_OPS } from "../lib/vmset.mjs";
import { APPS, appsWith, build, clone, onFrame } from "./helpers.mjs";

/** @param {string} id */
const compiled = (id) => compileSource(readFileSync(join(APPS, id, "app.ts"), "utf8")).package;
const GOOD = compiled("heel_strike");

/** @param {Record<string, unknown>} changes */
function mutate(changes) {
  const doc = clone(GOOD);
  Object.assign(doc.manifest, changes);
  return doc;
}

/**
 * @param {unknown} doc
 * @param {string} prefix
 * @param {object} [options]
 */
function assertRejects(doc, prefix, options) {
  assert.throws(() => validatePackage(doc, null, options), (error) => {
    assert.ok(error instanceof PackageError, `expected a PackageError, got ${error}`);
    assert.ok(error.code.startsWith(prefix), `expected ${prefix}, got ${error.code}`);
    return true;
  });
}

describe("valid packages", () => {
  test("every library app validates", () => {
    for (const id of appsWith("app.ts")) assert.equal(validatePackage(compiled(id)).id, id);
  });
});

describe("manifest rejection", () => {
  test("id must match the device path rules", () => {
    assertRejects(mutate({ id: "Heel-Strike" }), "invalid_id");
    assertRejects(mutate({ id: "9lives" }), "invalid_id");
  });

  test("id is capped at fifteen characters", () => {
    // "/files/apps/" + id + ".nha" must fit SPIFFS' 31-char path limit.
    assertRejects(mutate({ id: "a".repeat(16) }), "invalid_id");
    validatePackage(mutate({ id: "a".repeat(15) }));
  });

  test("reserved ids are refused", () => assertRejects(mutate({ id: "index" }), "reserved_id"));
  test("version must be semver", () => assertRejects(mutate({ version: "1.0" }), "invalid_version"));

  test("required fields are required", () => {
    const doc = clone(GOOD);
    delete doc.manifest.author;
    assertRejects(doc, "missing_manifest_field:author");
  });

  test("unknown capabilities are refused", () => {
    assertRejects(mutate({ capabilities: ["read_matrix", "launch_missiles"] }), "unknown_capability");
  });

  test("a manifest key may not shadow a package key", () => {
    // The firmware reads "nodes" with a flat key scan, so a manifest field of
    // the same name could be found first.
    assertRejects(mutate({ nodes: 3 }), "manifest_key_shadows_package_key");
    assertRejects(mutate({ vm: "x" }), "manifest_key_shadows_package_key:vm");
  });

  test("min_os is compared as a version, not as a string", () => {
    // As strings "2.10.0" < "2.9.0", which would refuse a v2.10 package.
    assert.equal(validatePackage(mutate({ min_os: "v2.10.0" })).id, "heel_strike");
  });
});

describe("image rejection", () => {
  test("a 2.0.0 package with a graph is refused with a hint", () => {
    const doc = clone(GOOD);
    doc.nodes = [{ op: "total" }];
    assertRejects(doc, "nodes_not_supported:rebuild_with_sdk_3");
  });

  test("a package without an image is refused", () => {
    const doc = clone(GOOD);
    delete doc.vm;
    assertRejects(doc, "missing_vm");
    doc.vm = "!!!";
    assertRejects(doc, "invalid_vm");
  });

  test("a corrupted image is refused through the verifier", () => {
    const doc = clone(GOOD);
    const bytes = fromBase64(doc.vm);
    bytes[0] ^= 0xff;
    doc.vm = toBase64(bytes);
    assertRejects(doc, "invalid_vm:image_bad_magic");
  });

  test("symbols must fit the image's node table", () => {
    const doc = clone(GOOD);
    doc.symbols = [...doc.symbols, ...Array(40).fill({ name: "x", kind: "let", type: "number" })];
    assertRejects(doc, "invalid_symbols");
  });

  test("a dangerous capability needs the firmware that has it", () => {
    const doc = build(onFrame(`store.append("log", matrix.total());`)).package;
    validatePackage(doc);
    doc.manifest.min_os = "v2.0.0";
    assertRejects(doc, "min_os_too_low");
  });
});

describe("budget", () => {
  /** Straight-line code with `n` matrix sweeps of different levels. @param {number} n */
  const sweeps = (n) => build(onFrame(Array.from({ length: n }, (_, i) => `emit("e${i}", matrix.activeCells(${i}));`).join("\n"))).package;

  test("straight-line code over the device's budget is refused", () => {
    const doc = sweeps(8);
    const estimate = validatePackage(doc, null, { cellCount: 225 }).estimatedUs;
    assert.ok(estimate > 0);
    const tight = clone(doc);
    tight.manifest.budget_us = estimate - 1;
    assertRejects(tight, `over_budget:${estimate}us>${estimate - 1}us`);
  });

  test("a bigger matrix costs more", () => {
    const doc = sweeps(4);
    assert.ok(validatePackage(doc, null, { cellCount: 256 }).estimatedUs > validatePackage(doc, null, { cellCount: 16 }).estimatedUs);
  });

  test("code with a loop is not estimated; the device's fuel bounds it instead", () => {
    const doc = build(onFrame(`for (let i = 0; i < 100; i++) emit("x", matrix.activeCells(5));`)).package;
    const report = validatePackage(doc, null, { cellCount: 225 });
    assert.equal(report.loopFree, false);
    assert.equal(report.estimatedUs, 0);
  });

  test("a hand-built image that never ends verifies, and is not estimated", () => {
    const doc = clone(GOOD);
    doc.vm = toBase64(encodeImage({
      code: Uint8Array.from([VM_OPS.jmp.code, 0xfd, 0xff, VM_OPS.end.code]),
      consts: [], strings: [], functions: [{ pc: 0, base: 0, args: 0, locals: 0, rets: 0 }],
      entries: { frame: 0 }, init: [], nodes: [], arena: 0, stack: 1,
    }));
    delete doc.symbols;
    assert.equal(validatePackage(doc).loopFree, false);
  });
});

describe("size", () => {
  test("oversized packages are refused", () => {
    const doc = clone(GOOD);
    doc.manifest.summary = "x".repeat(MAX_PACKAGE_BYTES + 1);
    assert.throws(() => validatePackage(doc, canonicalBytes(doc)), (error) => error instanceof PackageError && error.code.startsWith("package_too_large"));
  });
});
