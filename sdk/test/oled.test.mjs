// The OLED and the action button: how an app shows something and hears a press.
//
// The screen is part of the executable specification like everything else --
// which row a page that was not drawn leaves blank, which frame sees a press -- and the
// Desktop previews it from these same functions, so they have to be right to
// the character.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  CompileError,
  OLED_COLS,
  PackageError,
  Simulator,
  canonicalBytes,
  formatOledTextLine,
  formatOledValue,
  oledBarGeometry,
  validatePackage,
} from "../lib/index.mjs";
import { build, clone, flatFrames, onFrame } from "./helpers.mjs";

/** @param {string} body */
const pkgOf = (body) => build(body).package;

/**
 * @param {Record<string, any>} pkg
 * @param {string} code
 */
function refuses(pkg, code) {
  assert.throws(() => validatePackage(pkg, canonicalBytes(pkg)), (error) => {
    assert.ok(error instanceof PackageError);
    assert.equal(error.code.split(":")[0], code.split(":")[0]);
    if (code.includes(":")) assert.equal(error.code, code);
    return true;
  });
}

describe("compiling oled.text and oled.bar", () => {
  test("oled.text declares display", () => {
    const { package: pkg, report } = build(onFrame(`oled.text(0, "Heel", matrix.total(), 1);`));
    assert.deepEqual(pkg.manifest.capabilities, ["display", "read_matrix"]);
    assert.ok(report.notes.some((/** @type {{message: string}} */ note) => note.message.includes("'app'")));
  });

  for (const [source, message] of [
    [`oled.text(4, "x", 1);`, "0 to 3"],
    [`oled.text(0, "much too long", 1);`, "at most 10"],
    [`oled.text(0, "café", 1);`, "printable ASCII"],
    [`oled.text(0, "x", 1, 4);`, "0 to 3"],
    [`oled.bar(0, "x", 1, 10, 10);`, "low to high"],
  ]) {
    test(`refuses: ${source}`, () => {
      assert.throws(() => build(onFrame(source)), (error) => error instanceof CompileError && error.reason.includes(message),
        source);
    });
  }
});

describe("compiling the button", () => {
  test("button.pressed() declares button", () => {
    const pkg = pkgOf(`const presses = new Counter();\non("frame", () => { oled.text(0, "page", presses.update(button.pressed()) % 2); });\n`);
    assert.deepEqual(pkg.manifest.capabilities, ["button", "display", "read_matrix"]);
  });

  test("an app that never reads the matrix still declares read_matrix, its clock", () => {
    // Without it the device never runs the frame handler, and a press counter
    // would silently never count.
    const pkg = pkgOf(`const presses = new Counter();\non("frame", () => { oled.text(0, "presses", presses.update(button.pressed())); });\n`);
    assert.ok(pkg.manifest.capabilities.includes("read_matrix"));
  });
});

describe("validating OLED and button use", () => {
  const base = () => clone(pkgOf(`const presses = new Counter();
on("frame", () => {
  const page = presses.update(button.pressed());
  oled.text(0, "n", page);
  oled.bar(1, "b", page, 0, 5);
});
`));

  test("the compiled package is accepted", () => {
    assert.equal(validatePackage(base()).minOs, "v2.1.0");
  });

  test("each capability must be declared", () => {
    const noDisplay = base();
    noDisplay.manifest.capabilities = ["button", "read_matrix"];
    refuses(noDisplay, "invalid_vm:capability_not_declared");
    const noButton = base();
    noButton.manifest.capabilities = ["display", "read_matrix"];
    refuses(noButton, "invalid_vm:capability_not_declared");
  });
});

describe("formatting, as the device draws it", () => {
  test("rounds half away from zero, from the float's true value", () => {
    assert.equal(formatOledValue(0.5, 0), "1");
    assert.equal(formatOledValue(-0.5, 0), "-1");
    assert.equal(formatOledValue(2.5, 0), "3");
    assert.equal(formatOledValue(0.125, 2), "0.13");
    // 0.1 is 0.100000001490116... in float32, so 1.05 is slightly under and
    // rounds down: the float's value, not the decimal the author typed.
    assert.equal(formatOledValue(1.05, 1), "1.0");
    assert.equal(formatOledValue(12.345, 1), "12.3");
    assert.equal(formatOledValue(7, 3), "7.000");
  });

  test("a negative value that rounds to zero loses its sign", () => {
    assert.equal(formatOledValue(-0.04, 1), "0.0");
    assert.equal(formatOledValue(-0, 0), "0");
  });

  test("what does not fit is #", () => {
    assert.equal(formatOledValue(1e9, 0), "#");
    assert.equal(formatOledValue(1e6, 3), "#");
    assert.equal(formatOledValue(999999.9, 3), "999999.875");
    assert.equal(formatOledValue(Number.NaN, 0), "#");
    assert.equal(formatOledValue(Number.POSITIVE_INFINITY, 0), "#");
  });

  test("a text row is the label, then the value right-aligned", () => {
    const line = formatOledTextLine("Heel", 12.34, 1);
    assert.equal(line.length, OLED_COLS);
    assert.equal(line, "Heel             12.3");
    assert.equal(formatOledTextLine("", 5, 0), `${" ".repeat(20)}5`);
    // Ten label characters leave ten columns for the number.
    assert.equal(formatOledTextLine("abcdefghij", 123456789, 2), "abcdefghij          #");
  });

  test("a bar starts after its label and fills in proportion", () => {
    assert.deepEqual(oledBarGeometry(4, 50, 0, 100), { x0: 30, width: 98, fillPx: 48 });
    assert.deepEqual(oledBarGeometry(0, 150, 0, 100), { x0: 0, width: 128, fillPx: 126 });
    assert.deepEqual(oledBarGeometry(0, -5, 0, 100), { x0: 0, width: 128, fillPx: 0 });
    assert.equal(oledBarGeometry(0, Number.NaN, 0, 100).fillPx, 0);
  });
});

describe("simulating the screen and the button", () => {
  const pageCounter = (/** @type {string} */ body) => pkgOf(`const presses = new Counter();\non("frame", () => {\n${body}\n});\n`);

  test("rows are drawn from the last frame", () => {
    const sim = new Simulator(pkgOf(onFrame(`oled.text(0, "Load", matrix.total(), 1);\noled.bar(1, "L", matrix.total(), 0, 100);`)));
    sim.run(flatFrames([[10, 15.25]]));
    const [text, bar, empty, empty2] = sim.oledRows();
    assert.equal(text?.text, "Load             25.3");
    assert.equal(bar?.kind, "bar");
    assert.equal(bar?.bar?.fillPx, Math.floor(Math.fround(0.25) * (128 - 12 - 2)));
    assert.equal(empty, null);
    assert.equal(empty2, null);
  });

  test("every press is its own rising edge, even back to back", () => {
    const sim = new Simulator(pkgOf(`const presses = new Counter();
on("frame", () => {
  const pressed = button.pressed();
  emit("pressed", pressed ? 1 : 0);
  oled.text(0, "n", presses.update(pressed));
});
`));
    const frames = flatFrames([[0], [0], [0], [0], [0]]);
    // Two presses inside one slow frame: true, false, true, false.
    sim.pressButton();
    sim.pressButton();
    const seen = frames.map((frame) => sim.step(frame)[0].value === 1);
    assert.deepEqual(seen, [true, false, true, false, false]);
    assert.equal(sim.oledRows()[0]?.value, 2);
  });

  test("presses made while no frames arrive do not pile up", () => {
    const sim = new Simulator(pageCounter(`oled.text(0, "n", presses.update(button.pressed()));`));
    for (let i = 0; i < 10; i += 1) sim.pressButton();
    sim.run(flatFrames(new Array(30).fill([0])));
    assert.equal(sim.oledRows()[0]?.value, 3);
  });

  test("the button pages between two screens, and a row the page did not draw is blank", () => {
    const sim = new Simulator(pageCounter(`const page = presses.update(button.pressed()) % 2;
if (page < 0.5) {
  oled.text(0, "total", matrix.total());
  oled.text(1, "first", 1);
} else {
  oled.text(0, "peak", matrix.peak());
}`));
    const frames = flatFrames([[3, 4], [3, 4], [3, 4], [3, 4]]);
    sim.step(frames[0]);
    assert.equal(sim.oledRows()[0]?.label, "total");
    assert.equal(sim.oledRows()[1]?.label, "first");
    sim.pressButton();
    sim.step(frames[1]);
    assert.equal(sim.oledRows()[0]?.label, "peak");
    assert.equal(sim.oledRows()[0]?.value, 4);
    // Row 1 belonged to the first page only; it must not freeze on its value.
    assert.equal(sim.oledRows()[1], null);
    sim.step(frames[2]);
    sim.pressButton();
    sim.step(frames[3]);
    assert.equal(sim.oledRows()[0]?.label, "total");
  });

  test("% follows C fmodf, and is 0 for a zero divisor", () => {
    const sim = new Simulator(pkgOf(onFrame(`oled.text(0, "a", (0 - matrix.total()) % 3);\noled.text(1, "b", matrix.total() % 0);`)));
    sim.run(flatFrames([[7]]));
    assert.equal(sim.oledRows()[0]?.value, -1);
    assert.equal(sim.oledRows()[1]?.value, 0);
  });

  test("a package whose capabilities do not cover its code does not load", () => {
    const pkg = clone(pageCounter(`oled.text(0, "n", presses.update(button.pressed()));`));
    pkg.manifest.capabilities = ["display", "read_matrix"];
    assert.throws(() => new Simulator(pkg), /capability/);
  });

  test("reset forgets pending presses and the screen", () => {
    const sim = new Simulator(pageCounter(`oled.text(0, "n", presses.update(button.pressed()));`));
    sim.run(flatFrames([[0]]));
    sim.pressButton();
    sim.reset();
    assert.deepEqual(sim.oledRows(), [null, null, null, null]);
    sim.run(flatFrames([[0]]));
    assert.equal(sim.oledRows()[0]?.value, 0);
  });
});
