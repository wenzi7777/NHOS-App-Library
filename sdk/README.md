# NHOS App SDK

The compiler, validator and simulator for New Horizons OS apps, in plain
JavaScript with no dependencies. The same files run under Node (the `nhos`
command below) and in the browser (the Desktop app's SDK page vendors
`lib/` and `index.d.ts`).

It replaced the library's original Python tools (`tools/*.py`), after a
parity test showed both produced the same packages and the same events.

## Command line

Node 18 or newer, nothing to install:

```
node sdk/bin/nhos.mjs compile  [app.nhs ...] [--write] [--cells N]
node sdk/bin/nhos.mjs validate [app.nha ...] [--cells N]
node sdk/bin/nhos.mjs simulate <app.nha|app.nhs> <samples.csv> [--rows R --cols C]
                               [--events out.events.csv] [--compare recorded.events.csv] [--budget]
node sdk/bin/nhos.mjs build-index [--check]
node sdk/bin/nhos.mjs check-versions [--base origin/main]
node sdk/bin/nhos.mjs gen-contract
```

`simulate --compare` lines a simulated run up against the `.events.csv` the
Desktop recorded next to the same samples, by `frame_seq`.

An app is one source file, `app.nhs` -- TypeScript under its own extension
-- and it builds to one package, `app.nha`. The same file holds a flow, a
readout or a panel (by what it exports) and the catalog's fields (per-locale
name and summary, license, listed) in its manifest. Outside `apps/` it may
have any name, the way NH Studio saves it and opens it on double-click:
`--write` puts `x.nha` beside `x.nhs`.

`migrate` was the one-off that folded the old `app.ts` / `readout.json` /
`panel.json` and `meta.json` into `app.nhs`, refusing any app whose package
would change.

## Library

```js
import { analyzeFlow, VmSimulator, parseSamplesCsv } from "./lib/index.mjs";

const analysis = analyzeFlow(source, { cellCount: 196 });
// analysis.ok, analysis.diagnostics[] (line/col), analysis.report, analysis.bytes

const sim = new VmSimulator(analysis.package);
for (const frame of parseSamplesCsv(csv, { rows: 14, cols: 14 })) sim.step(frame);
// sim.events, sim.ledChanges, sim.oledRows(), sim.nodeValues()
```

- `buildSource(source)` builds any `app.nhs`; `compileSource(source)` compiles
  a flow ([../docs/authoring.md](../docs/authoring.md)), `compileView(source)`
  a readout or panel; `types/nhos.d.ts` declares the language's API for editors.
- `VmSimulator` runs the package's bytecode with `vm.mjs`, the same VM the
  firmware's `VmCore.cpp` implements; `SimDevice` and `SimBus` stand in for
  storage, device settings, I2C/UART and other apps.
- `validatePackage` refuses what the device would refuse after upload, and
  `DANGEROUS_CAPABILITIES` lists what an install must ask the operator for.
- The simulator computes in float32 (`Math.fround`), as the ESP32 does.
  Like the device, it records `log(text, value)` as a `log` event (at most
  10 a second per app; `logsDropped` counts the rest) and a fault as a `fault`
  event whose value is the faulting pc (`faultPc`), with or without
  `emit_event`.
- `compileSource` also returns `debug.lines` (`[[pc, line, col], ...]`, never
  in the package); `sourcePosition(lines, pc)` / `formatPc(source, lines, pc)`
  (`lib/linemap.mjs`) map a fault's pc back to the source, as NH IDE and
  `simulate` show it.
- `lib/flowmath.mjs` holds the region and angle arithmetic the firmware's
  `FlowMath.cpp` shares; the contract test compiles that file and compares
  them value for value.

Packages are canonical JSON: `canonical.mjs` writes numbers the way Python's
`json.dumps` does, so the Desktop's Python backend computes the same digest.

## Tests

```
cd sdk && npm test
```

`test/firmware-contract.test.mjs` and `test/vm-native.test.mjs` read and
build the firmware's sources from `../NewHorizonsOS-OTA` when it is checked
out beside this repository, and skip otherwise. On macOS 27 the host
toolchain needs an older SDK to link:

```
SDK=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
CXXFLAGS="-isysroot $SDK -nostdinc++ -isystem $SDK/usr/include/c++/v1" npm test
```

`test/types.test.mjs` type-checks every library app and example against
`types/nhos.d.ts` when a TypeScript compiler (`tsc`) is on the path.
