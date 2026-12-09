// Provenance stamp for converter outputs. None of the three workflow
// dialects records which host or tool produced a file (meta carries only
// name/description/whenToUse/phases; Muse has no meta at all), so wfport
// stamps its own outputs with the converter version and the source/target
// dialects. `wfport verify` reads the stamp back and compares it against
// the running version, which is the consumer-facing compatibility answer:
// a file converted by a newer wfport than the one checking it may use
// output shapes this version does not know, and one converted by an older
// wfport predates fixes it could pick up by re-converting.

import { VERSION } from "./version.mjs";

/** @typedef {import("./route.mjs").Dialect} Dialect */

/**
 * @typedef {object} Provenance
 * @property {string} wfport - converter version that produced the file
 * @property {Dialect} from - source dialect
 * @property {Dialect} to - target dialect (the dialect of the stamped file)
 */

const STAMP_RE =
  /\/\/\s*wfport:converted-by\s+wfport@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s+from=(claude|muse|grok)\s+to=(claude|muse|grok)/;

/**
 * Render the stamp comment line for a conversion.
 * @param {Dialect} from
 * @param {Dialect} to
 * @returns {string}
 */
export function formatStamp(from, to) {
  return `// wfport:converted-by wfport@${VERSION} from=${from} to=${to}`;
}

/**
 * Read a wfport provenance stamp from a workflow file, if present.
 * Hand-authored files have none; only converter outputs are stamped.
 * @param {string} source
 * @returns {Provenance | null}
 */
export function parseStamp(source) {
  const m = STAMP_RE.exec(source);
  if (!m) return null;
  return {
    wfport: m[1],
    from: /** @type {Dialect} */ (m[2]),
    to: /** @type {Dialect} */ (m[3]),
  };
}

/**
 * Compare two semver-ish versions numerically (prerelease suffix ignored).
 * @param {string} a
 * @param {string} b
 * @returns {number} -1 if a < b, 0 if equal, 1 if a > b
 */
export function compareVersions(a, b) {
  const parts = (/** @type {string} */ v) =>
    v
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
