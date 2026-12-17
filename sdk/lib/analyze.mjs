// @ts-check
/**
 * One call for an editor: compile, validate, and turn every problem into a
 * diagnostic with a place in the source.
 *
 * compileSource() and validatePackage() throw on the first problem, which is
 * right for a build. An editor wants the same verdict as data -- including
 * the device-side refusals the compiler cannot see (window pool, budget) --
 * pinned to the line that caused it.
 */

import { canonicalBytes } from "./canonical.mjs";
import { CompileError, compileSource, compileView, sourceKind } from "./compile.mjs";
import { TYPICAL_RUNNING_APPS, appShareUs } from "./opset.mjs";
import { PackageError, validatePackage } from "./validate.mjs";

/**
 * @typedef {object} Diagnostic
 * @property {"error"|"warning"|"info"} severity
 * @property {string} message
 * @property {number|null} line 1-based, null when it applies to the whole app
 * @property {number|null} col 1-based
 * @property {number|null} endCol
 * @property {string|null} code validator code, for errors the device would report
 */

/**
 * @typedef {object} Analysis
 * @property {boolean} ok true when the package would be accepted by the device
 * @property {"flow"|"readout"|"panel"} kind
 * @property {Record<string, any>|null} package
 * @property {Uint8Array|null} bytes canonical bytes, when ok
 * @property {import("./compile.mjs").CompileReport|null} report compile report (flow only)
 * @property {import("./validate.mjs").PackageReport|null} validation
 * @property {Diagnostic[]} diagnostics
 */

/**
 * @param {Partial<Diagnostic> & {message: string}} fields
 * @returns {Diagnostic}
 */
function diagnostic(fields) {
  return { severity: "error", line: null, col: null, endCol: null, code: null, ...fields };
}

/**
 * The case a warning is judged against: every slot enabled at the fastest
 * scan rate a board runs. A graph that fits alone may not fit beside three
 * others, and the device then suspends it rather than miss a frame.
 */
const WARN_FPS = 120;

/**
 * Analyse a flow app.nhs.
 * @param {string} source
 * @param {{cellCount?: number}} [options]
 * @returns {Analysis}
 */
export function analyzeFlow(source, options = {}) {
  /** @type {Analysis} */
  const result = { ok: false, kind: "flow", package: null, bytes: null, report: null, validation: null, diagnostics: [] };
  try {
    const { package: pkg, report } = compileSource(source, options);
    result.package = pkg;
    result.report = report;
    for (const note of report.notes) {
      result.diagnostics.push(diagnostic({ severity: "info", message: note.message, line: note.line, col: note.col }));
    }
  } catch (error) {
    if (!(error instanceof CompileError)) throw error;
    result.diagnostics.push(diagnostic({ message: error.reason, line: error.line, col: error.col, endCol: error.endCol }));
    return result;
  }

  try {
    const bytes = canonicalBytes(result.package);
    result.validation = validatePackage(result.package, bytes, options);
    result.bytes = bytes;
    result.ok = true;
  } catch (error) {
    if (!(error instanceof PackageError)) throw error;
    result.diagnostics.push(diagnostic({ message: describeCode(error.code), code: error.code }));
    return result;
  }

  const estimated = result.validation.estimatedUs;
  const share = appShareUs(WARN_FPS, TYPICAL_RUNNING_APPS);
  if (estimated > share) {
    result.diagnostics.push(diagnostic({
      severity: "warning",
      message: `~${estimated}us per frame at ${result.validation.cellCount} cells exceeds the ${share}us each app gets `
        + `when ${TYPICAL_RUNNING_APPS} such apps run at ${WARN_FPS} Hz; the device may suspend it then`,
    }));
  }
  return result;
}

/**
 * Analyse a readout or panel app.nhs. There is nothing to compile, only the
 * manifest and body to read and validate.
 * @param {string} source
 * @returns {Analysis}
 */
export function analyzeReadout(source) {
  /** @type {Analysis} */
  const result = { ok: false, kind: sourceKind(source) === "panel" ? "panel" : "readout", package: null, bytes: null, report: null, validation: null, diagnostics: [] };
  let doc;
  try {
    doc = compileView(source);
  } catch (error) {
    if (!(error instanceof CompileError)) throw error;
    result.diagnostics.push(diagnostic({ message: error.reason, line: error.line, col: error.col, endCol: error.endCol }));
    return result;
  }
  result.package = doc;
  try {
    const bytes = canonicalBytes(doc);
    result.validation = validatePackage(doc, bytes);
    result.bytes = bytes;
    result.ok = true;
  } catch (error) {
    if (!(error instanceof PackageError)) throw error;
    result.diagnostics.push(diagnostic({ message: describeCode(error.code), code: error.code, line: lineOfCode(source, error.code) }));
  }
  return result;
}

/**
 * Analyse any app.nhs: a flow, a readout or a panel, by what it exports.
 * @param {string} source
 * @param {{cellCount?: number}} [options]
 * @returns {Analysis}
 */
export function analyzeSource(source, options = {}) {
  return sourceKind(source) === "flow" ? analyzeFlow(source, options) : analyzeReadout(source);
}

/** A panel is read exactly like a readout. */
export const analyzePanel = analyzeReadout;

/**
 * Best-effort: point a readout error at the line holding the offending value.
 * @param {string} source
 * @param {string} code
 */
function lineOfCode(source, code) {
  const detail = code.split(":").slice(1).join(":");
  if (!detail) return null;
  let index = source.indexOf(`"${detail}"`);
  if (index < 0) index = source.search(new RegExp(`\\b${detail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`));
  return index < 0 ? null : source.slice(0, index).split("\n").length;
}

/** @type {Record<string, string>} */
const CODE_MESSAGES = {
  over_budget: "the graph costs more per frame than the device allows",
  window_pool_exhausted: "the windows add up to more than the device's 128-float pool",
  unknown_colour: "the device's LED palette is red, green, blue, white and off",
  invalid_window: "a window must be 1 to 128 frames",
  invalid_debounce_ms: "a debounce time must be 0 to 65535 ms",
  package_too_large: "the package exceeds the device's 8192-byte limit (4096 before firmware v1.19.0)",
  invalid_id: "the app id must be lowercase letters, digits and _, starting with a letter, at most 15 characters",
  reserved_id: "that app id is reserved",
  invalid_version: "the version must be MAJOR.MINOR.PATCH",
  readout_source_not_allowed: "a readout may only poll read-only commands",
  unknown_source: "the section refers to a source that is not declared",
  missing_manifest_field: "a required app field is missing",
  invalid_oled_row: "the OLED has rows 0 to 3",
  invalid_oled_label: "an OLED label is at most 10 printable ASCII characters",
  invalid_oled_digits: "an OLED value shows 0 to 3 decimals",
  invalid_bar_range: "a bar's range must go from low to high",
  never_evaluated: "without read_matrix the device never wakes the graph for a frame, so it never runs",
  invalid_region_percent: "a percent bound is 0 to 100, first no larger than last",
  invalid_region_rel: "rel is 1 (rows), 2 (columns) or 3 (both), on a region op only",
  invalid_persist: "only a counter can persist",
  min_os_too_low: "the graph uses something older firmware lacks or would silently ignore",
  invalid_chart_points: "a chart keeps 10 to 600 polls of history",
  too_many_series: "a chart plots at most 4 series",
  panel_command_forbidden: "a panel may never send this command, whatever it declares",
  panel_command_unknown: "a panel may only send task/service/app start, stop and rate commands",
  panel_permission_missing: "the manifest does not declare the permission that unlocks this command",
  unknown_permission: "the permissions are task_control, service_control and app_control",
  unused_permission: "no action uses this permission; declare only what the panel needs",
  unused_action: "no table row or Run box triggers this action",
  unknown_action: "the section refers to an action that is not declared",
  invalid_arg_template: "an argument is a constant, $row.<field> or $input.<field> -- nothing is computed",
  unknown_input_field: "$input.<field> must name the action's own input field",
  nested_tabs: "a tab cannot hold another set of tabs",
  permissions_only_for_panel: "only a panel declares permissions",
};

/** @param {string} code */
export function describeCode(code) {
  const reason = code.split(":")[0];
  const explanation = CODE_MESSAGES[reason];
  return explanation ? `${code} -- ${explanation}` : code;
}
