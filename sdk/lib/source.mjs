// @ts-check
/**
 * app.nhs, the one source format, and the way in from the formats it
 * replaced: an app.ts flow, a readout.json / panel.json, and the meta.json
 * beside either. The App Library's `nhos migrate` and NH IDE's stored drafts
 * both go through `legacyToNhs`, so a converted app builds to the same bytes.
 *
 * Pure (no I/O), like the rest of lib/.
 */

import { LIBRARY_KEYS, LOCALISED_KEYS, readSource } from "./compile.mjs";

/** The one source file name an app directory holds, and the extension. */
export const SOURCE_FILE = "app.nhs";
export const SOURCE_EXT = ".nhs";
/** What a source builds to. */
export const PACKAGE_FILE = "app.nha";
export const PACKAGE_EXT = ".nha";

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WIDTH = 100;

/** @param {string} key */
const formatKey = (key) => (IDENT_RE.test(key) ? key : JSON.stringify(key));

/**
 * A JSON value as an .nhs literal: keys unquoted where they can be, short
 * arrays and objects on one line, the rest one item per line.
 * @param {unknown} value
 * @param {string} [indent]
 * @returns {string}
 */
export function formatLiteral(value, indent = "") {
  const inline = formatInline(value);
  if (inline.length + indent.length <= WIDTH || value === null || typeof value !== "object") return inline;
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    return `[\n${value.map((item) => `${inner}${formatLiteral(item, inner)},`).join("\n")}\n${indent}]`;
  }
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value));
  return `{\n${entries.map(([key, item]) => `${inner}${formatKey(key)}: ${formatLiteral(item, inner)},`).join("\n")}\n${indent}}`;
}

/** @param {unknown} value @returns {string} */
function formatInline(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(formatInline).join(", ")}]`;
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value));
  if (entries.length === 0) return "{}";
  return `{ ${entries.map(([key, item]) => `${formatKey(key)}: ${formatInline(item)}`).join(", ")} }`;
}

/**
 * The manifest a converted app carries: the package's own fields, with the
 * catalog fields of a meta.json folded in (a per-locale name/summary replaces
 * the plain text, whose "en" it must repeat, so the package does not change).
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>|null|undefined} meta
 */
export function mergeMeta(manifest, meta) {
  const out = { ...manifest };
  if (!meta) return out;
  for (const key of LOCALISED_KEYS) {
    const value = meta[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "object") {
      const own = out[key] ?? out.id;
      if (value.en !== undefined && value.en !== own) {
        throw new Error(`meta.json ${key}.en ${JSON.stringify(value.en)} differs from the manifest's ${JSON.stringify(own)}; make them equal first`);
      }
      // en first: it is the text the device shows.
      out[key] = Object.fromEntries([["en", own], ...Object.entries(value).filter(([locale]) => locale !== "en")]);
    } else if (value !== out[key]) {
      throw new Error(`meta.json ${key} ${JSON.stringify(value)} differs from the manifest's ${JSON.stringify(out[key])}; make them equal first`);
    }
  }
  for (const key of LIBRARY_KEYS) if (meta[key] !== undefined) out[key] = meta[key];
  return out;
}

/** @param {Record<string, any>} manifest */
const manifestBlock = (manifest) => `export const manifest = ${formatLiteral(manifest)};`;

/**
 * Where `export const manifest = {...}` (with an optional `as const` and `;`)
 * sits in a flow source, by offset; null when it is not there.
 * @param {string} text
 */
function manifestSpan(text) {
  const head = /^[ \t]*export\s+const\s+manifest\s*(?::[^=]*)?=\s*/m.exec(text);
  if (!head) return null;
  let i = head.index + head[0].length;
  if (text[i] !== "{") return null;
  let depth = 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\"" || ch === "'" || ch === "`") {
      for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === "\\") i += 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) return null;
      i += 1;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return null;
  const tail = /^\s*(?:as\s+const\s*)?;?/.exec(text.slice(i + 1));
  return { start: head.index, end: i + 1 + (tail ? tail[0].length : 0) };
}

/**
 * Whether a stored source is in a format app.nhs replaced: a readout/panel
 * JSON document, or a flow still carrying the app.ts reference line.
 * @param {string} text
 */
export function isLegacySource(text) {
  const trimmed = text.trimStart();
  return trimmed.startsWith("{") || /^\/\/\/\s*<reference\b/m.test(text);
}

/**
 * Convert an old source to app.nhs.
 *
 * - `json`: a readout.json / panel.json document (text or parsed);
 * - `ts`: an app.ts flow; its reference line and `as const` go, and the rest
 *   of the text (comments, layout) is kept;
 * - `meta`: the meta.json beside either, folded into the manifest.
 *
 * @param {{ts?: string, json?: string|Record<string, any>, meta?: Record<string, any>|null}} legacy
 * @returns {string}
 */
export function legacyToNhs({ ts, json, meta }) {
  if (json !== undefined) {
    const doc = typeof json === "string" ? JSON.parse(json) : json;
    const kind = doc?.kind;
    if (kind !== "readout" && kind !== "panel") throw new Error("not a readout or panel document");
    const manifest = mergeMeta(doc.manifest ?? {}, meta);
    return `${manifestBlock(manifest)}\n\nexport const ${kind} = ${formatLiteral(doc[kind] ?? {})};\n`;
  }
  if (ts === undefined) throw new Error("nothing to convert");
  let text = ts.replace(/^\/\/\/\s*<reference\b[^\n]*\n(?:[ \t]*\n)?/m, "");
  const span = manifestSpan(text);
  if (span && (meta || /as\s+const/.test(text.slice(span.start, span.end)))) {
    const { manifest } = readSource(text);
    text = `${text.slice(0, span.start)}${manifestBlock(mergeMeta(manifest, meta))}${text.slice(span.end)}`;
  }
  return text;
}
