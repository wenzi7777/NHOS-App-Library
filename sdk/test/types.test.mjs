// Every library app and example is valid TypeScript against nhos.d.ts (an
// .nhs file is TypeScript under its own extension), so the API NH IDE
// completes agrees with the compiler. Skipped without `tsc`, which only reads
// .ts: the sources are checked as .ts copies.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { APPS, ROOT, appsWith } from "./helpers.mjs";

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
  test("every app.nhs and example type-checks", () => {
    const dir = mkdtempSync(join(tmpdir(), "nhos-types-"));
    try {
      for (const id of appsWith("app.nhs")) copyFileSync(join(APPS, id, "app.nhs"), join(dir, `app_${id}.ts`));
      const examples = join(ROOT, "sdk", "examples");
      for (const name of readdirSync(examples).filter((f) => f.endsWith(".nhs"))) {
        copyFileSync(join(examples, name), join(dir, `example_${name.replace(/\.nhs$/, ".ts")}`));
      }
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
        extends: join(ROOT, "sdk", "types", "tsconfig.json"),
        files: [join(ROOT, "sdk", "types", "nhos.d.ts")],
        include: [join(dir, "*.ts")],
      }));
      execFileSync(tsc, ["-p", join(dir, "tsconfig.json")], { stdio: "pipe" });
    } catch (error) {
      assert.fail(/** @type {any} */ (error).stdout?.toString() || String(error));
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
