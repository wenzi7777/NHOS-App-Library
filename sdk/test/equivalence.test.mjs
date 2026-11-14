// The 3.0.0 apps (app.ts) against the 2.0.0 packages they replace.
//
// Every library app was rewritten from the declarative .nhs language into the
// TypeScript subset. The 2.0.0 packages are kept as fixtures; both images run
// in VmSimulator through identical random traces -- frames, ticks, presses,
// budget, sensors -- and everything a user can observe must match after every
// step: logged events, the status LED, the OLED rows, the LED strip and the
// persisted counters.
//
// Not compared: `degraded` events. The 2.0.0 compiler lowered `gate` blocks
// to a jump that marked the run degraded; an `if` is ordinary control flow.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { compileSource } from "../lib/index.mjs";
import { VmSimulator } from "../lib/vmsim.mjs";
import { APPS, ROOT, appsWith, rng } from "./helpers.mjs";

const FIXTURES = join(ROOT, "sdk", "test", "fixtures", "apps-2.0.0");

/** @param {{node?: number}[]} items */
const withoutNode = (items) => items.map((item) => {
  if (item === null) return null;
  const { node, ...rest } = item;
  return rest;
});

/** @param {Record<string, any>[]} events */
const observable = (events) => events.filter((e) => e.event !== "degraded").map(({ seq, ...rest }) => rest);

/**
 * @param {Record<string, any>} before the 2.0.0 package
 * @param {Record<string, any>} after the 3.0.0 package
 * @param {number} seed
 * @param {{steps?: number, slow?: boolean}} [options] slow: seconds between frames, steady loads
 */
function compare(before, after, seed, { steps = 500, slow = false } = {}) {
  const random = rng(seed);
  const shapes = [[5, 7], [14, 14], [15, 15], [1, 8]];
  const [rows, cols] = shapes[Math.floor(random() * shapes.length)];
  const old = new VmSimulator(before, { appName: "app" });
  const vm = new VmSimulator(after, { appName: "app" });
  let now = 1000;
  let seq = 1;
  let pressure = 0;
  let hot = 0;
  for (let step = 0; step < steps; step += 1) {
    const what = random();
    const at = `seed ${seed} step ${step}`;
    if (what < 0.05) {
      old.pressButton();
      vm.pressButton();
    } else if (what < 0.08) {
      const load = random() * 2;
      const grace = Math.floor(random() * 6);
      old.setBudget(load, grace);
      vm.setBudget(load, grace);
    } else if (what < 0.1) {
      const battery = random() < 0.2 ? -1 : Math.round(random() * 100) / (random() < 0.5 ? 1 : 7);
      old.setBattery(battery);
      vm.setBattery(battery);
      const linked = random() < 0.5;
      old.setLinked(linked);
      vm.setLinked(linked);
    } else if (what < 0.16) {
      // A stall: ticks while no frames arrive.
      for (let t = 0; t < 1 + Math.floor(random() * 6); t += 1) {
        now += 100;
        const sensors = { imu: [random() * 6 - 3, random() - 0.5, 1, random() * 50, 0, -3], mag: [random() * 400 - 200, random() * 40 - 20, 30] };
        assert.deepEqual(observable(vm.tick(now, sensors)), observable(old.tick(now, sensors)), `tick at ${at}`);
      }
    } else {
      now += slow ? 500 + Math.floor(random() * 2000) : 8 + Math.floor(random() * 30);
      if (random() < (slow ? 0.02 : 0.1)) pressure = random() < 0.4 ? 0 : random() * 3000;
      if (random() < 0.08) hot = Math.floor(random() * rows * cols);
      const values = Array.from({ length: rows * cols }, (_, i) => {
        const r = random();
        if (i === hot && pressure > 1500) return 1050 + random() * 100;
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
        imu: random() < 0.9 ? [random() * 6 - 3, random() - 0.5, 1, random() * 200 - 100, random() * 40, random()] : undefined,
        mag: random() < 0.9 ? [random() * 400 - 200, random() * 80 - 40, random() * 60] : undefined,
      };
      assert.deepEqual(observable(vm.step(frame)), observable(old.step(frame)), `frame at ${at}`);
    }
    assert.deepEqual(withoutNode(vm.ledChanges), withoutNode(old.ledChanges), `led at ${at}`);
    assert.deepEqual(withoutNode(vm.oledRows()), withoutNode(old.oledRows()), `oled at ${at}`);
    assert.deepEqual(vm.extLedFrame(), old.extLedFrame(), `ext led at ${at}`);
    assert.deepEqual(Object.values(vm.persisted()), Object.values(old.persisted()), `persisted at ${at}`);
  }
  assert.deepEqual(observable(vm.events), observable(old.events));
  return old.events.length;
}

describe("3.0.0 apps match 2.0.0", () => {
  for (const id of appsWith("app.ts")) {
    test(`${id}`, () => {
      const after = compileSource(readFileSync(join(APPS, id, "app.ts"), "utf8")).package;
      const before = JSON.parse(readFileSync(join(FIXTURES, `${id}.nha`), "utf8"));
      assert.deepEqual(after.manifest.capabilities, before.manifest.capabilities, "capabilities");
      let events = 0;
      for (let seed = 1; seed <= 12; seed += 1) events += compare(before, after, seed * 7919 + id.length);
      for (let seed = 1; seed <= 3; seed += 1) events += compare(before, after, seed * 104729 + id.length, { steps: 3000, slow: true });
      // A trace that never fires anything proves little.
      if (!["mat_view"].includes(id)) assert.ok(events > 0, `${id}: no events in any trace`);
    });
  }
});
