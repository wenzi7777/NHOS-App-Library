// Every library app and example is valid TypeScript against nhos.d.ts, so an
// editor's type checking agrees with the compiler. Skipped without `tsc`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, test } from "node:test";

import { ROOT } from "./helpers.mjs";

const tsc = process.env.TSC ?? "tsc";
const available = (() => {
  try {
    execFileSync(tsc, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("nhos.d.ts", { skip: available ? false : "no tsc on the path (set TSC)" }, () => {
  test("every app.ts and example type-checks", () => {
    try {
      execFileSync(tsc, ["-p", join(ROOT, "sdk", "types", "tsconfig.json")], { stdio: "pipe" });
    } catch (error) {
      assert.fail(/** @type {any} */ (error).stdout?.toString() || String(error));
    }
  });

  test("the SDK's own declarations compile", () => {
    try {
      execFileSync(tsc, ["--noEmit", "--strict", "--lib", "es2022", join(ROOT, "sdk", "index.d.ts")], { stdio: "pipe" });
    } catch (error) {
      assert.fail(/** @type {any} */ (error).stdout?.toString() || String(error));
    }
  });
});
