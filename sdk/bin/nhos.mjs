#!/usr/bin/env node
// @ts-check
/**
 * nhos -- the NHOS App Library command line.
 *
 *   node sdk/bin/nhos.mjs compile  [app.nhs ...] [--write] [--cells N]
 *   node sdk/bin/nhos.mjs validate [app.nha ...] [--cells N]
 *   node sdk/bin/nhos.mjs simulate <app.nha|app.nhs> <samples.csv> [--rows R --cols C]
 *                                  [--events out.events.csv] [--compare recorded.events.csv] [--budget]
 *                                  [--press ms,ms,...]
 *   node sdk/bin/nhos.mjs build-index [--check]
 *   node sdk/bin/nhos.mjs check-versions [--base origin/main]
 *   node sdk/bin/nhos.mjs gen-contract [--firmware DIR] [--backend DIR] [--check]
 *   node sdk/bin/nhos.mjs migrate [DIR ...]
 *
 * With no paths, compile and validate cover every app under apps/.
 * An app is one source file, app.nhs (any x.nhs outside apps/: what NH
 * Studio saves and opens on double-click) -- a flow, a readout or a panel,
 * its catalog fields in the manifest -- and it builds to app.nha (x.nha).
 * Everything here is file handling; the logic is in ../lib and is the same
 * code the Desktop's SDK page runs in the browser.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CompileError,
  DEFAULT_CELL_COUNT,
  MAX_EXT_LEDS,
  OLED_COLS,
  PackageError,
  Simulator,
  canonicalBytes,
  canonicalText,
  compareEvents,
  buildSource,
  formatEventsCsv,
  legacyToNhs,
  libraryMetaOf,
  fromBase64,
  parseEventsCsv,
  parseSamplesCsv,
  validatePackage,
  verifyImage,
} from "../lib/index.mjs";
import { CONTRACT_FILES, backendModule, firmwareHeader } from "../lib/contract.mjs";
import { formatPc } from "../lib/linemap.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const APPS = join(ROOT, "apps");
const RAW_BASE = "https://raw.githubusercontent.com/wenzi7777/NHOS-App-Library/main";
const LOCALES = ["en", "ja", "zh-CN"];

/**
 * @param {string[]} argv
 * @param {Record<string, "flag"|"value">} spec
 */
function parseArgs(argv, spec) {
  /** @type {Record<string, string|boolean>} */
  const options = {};
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const kind = spec[name];
      if (!kind) throw new UsageError(`unknown option ${arg}`);
      if (kind === "flag") {
        options[name] = true;
      } else {
        const value = argv[i + 1];
        if (value === undefined) throw new UsageError(`${arg} needs a value`);
        options[name] = value;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { options, positional };
}

class UsageError extends Error {}

/** @param {string|boolean|undefined} value */
function intOption(value) {
  if (value === undefined || typeof value === "boolean") return undefined;
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number) || number <= 0) throw new UsageError(`expected a positive integer, got ${value}`);
  return number;
}

/** @param {string} name the file every matching app directory must contain */
function appFiles(name) {
  if (!existsSync(APPS)) return [];
  return readdirSync(APPS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(APPS, entry.name, name)))
    .map((entry) => join(APPS, entry.name, name))
    .sort();
}

/** @param {string} path shown relative to where the command was run */
const shown = (path) => relative(process.cwd(), path) || path;

/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Build an app.nhs and validate the result, as a build must.
 * @param {string} path
 * @param {{cellCount?: number}} [options]
 */
function buildFile(path, options = {}) {
  if (!path.toLowerCase().endsWith(".nhs")) throw new UsageError(`${shown(path)}: an app source is an .nhs file`);
  const built = buildSource(readFileSync(path, "utf8"), options);
  const raw = canonicalBytes(built.package);
  const validation = validatePackage(built.package, raw, options);
  return { ...built, raw, validation };
}

/** Where --write puts the package: app.nha beside an app.nhs, x.nha beside an x.nhs. @param {string} path */
const packagePathFor = (path) => path.replace(/\.nhs$/i, ".nha");

// --- compile ----------------------------------------------------------------

/** @param {string[]} argv */
function cmdCompile(argv) {
  const { options, positional } = parseArgs(argv, { write: "flag", cells: "value" });
  const cellCount = intOption(options.cells);
  const paths = positional.length ? positional : appFiles("app.nhs");
  let failed = 0;
  for (const path of paths) {
    let result;
    try {
      result = buildFile(path, { cellCount });
    } catch (error) {
      if (!(error instanceof CompileError || error instanceof PackageError)) throw error;
      const where = error instanceof CompileError && error.line ? `:${error.line}${error.col ? `:${error.col}` : ""}` : "";
      console.log(`FAIL ${shown(path)}${where}: ${error instanceof CompileError ? error.reason : error.code}`);
      failed += 1;
      continue;
    }
    if (options.write) writeFileSync(packagePathFor(path), result.raw);
    const { report, validation } = result;
    if (!report) {
      console.log(`  ok ${shown(path)}: ${result.kind} ${validation.id} v${validation.version}, ${validation.size}B, needs ${validation.minOs}`);
      continue;
    }
    const cost = report.estimatedUs === null ? "time-sliced (loops)" : `~${report.estimatedUs}us`;
    console.log(`  ok ${shown(path)}: ${report.codeBytes}B code, ${report.poolBytes}B RAM, ${cost}, needs ${report.minOs}`
      + (report.dangerous.length ? `, asks for ${report.dangerous.join(", ")}` : ""));
    for (const note of report.notes) console.log(`     note: line ${note.line}: ${note.message}`);
  }
  return failed ? 1 : 0;
}

// --- validate ---------------------------------------------------------------

/** @param {string[]} argv */
function cmdValidate(argv) {
  const { options, positional } = parseArgs(argv, { cells: "value" });
  const cellCount = intOption(options.cells);
  const paths = positional.length ? positional : appFiles("app.nha");
  if (paths.length === 0) {
    console.error("no packages found");
    return 1;
  }
  let failed = 0;
  for (const path of paths) {
    try {
      // Validated as the bytes on disk, since those are what get uploaded.
      const raw = readFileSync(path);
      const report = validatePackage(JSON.parse(raw.toString("utf8")), raw, { cellCount });
      console.log(`  ok ${shown(path)}: ${report.id} v${report.version}, `
        + `~${report.estimatedUs}us, ${report.size}B, needs ${report.minOs}`);
    } catch (error) {
      console.log(`FAIL ${shown(path)}: ${error instanceof PackageError ? error.code : `unreadable: ${error instanceof Error ? error.message : error}`}`);
      failed += 1;
    }
  }
  return failed ? 1 : 0;
}

// --- simulate ---------------------------------------------------------------

/** @param {string[]} argv */
function cmdSimulate(argv) {
  const { options, positional } = parseArgs(argv, {
    rows: "value", cols: "value", events: "value", compare: "value", budget: "flag", press: "value",
  });
  const [packagePath, samplesPath] = positional;
  if (!packagePath || !samplesPath) throw new UsageError("simulate needs a package (.nha) or source (.nhs) and a samples CSV");

  const compiled = packagePath.toLowerCase().endsWith(".nhs") ? buildFile(packagePath) : null;
  const pkg = compiled ? compiled.package : JSON.parse(readFileSync(packagePath, "utf8"));
  const lines = compiled?.debug ? compiled.debug.lines : null;
  const frames = parseSamplesCsv(readFileSync(samplesPath, "utf8"), {
    rows: intOption(options.rows), cols: intOption(options.cols),
  });
  if (frames.length === 0) {
    console.error("no frames in the sample file");
    return 1;
  }

  // A recording holds no button presses, so they are given by time: each is
  // seen by the first frame at or after it, as a real press is.
  const presses = typeof options.press === "string"
    ? options.press.split(",").map((text) => Number(text.trim())).filter(Number.isFinite).sort((a, b) => a - b)
    : [];
  const simulator = new Simulator(pkg, { appName: String(pkg.name ?? pkg.manifest?.id ?? "flow") });
  if (presses.length && !simulator.hearsButton) console.error("note: the package does not declare button, so the presses are not delivered");
  let nextPress = 0;
  for (const frame of frames) {
    while (nextPress < presses.length && presses[nextPress] <= frame.timestampMs) {
      simulator.pressButton();
      nextPress += 1;
    }
    simulator.step(frame);
  }

  if (options.budget) {
    const cells = frames[0].values.length;
    const verified = verifyImage(fromBase64(pkg.vm), { capabilities: pkg.manifest?.capabilities ?? [], cellCount: cells });
    console.log(`cells: ${cells}   estimated: ${verified.loopFree ? `${Math.ceil(verified.estimatedNs / 1000)}us` : "time-sliced (loops)"}`
      + `   RAM: ${verified.poolBytes}B`);
  }

  const { rows, cols } = frames[0];
  console.log(`frames: ${frames.length} (${rows}x${cols})   events: ${simulator.events.length}   led changes: ${simulator.ledChanges.length}`);
  for (const event of simulator.events) {
    const value = event.value === null ? "" : ` value=${event.value.toFixed(3)}`;
    const where = event.event === "fault" ? ` at ${formatPc(basename(packagePath), lines, event.value)}` : value;
    console.log(`  #${String(event.seq).padEnd(4)} f${String(event.frameSeq).padEnd(8)} ${event.app}.${event.event} ${event.detail}${where}`);
  }

  if (simulator.canDisplay) {
    // Bars as text: the brackets are the outline, the fill scaled to them.
    console.log(`oled after the last frame (${OLED_COLS} columns):`);
    for (const row of simulator.oledRows()) {
      if (!row) {
        console.log(`  |${" ".repeat(OLED_COLS)}|`);
      } else if (row.kind === "text") {
        console.log(`  |${row.text}|`);
      } else if (row.bar) {
        const head = row.label ? `${row.label} ` : "";
        const inner = OLED_COLS - head.length - 2;
        const filled = Math.round((row.bar.fillPx / Math.max(1, row.bar.width - 2)) * inner);
        console.log(`  |${head}[${"#".repeat(filled)}${" ".repeat(inner - filled)}]|`);
      }
    }
  }

  if (simulator.canDriveExtLed) {
    // One letter per pixel, for the largest strip: v1.0.F shows the first 3.
    const letter = (/** @type {number[]} */ [r, g, b]) => {
      if (!r && !g && !b) return ".";
      if (r && g && b) return "W";
      if (b) return "B";
      return r > g ? "R" : g > r ? "G" : "Y";
    };
    const strip = /** @type {number[][]} */ (simulator.extLeds(MAX_EXT_LEDS));
    console.log(`external leds after the last frame: [${strip.map(letter).join("")}]`);
  }

  if (typeof options.events === "string") {
    writeFileSync(options.events, formatEventsCsv(simulator.events));
    console.log(`wrote ${options.events}`);
  }
  if (typeof options.compare === "string") {
    const recorded = parseEventsCsv(readFileSync(options.compare, "utf8"));
    const names = new Set(simulator.events.map((event) => event.event));
    for (const node of pkg.nodes) if (node.event) names.add(String(node.event));
    const diff = compareEvents(simulator.events, recorded, { events: names, toleranceFrames: 1 });
    console.log(`compare: ${diff.matched.length} matched, ${diff.onlySimulated.length} only simulated, `
      + `${diff.onlyRecorded.length} only recorded`);
    for (const event of diff.onlySimulated) console.log(`  + f${event.frameSeq} ${event.event} ${event.detail}`);
    for (const event of diff.onlyRecorded) console.log(`  - f${event.frameSeq} ${event.event} ${event.detail}`);
    return diff.onlySimulated.length || diff.onlyRecorded.length ? 2 : 0;
  }
  return 0;
}

// --- build-index ------------------------------------------------------------

/**
 * Accept a plain string or a per-locale map; always emit a full map.
 * @param {unknown} value
 * @param {string} fallback
 */
function localised(value, fallback) {
  if (value && typeof value === "object") {
    const map = /** @type {Record<string, unknown>} */ (value);
    const base = String(map.en || fallback);
    return Object.fromEntries(LOCALES.map((locale) => [locale, String(map[locale] || base)]));
  }
  const text = String(value || fallback);
  return Object.fromEntries(LOCALES.map((locale) => [locale, text]));
}

/** @param {string} appDir */
function buildEntry(appDir) {
  // app.nhs is the artifact under review; app.nha is derived from it, never
  // hand-edited.
  const sourcePath = join(appDir, "app.nhs");
  const { package: doc, raw, validation: report } = buildFile(sourcePath);
  writeFileSync(join(appDir, "app.nha"), raw);

  const manifest = doc.manifest;
  const appId = manifest.id;
  const version = manifest.version;
  if (appId !== basename(appDir)) {
    throw new Error(`${appDir}: manifest id '${appId}' does not match the directory name`);
  }

  const meta = libraryMetaOf(readFileSync(sourcePath, "utf8"));

  const distDir = join(ROOT, "dist", appId);
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, `${appId}-${version}.nha`), raw);
  writeFileSync(join(distDir, `${appId}-latest.nha`), raw);

  /** @type {Record<string, string>} */
  const readmeUrls = {};
  for (const locale of LOCALES) {
    const name = locale === "en" ? "README.md" : `README.${locale}.md`;
    if (existsSync(join(appDir, name))) readmeUrls[locale] = `${RAW_BASE}/apps/${appId}/${name}`;
  }

  /** @type {Record<string, unknown>} */
  const entry = {
    id: appId,
    name: localised(meta.name, manifest.name),
    summary: localised(meta.summary, manifest.summary),
    version,
    author: manifest.author,
    license: meta.license ?? "MPL-2.0",
    category: manifest.category ?? "other",
    capabilities: manifest.capabilities ?? [],
    kind: report.kind,
    min_os: report.minOs,
    nodes: report.nodes,
    estimated_us: report.estimatedUs,
    memory_bytes: report.memoryBytes,
    device_path: `apps/${appId}.nha`,
    package: {
      url: `${RAW_BASE}/dist/${appId}/${appId}-${version}.nha`,
      sha256: sha256(raw),
      size: raw.length,
    },
  };
  // What a panel may do is shown to the operator before it is installed.
  if (report.kind === "panel") entry.permissions = report.permissions ?? [];
  if (existsSync(join(appDir, "icon.svg"))) entry.icon_url = `${RAW_BASE}/apps/${appId}/icon.svg`;
  if (Object.keys(readmeUrls).length) entry.readme_url = readmeUrls;
  if (meta.homepage) entry.homepage = meta.homepage;
  return entry;
}

/**
 * An app whose manifest says `listed: false` stays in the repo (its source,
 * package and dist files are kept, and tests may still use it) but is left
 * out of the catalog, so the Desktop's store does not offer it.
 * @param {string} appDir
 */
function isListed(appDir) {
  return libraryMetaOf(readFileSync(join(appDir, "app.nhs"), "utf8")).listed !== false;
}

/** @param {string[]} argv */
function cmdBuildIndex(argv) {
  const { options } = parseArgs(argv, { check: "flag" });
  const appDirs = readdirSync(APPS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(APPS, entry.name))
    .filter((dir) => existsSync(join(dir, "app.nhs")))
    .filter(isListed)
    .sort();
  const entries = appDirs.map(buildEntry);
  const ids = entries.map((entry) => String(entry.id));
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  if (duplicates.length) throw new Error(`duplicate app ids: ${duplicates.sort().join(", ")}`);

  /** @type {Record<string, unknown>} */
  const index = {
    schema: 1,
    product: "NHOS App Library",
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    cell_count: DEFAULT_CELL_COUNT,
    apps: entries,
  };
  const target = join(ROOT, "index.json");
  const previous = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : {};
  // generated_at changes on every run; comparing without it is what makes
  // --check mean "the content drifted", not "time passed".
  const withoutTime = (/** @type {Record<string, unknown>} */ doc) => canonicalText({ ...doc, generated_at: undefined });
  if (withoutTime(previous) === withoutTime(index)) index.generated_at = previous.generated_at ?? index.generated_at;
  writeFileSync(target, `${JSON.stringify(index, null, 2)}\n`);

  console.log(`indexed ${entries.length} app(s)`);
  for (const entry of entries) {
    const pkg = /** @type {{size: number}} */ (entry.package);
    const shape = entry.kind === "flow"
      ? `${String(entry.nodes).padStart(2)} nodes  ~${String(entry.estimated_us).padStart(4)}us`
      : `     ${String(entry.kind).padEnd(12)}`;
    console.log(`  ${String(entry.id).padEnd(12)} v${String(entry.version).padEnd(8)} ${shape}  ${String(pkg.size).padStart(5)}B  ${entry.min_os}`);
  }

  if (options.check) {
    const dirty = execFileSync("git", ["status", "--porcelain", "index.json", "dist", "apps"], { cwd: ROOT, encoding: "utf8" }).trim();
    if (dirty) {
      console.log("\nindex.json / dist / apps are out of date; run `node sdk/bin/nhos.mjs build-index` and commit:");
      console.log(dirty);
      return 1;
    }
  }
  return 0;
}

// --- check-versions ---------------------------------------------------------

/** @param {string[]} args */
function git(...args) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/**
 * @param {string} ref
 * @param {string} path
 */
function versionAt(ref, path) {
  const blob = git("show", `${ref}:${path}`);
  if (!blob.trim()) return null;
  try {
    return JSON.parse(blob).manifest.version;
  } catch {
    return null; // a malformed base is not this check's problem
  }
}

/**
 * Refuse a changed package that reuses its version number: the Desktop caches
 * by `<id>-<version>.nha` and verifies the sha256 in index.json, so editing a
 * published version in place leaves devices and clients disagreeing about
 * what that version is, with no way to notice.
 * @param {string[]} argv
 */
function cmdCheckVersions(argv) {
  const { options } = parseArgs(argv, { base: "value" });
  const base = typeof options.base === "string" ? options.base : "origin/main";
  const changed = git("diff", "--name-only", `${base}...HEAD`).split("\n")
    .filter((line) => line.startsWith("apps/") && line.endsWith("/app.nha"));
  /** @type {string[]} */
  const failures = [];
  for (const path of changed) {
    const before = versionAt(base, path);
    const after = JSON.parse(readFileSync(join(ROOT, path), "utf8")).manifest.version;
    if (before === null) console.log(`  new ${path}: v${after}`);
    else if (before === after) failures.push(`${path}: still v${after}; published versions are immutable`);
    else console.log(`  bump ${path}: v${before} -> v${after}`);
  }
  if (failures.length) {
    console.error(`\n${failures.join("\n")}`);
    return 1;
  }
  if (changed.length === 0) console.log("  no package changes");
  return 0;
}

/**
 * Writes (or with --check, compares) the firmware's AppContract.h and the
 * Desktop's app_contract.py, generated from opset.mjs. The repositories
 * default to the sibling checkouts beside this one; one that is missing is
 * skipped with a note, unless it was named explicitly.
 * @param {string[]} argv
 */
function cmdGenContract(argv) {
  const { options } = parseArgs(argv, { firmware: "value", backend: "value", check: "flag" });
  const targets = [
    { label: "firmware", dir: options.firmware, fallback: "NewHorizonsOS-OTA", file: CONTRACT_FILES.firmware, text: firmwareHeader() },
    { label: "backend", dir: options.backend, fallback: "New-Horizons-Desktop", file: CONTRACT_FILES.backend, text: backendModule() },
  ];
  let failures = 0;
  for (const target of targets) {
    const explicit = typeof target.dir === "string";
    const repo = explicit ? resolve(String(target.dir)) : join(ROOT, "..", target.fallback);
    if (!existsSync(repo)) {
      if (explicit) throw new UsageError(`${target.label}: no such directory ${repo}`);
      console.log(`  skip ${target.label}: ${repo} is not checked out`);
      continue;
    }
    const path = join(repo, target.file);
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (options.check) {
      if (current === target.text) console.log(`  ok ${target.label}: ${target.file}`);
      else {
        console.error(`  DRIFT ${target.label}: ${target.file} differs from opset.mjs; run gen-contract`);
        failures += 1;
      }
    } else if (current !== target.text) {
      writeFileSync(path, target.text);
      console.log(`  wrote ${path}`);
    } else {
      console.log(`  unchanged ${path}`);
    }
  }
  return failures ? 1 : 0;
}

// --- migrate ----------------------------------------------------------------

/**
 * One-off: fold an app directory's app.ts or readout.json / panel.json, and
 * its meta.json, into app.nhs, and remove them. The package it builds to must
 * be the bytes already in app.nha; an app that would change is left alone.
 * @param {string[]} argv
 */
function cmdMigrate(argv) {
  const { positional } = parseArgs(argv, {});
  const dirs = positional.length
    ? positional.map((dir) => resolve(dir))
    : readdirSync(APPS, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(APPS, entry.name)).sort();
  let failed = 0;
  for (const dir of dirs) {
    const old = ["app.ts", "readout.json", "panel.json"].map((name) => join(dir, name)).filter((path) => existsSync(path));
    if (old.length === 0) continue;
    if (old.length > 1) {
      console.log(`FAIL ${shown(dir)}: holds ${old.map((path) => basename(path)).join(" and ")}; keep one`);
      failed += 1;
      continue;
    }
    const [source] = old;
    const metaPath = join(dir, "meta.json");
    const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : null;
    const text = readFileSync(source, "utf8");
    try {
      const nhs = source.endsWith(".ts") ? legacyToNhs({ ts: text, meta }) : legacyToNhs({ json: text, meta });
      const raw = canonicalBytes(buildSource(nhs).package);
      const packagePath = join(dir, "app.nha");
      if (existsSync(packagePath) && !Buffer.from(raw).equals(readFileSync(packagePath))) {
        throw new Error("the converted source builds to different bytes than app.nha");
      }
      writeFileSync(join(dir, "app.nhs"), nhs);
      for (const path of [source, metaPath]) if (existsSync(path)) unlinkSync(path);
      console.log(`  ok ${shown(dir)}: ${basename(source)}${meta ? " + meta.json" : ""} -> app.nhs`);
    } catch (error) {
      console.log(`FAIL ${shown(dir)}: ${error instanceof CompileError ? `line ${error.line}: ${error.reason}` : error instanceof Error ? error.message : error}`);
      failed += 1;
    }
  }
  return failed ? 1 : 0;
}

// --- main -------------------------------------------------------------------

const COMMANDS = {
  compile: cmdCompile,
  validate: cmdValidate,
  simulate: cmdSimulate,
  "build-index": cmdBuildIndex,
  "check-versions": cmdCheckVersions,
  "gen-contract": cmdGenContract,
  migrate: cmdMigrate,
};

const USAGE = `  node sdk/bin/nhos.mjs compile  [app.nhs ...] [--write] [--cells N]
  node sdk/bin/nhos.mjs validate [app.nha ...] [--cells N]
  node sdk/bin/nhos.mjs simulate <app.nha|app.nhs> <samples.csv> [--rows R --cols C]
                                 [--events out.events.csv] [--compare recorded.events.csv] [--budget]
                                 [--press ms,ms,...]
  node sdk/bin/nhos.mjs build-index [--check]
  node sdk/bin/nhos.mjs check-versions [--base origin/main]
  node sdk/bin/nhos.mjs gen-contract [--firmware DIR] [--backend DIR] [--check]
  node sdk/bin/nhos.mjs migrate [DIR ...]`;

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const handler = COMMANDS[/** @type {keyof typeof COMMANDS} */ (command)];
  if (!handler) {
    console.error(`usage:\n${USAGE}`);
    return command === undefined || command === "--help" || command === "help" ? 0 : 64;
  }
  try {
    return handler(rest);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${command}: ${error.message}\n\nusage:\n${USAGE}`);
      return 64;
    }
    throw error;
  }
}

process.exitCode = main();
