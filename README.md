# NHOS App Library

The app catalog for **New Horizons OS**. The Desktop app reads `index.json`
from this repository and installs packages from `dist/`.

An app is one source file, `app.nhs` -- a subset of TypeScript under its own
extension -- compiled to bytecode for the device's app VM
([docs/vm.md](docs/vm.md)). It reacts to frames, ticks, button presses and
messages from other apps; see [docs/authoring.md](docs/authoring.md) for the
language and the API. You write `app.nhs`; the compiler produces the `.nha`
package.

The same file holds the two other kinds, which run no code: a **readout**
(`export const readout = {...}`) polls read-only device commands and draws
widgets, and a **panel** (`export const panel = {...}`) is a readout that may
also act within permissions its manifest declares (end or start tasks,
services and apps for this boot). See [docs/panels.md](docs/panels.md).

## Layout

```
index.json              the catalog the Desktop app fetches (generated, checked in)
schema/                 JSON Schema for packages (what an app.nhs builds to) and the catalog
apps/<id>/
  app.nhs               THE SOURCE -- this is what a PR reviews: the code (or
                        the readout / panel) and the whole manifest, catalog
                        fields included (trilingual name/summary, license)
  app.nha               compiled package (generated)
  icon.svg              96x96, must work on light and dark
  README.md             what the app does, in prose
dist/<id>/
  <id>-<version>.nha    published artifact (generated); never rewritten
  <id>-latest.nha       pointer copy
sdk/                    the toolchain: plain JavaScript, no dependencies
  types/nhos.d.ts       the app API, for editors
  lib/opset.mjs         native ops, capabilities, cost model
  lib/vmset.mjs         the VM's instructions and system calls
  lib/compile.mjs       app.nhs -> .nha
  lib/vm.mjs            the VM and its verifier (VmCore.cpp's twin)
  lib/validate.mjs      everything the device checks, plus what it cannot
  lib/vmsim.mjs         runs a package against frames, no device needed
  examples/             example apps that are not in the catalog
  bin/nhos.mjs          the command line (compile, validate, simulate,
                        build-index, check-versions)
```

The same `sdk/lib` runs in NH IDE (in NH Studio and the Desktop app), which is the easiest
way to write an app: an editor with completion, live errors, a cost report, and
a simulator that replays recordings or a live device. Everything below works
without it.

## Writing an app

```ts
export const manifest = {
  id: "heel_strike",
  name: { en: "Heel Strike", ja: "踵接地", "zh-CN": "足跟触地" },
  version: "3.0.0",
  author: "wenzi7777",
  summary: "Emits heel_strike on the rear half of the mat.",
  license: "MPL-2.0",
};

const heel = new Region({ rows: [8, 14], cols: [0, 14] });
const loaded = new Threshold(40, 6);
const strike = new Debounce(30);

on("frame", () => {
  event("heel_strike", strike.update(loaded.update(heel.sum())));
});
```

1. `mkdir apps/<id>` and write `app.nhs`. The id must match
   `^[a-z][a-z0-9_]{0,14}$` — **15 characters maximum**, because
   `/files/apps/<id>.nha` has to fit SPIFFS' 31-character path limit.
2. `node sdk/bin/nhos.mjs compile apps/<id>/app.nhs` until it passes. It
   reports code size, memory, estimated cost and the minimum OS version.
   Node 18 or newer; there is nothing to install.
3. `node sdk/bin/nhos.mjs build-index` and commit the generated `app.nha`,
   `dist/` and `index.json` alongside your source.
4. Check the behaviour against real data before touching hardware:
   `node sdk/bin/nhos.mjs simulate apps/<id>/app.nhs session.csv --rows 15 --cols 15 --budget`
5. Open a PR. CI re-runs all of the above and additionally requires a version
   bump if you changed an app that already exists.

`capabilities` and `min_os` are **derived from what the code uses**, never
declared by hand. Capabilities that reach beyond the app -- storage, device
settings, streaming, I2C, UART -- are *dangerous*: the Desktop and NH Studio
ask the operator before installing an app that has them.

## Compatibility

Every app needs firmware **v2.1.0** or later, which runs TypeScript apps and
added storage, messages between apps, device control and the I2C/UART pins.
**v2.0.0** ran the 2.0.0 packages (SDK 2's declarative language, now
removed; its packages are kept in `sdk/test/fixtures/apps-2.0.0/`. Its sources
were also named `.nhs`; since SDK 4 an `.nhs` is always the TypeScript
described here), and older
firmware ran them as flow graphs. Readouts and panels are unchanged:
**v1.6.0** added the `sensor_sample` command and the `chart` widget, and
**v1.19.0** the `panel` kind (see [docs/panels.md](docs/panels.md)).

## Integrity

`index.json` records a sha256 for every package. The Desktop client verifies it
before a package goes anywhere near a device, which is what makes a mutable
`main` download URL safe: a silently edited artifact fails the check rather
than reaching hardware.

## Licence

MPL-2.0. See [LICENSE](LICENSE).
