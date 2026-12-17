// @ts-check
/**
 * The pc -> source line map: what `compileSource` returns as `debug.lines`,
 * which NH IDE and `nhos simulate` use to show a fault's pc as app.nhs:line.
 * Never inside the package: the .nha has an 8 KB limit and a published
 * version's bytes are fixed.
 *
 * Saved, a map is (makeLineMap; lineMapFor checks it belongs to the bytes):
 *   { "nhmap": 1, "app": "<id>", "version": "<x.y.z>", "source": "app.nhs",
 *     "sha256": "<hex of the .nha bytes it belongs to>",
 *     "lines": [[pc, line, col], ...] }
 *
 * Pure (no I/O), like the rest of lib/.
 */

export const LINE_MAP_FORMAT = 1;

/**
 * Where `pc` came from: the last entry at or before it. Null with no map, a
 * pc before the first entry, or a pc that is not a number.
 * @param {readonly (readonly [number, number, number])[]|null|undefined} lines ascending pc
 * @param {number|null|undefined} pc
 * @returns {{line: number, col: number}|null}
 */
export function sourcePosition(lines, pc) {
  if (!lines || !lines.length || typeof pc !== "number" || !Number.isFinite(pc) || pc < 0) return null;
  let lo = 0;
  let hi = lines.length - 1;
  if (pc < lines[0][0]) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid][0] <= pc) lo = mid;
    else hi = mid - 1;
  }
  return { line: lines[lo][1], col: lines[lo][2] };
}

/**
 * The map file for one compiled package.
 * @param {{id: string, version: string, source: string, sha256: string, lines: [number, number, number][]}} parts
 */
export function makeLineMap({ id, version, source, sha256, lines }) {
  return { nhmap: LINE_MAP_FORMAT, app: id, version, source, sha256, lines };
}

/**
 * A map file's lines when it belongs to the package with `sha256`, else null
 * (a stale map points at the wrong lines, which is worse than none).
 * @param {unknown} doc
 * @param {string} sha256
 * @returns {[number, number, number][]|null}
 */
export function lineMapFor(doc, sha256) {
  if (!doc || typeof doc !== "object") return null;
  const map = /** @type {Record<string, unknown>} */ (doc);
  if (map.nhmap !== LINE_MAP_FORMAT || typeof map.sha256 !== "string" || map.sha256.toLowerCase() !== sha256.toLowerCase()) return null;
  if (!Array.isArray(map.lines)) return null;
  return /** @type {[number, number, number][]} */ (map.lines.filter((entry) => Array.isArray(entry) && entry.length === 3 && entry.every(Number.isFinite)));
}

/**
 * "app.nhs:12:5" for a pc, or "pc 123" when the map does not cover it.
 * @param {string} source
 * @param {readonly (readonly [number, number, number])[]|null|undefined} lines
 * @param {number|null|undefined} pc
 */
export function formatPc(source, lines, pc) {
  const at = sourcePosition(lines, pc);
  if (at) return `${source}:${at.line}${at.col ? `:${at.col}` : ""}`;
  return typeof pc === "number" && Number.isFinite(pc) ? `pc ${pc}` : "pc ?";
}
