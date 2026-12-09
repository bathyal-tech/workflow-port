// Claude Workflow -> Muse Workflow converter (codemod + gap report).
//
// Source dialect (Claude Workflow tool):
//   export const meta = { name, description, whenToUse, phases }
//   top-level await; globals agent(prompt, opts), parallel(thunks),
//   phase(title), log(msg), args. Custom opts.agentType names a file under
//   .claude/agents/<name>.md. Schemas are named consts, passed by reference.
//
// Target dialect (Muse Workflow tool, V1 script body):
//   top-level await; bare globals agent, parallel, phase, log, pipeline,
//   args, budget — no wrapper function, no export, no host object.
//   agent({ input, agentType, model, effort, schema, label }) (positional
//   agent(prompt, opts) also works), parallel([requestObjects]).
//   The runner wraps the script as a function body, so any export fails
//   the preflight while a top-level return is legal (it lands inside the
//   runner's wrapper).
//   Inline schemas may only use the keys
//   type, enum, required, properties, items (<=4 KiB, depth <=16, <=16
//   entries). Custom agentTypes do not exist: the catalogue is
//   general-purpose | workflow-subagent, so a custom type is rewritten to
//   general-purpose and reported. When the agent file exists, the role
//   prompt points at it (the child reads the full file fresh at dispatch,
//   keeping it the single source); otherwise a short fallback role is
//   used and the gap report asks for a hand refinement.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatStamp } from "./stamp.mjs";

/**
 * A single item needing human review in the conversion report.
 * @typedef {object} Gap
 * @property {string} kind
 * @property {number} line
 * @property {string} detail
 *
 * @typedef {object} SchemaInfo
 * @property {string} name
 * @property {number} line
 * @property {string[]} issues
 *
 * @typedef {object} AgentCallSite
 * @property {number} start
 * @property {number} openIdx
 * @property {number} closeIdx
 * @property {number} line
 *
 * @typedef {object} AgentTypeReport
 * @property {string} value
 * @property {string} muse
 * @property {string | null} agentFile
 * @property {boolean | null} agentFileExists
 * @property {string[] | null} tools
 * @property {string | null} [model]
 * @property {string} action
 *
 * @typedef {object} ConvertReport
 * @property {string} input
 * @property {string | null} metaName
 * @property {number} agentCallSites
 * @property {number} parallelCallSites
 * @property {AgentTypeReport[]} agentTypes
 * @property {SchemaInfo[]} schemas
 * @property {string[]} banned
 * @property {PreserveEntry[]} preserved
 * @property {Gap[]} gaps
 */

export const MUSE_AGENT_TYPES = new Set(["general-purpose", "workflow-subagent"]);
export const SCHEMA_KEYWORDS_OK = new Set(["type", "enum", "required", "properties", "items"]);
// NOTE: "description" and "title" are checked separately (string-valued only):
// `title: { type: "string" }` is a data field name, not a schema keyword.
export const SCHEMA_KEYWORDS_BAD = [
  "additionalProperties",
  "$ref",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "default",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "examples",
  "$schema",
];

// Short role prompts prepended when a Claude-only agentType is mapped to
// general-purpose. Defaults refined from the toil-block port; unknown custom
// types get a generic mechanical-runner prompt (refine by inlining the
// .claude/agents/<name>.md file).
export const MUSE_KNOWN_ROLES = {
  "tl-runner":
    "You are a mechanical runner for the toil-block workflow. Do the bounded shell and file work in your brief step by step with the tools you have, and report facts as structured data. Change nothing you were not asked to change.",
  "tl-select":
    "You are the toil-block selector. Run the selection walk in your brief and return the pick as structured data. Change nothing on the board or in the tree.",
  "tl-fix":
    "You are the toil-block fixer. First a reproduction test watched red on the unfixed code, then the fix, to one PR. Never merge.",
  "tl-reflect":
    "You are the toil-block reflector. At most one small fix to this loop's own files; anything bigger is a sentence in the report.",
  "tl-reporter":
    "You are the toil-block reporter. Write the run record with the manifest commands you are given, verbatim.",
  "readonly-reviewer":
    "You are a read-only reviewer. Read the diff and surrounding code, then report findings. Edit nothing and run no commands.",
};

/**
 * Role prompt for a custom agent type: a known short prompt, else a generic
 * mechanical-runner prompt carrying the type name.
 * @param {string} name
 * @returns {string}
 */
/**
 * Tools that provably only read (never modify the tree, run commands, or
 * spawn subagents). An agent file whose `tools:` frontmatter lists only
 * these is read-only; anything else (Write, Edit, Bash, Task, unknown)
 * keeps the permissive "all" mode.
 */
export const AGENT_READ_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "notebookread",
  "webfetch",
  "websearch",
]);

/**
 * Read the `tools:` frontmatter list from an agent file
 * (`<agentsDir>/<agentType>.md`). Returns null when the file is missing,
 * unreadable, or names no tools.
 * @param {string | null | undefined} agentsDir
 * @param {string} agentType
 * @returns {string[] | null}
 */
/**
 * Frontmatter text of an agent file, or null when missing/unreadable.
 * @param {string | null | undefined} agentsDir
 * @param {string} agentType
 * @returns {string | null}
 */
export function readAgentFrontmatter(agentsDir, agentType) {
  if (!agentsDir) return null;
  const file = join(agentsDir, `${agentType}.md`);
  if (!existsSync(file)) return null;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const fm = /^---\s*\n([\s\S]*?)\n---/.exec(text);
  return fm ? fm[1] : null;
}

/**
 * Claude model tiers -> Muse models (maintainer mapping, 2026-11-15).
 * Muse model ids are versioned; rev this table as the Muse catalogue revs.
 */
export const MUSE_MODEL_FOR_CLAUDE = {
  opus: "muse-wonder-1.0",
  sonnet: "muse-spark-1.3",
  haiku: "muse-ember-1.0",
};

/**
 * Map a Claude model pin to its Muse model: a bare tier ("opus"), a full
 * Claude id containing a tier ("claude-opus-4-1"), or an existing Muse id
 * (passed through). Returns null when nothing is recognizable.
 * @param {unknown} model
 * @returns {string | null}
 */
export function museModelForClaude(model) {
  if (typeof model !== "string" || !model) return null;
  const table = /** @type {Record<string, string>} */ (MUSE_MODEL_FOR_CLAUDE);
  if (table[model]) return table[model];
  if (model.startsWith("muse-")) return model;
  for (const tier of Object.keys(table)) {
    if (model.toLowerCase().includes(tier)) return table[tier] ?? null;
  }
  return null;
}

/**
 * The `model:` frontmatter of an agent file, mapped to a Muse model.
 * @param {string | null | undefined} agentsDir
 * @param {string} agentType
 * @returns {string | null}
 */
export function readAgentModel(agentsDir, agentType) {
  const fm = readAgentFrontmatter(agentsDir, agentType);
  if (!fm) return null;
  const line = fm.split("\n").find((l) => /^\s*model\s*:/i.test(l));
  if (!line) return null;
  const raw = line
    .slice(line.indexOf(":") + 1)
    .trim()
    .replace(/^["']|["']$/g, "");
  return museModelForClaude(raw);
}

/**
 * Read the `tools:` frontmatter list from an agent file
 * (`<agentsDir>/<agentType>.md`). Returns null when the file is missing,
 * unreadable, or names no tools.
 * @param {string | null | undefined} agentsDir
 * @param {string} agentType
 * @returns {string[] | null}
 */
export function readAgentTools(agentsDir, agentType) {
  const fm = readAgentFrontmatter(agentsDir, agentType);
  if (!fm) return null;
  const line = fm.split("\n").find((l) => /^\s*tools\s*:/i.test(l));
  if (!line) return null;
  const tools = line
    .slice(line.indexOf(":") + 1)
    .split(/[,\s]+/)
    .map((t) => t.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  return tools.length ? tools : null;
}

/**
 * True when a tools list grants only read tools — a physical restriction
 * in Claude (the agent file) that no Muse prompt can reproduce.
 * @param {string[] | null} tools
 * @returns {boolean}
 */
export function isReadOnlyTools(tools) {
  return !!tools && tools.length > 0 && tools.every((t) => AGENT_READ_TOOLS.has(t.toLowerCase()));
}

/**
 * Role prompt for a custom agent type: a known short prompt, else a generic
 * mechanical-runner prompt carrying the type name.
 * @param {string} name
 * @returns {string}
 */
export function museRoleFor(name) {
  const known = /** @type {Record<string, string>} */ (MUSE_KNOWN_ROLES)[name];
  if (known) return known;
  return (
    `You are a ${name} agent. Follow the brief step by step with the tools ` +
    `you have, and report facts as structured data. Change nothing you were not asked to change.`
  );
}

/**
 * Role prompt pointing the child at its agent file, which stays the
 * single source: the child reads the full file fresh at dispatch.
 * @param {string} file
 * @returns {string}
 */
export function museAgentFileRole(file, summary = "") {
  // Pointer plus the source-derived summary only — wfport converts role
  // text, it does not author new role prose.
  const base = `Read ${file} first and follow it where it does not conflict with this brief.`;
  return summary ? `${base} ${summary}` : base;
}

/**
 * Emit the injected runtime helpers (role map, envelope unwrap, dispatch
 * choke point) for the given custom agent types. Types with a known agent
 * file get a pointer role (see museAgentFileRole); the rest get the
 * short fallback role from museRoleFor.
 * @param {string[]} customTypes
 * @param {Record<string, string>} [agentFiles] agent type -> agent file path
 * @param {Record<string, string>} [modelForType] agent type -> Muse model (from agent-file pins)
 * @param {Record<string, string>} [roleNotes] agent type -> extra instruction appended to its role
 * @param {string[]} [readonlyTypes] types whose read-only cap is gated at dispatch
 * @returns {string}
 */
export function museHelpers(
  customTypes,
  agentFiles = {},
  modelForType = {},
  roleNotes = {},
  readonlyTypes = [],
) {
  const entries = customTypes.map((t) => {
    const file = agentFiles[t];
    let role = file ? museAgentFileRole(file, museRoleFor(t)) : museRoleFor(t);
    const note = roleNotes[t];
    if (note) role = `${role} ${note}`;
    return `  ${JSON.stringify(t)}: ${JSON.stringify(role)},`;
  });
  const modelEntries = Object.entries(modelForType).map(
    ([t, m]) => `  ${JSON.stringify(t)}: ${JSON.stringify(m)},`,
  );
  return [
    "// wfport:begin-helpers (converter-injected Muse shims — deleted on conversion back to Claude)",
    "// Muse port: agent resolves to an envelope { ref, data, ... } —",
    "// museResult unwraps to data, mapping errors/stalls (error_kind) to null",
    "// so callers hit the resume path instead of operating on empty values.",
    "// museDispatchArgs maps Claude-only agentTypes to general-purpose with the",
    "// role prompt prepended, maps Claude model pins to Muse models",
    "// (MUSE_MODEL_FOR_CLAUDE; per-type pins from agent files in",
    "// MUSE_MODEL_FOR_TYPE), and sanitizes schemas via museSchema. Central",
    "// choke point so dynamic option flows (spec.agentType, options.runnerType)",
    "// are covered too.",
    "const MUSE_ROLE_FOR = {",
    ...entries,
    "};",
    "// Claude model tiers -> Muse models (maintainer mapping, 2026-11-15).",
    `const MUSE_MODEL_FOR_CLAUDE = ${JSON.stringify(MUSE_MODEL_FOR_CLAUDE)};`,
    "const MUSE_MODEL_FOR_TYPE = {",
    ...modelEntries,
    "};",
    "const museModelFor = (m) => {",
    '  if (typeof m !== "string" || !m) return null;',
    "  if (MUSE_MODEL_FOR_CLAUDE[m]) return MUSE_MODEL_FOR_CLAUDE[m];",
    '  if (m.startsWith("muse-")) return m;',
    '  const tier = m.toLowerCase().includes("opus")',
    '    ? "opus"',
    '    : m.toLowerCase().includes("sonnet")',
    '      ? "sonnet"',
    '      : m.toLowerCase().includes("haiku")',
    '        ? "haiku"',
    "        : null;",
    "  return tier ? MUSE_MODEL_FOR_CLAUDE[tier] : null;",
    "};",
    "// museSchema rebuilds a schema from only the keys the Muse runner",
    "// accepts (type/enum/required/properties/items), at any depth. It runs",
    "// at dispatch, so schemas assembled dynamically (spec.schema, spread",
    "// fragments) are clean too — static stripping cannot see those, and a",
    "// surviving description makes the runner reject the call. Field names",
    "// under properties are data and are kept; their subschemas recurse.",
    "const museSchema = (s) => {",
    '  if (!s || typeof s !== "object" || Array.isArray(s)) return s;',
    "  const out = {};",
    "  for (const [k, v] of Object.entries(s)) {",
    '    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {',
    "      out.properties = Object.fromEntries(",
    "        Object.entries(v).map(([field, sub]) => [field, museSchema(sub)]),",
    "      );",
    '    } else if (k === "items") {',
    "      out.items = museSchema(v);",
    '    } else if (k === "type" || k === "enum" || k === "required") {',
    "      out[k] = v;",
    "    }",
    "  }",
    "  return out;",
    "};",
    "// museClassifyStatus derives the Muse terminal status from the values",
    "// being returned: needs-fix only when a returned outcome reports",
    "// needs-fix/abort/error/failed, else ok. Null/undefined optional",
    "// outcomes and falsy primitives are ignored. Arrays and top-level",
    "// result objects are inspected one level deep.",
    "const museClassifyStatus = (values) => {",
    "  const bad = (v) => {",
    "    if (v === null || v === undefined) return false;",
    "    if (Array.isArray(v)) return v.some(bad);",
    '    if (typeof v === "object")',
    '      return v.status === "needs-fix" || v.status === "abort" || v.status === "error" || v.status === "failed";',
    "    return false;",
    "  };",
    '  return values.some(bad) ? "needs-fix" : "ok";',
    "};",
    "const museResult = (res) => {",
    "  if (res === null || res === undefined) return null;",
    '  if (typeof res === "object" && res.error_kind) return null;',
    '  if (typeof res === "object" && "data" in res) return res.data ?? null;',
    "  return res;",
    "};",
    `const MUSE_READONLY_TYPES = ${JSON.stringify(readonlyTypes)};`,
    "const museDispatchArgs = (input, opts) => {",
    '  const t = opts && typeof opts.agentType === "string" ? opts.agentType : "";',
    "  const role = MUSE_ROLE_FOR[t];",
    "  if (MUSE_READONLY_TYPES.includes(t)) {",
    '    const allowed = typeof args !== "undefined" && args != null && args.allowUnenforcedReadonly === true;',
    '    const strict = typeof args !== "undefined" && args != null && args.strictReadonlyGate === true;',
    "    if (!allowed && strict) {",
    "      throw new Error(`wfport: ${t} is read-only in Claude (agent-file tools), but Muse general-purpose is not tool-restricted — refusing to dispatch it unenforced (args.strictReadonlyGate). Pass args.allowUnenforcedReadonly = true to run it prompt-only anyway, or keep this leg on a host that enforces the cap.`);",
    "    }",
    "    if (!allowed) {",
    "      log(`wfport: ${t} is read-only in Claude but prompt-only in Muse (not tool-restricted) — dispatching unenforced. Pass args.allowUnenforcedReadonly = true to silence this, or args.strictReadonlyGate = true to refuse such dispatches.`);",
    "    }",
    "  }",
    '  if (t && !role && t !== "general-purpose" && t !== "workflow-subagent") {',
    '    log(`museDispatchArgs: unknown agentType "${t}" — dispatching as general-purpose with no role prompt. Add it to MUSE_ROLE_FOR or fix the call site.`);',
    "  }",
    "  const out = { ...(opts || {}) };",
    '  if (t !== "general-purpose" && t !== "workflow-subagent") out.agentType = "general-purpose";',
    '  if ("model" in out) {',
    "    const mappedModel = museModelFor(out.model);",
    "    if (mappedModel) out.model = mappedModel;",
    "    else delete out.model;",
    "  } else if (MUSE_MODEL_FOR_TYPE[t]) {",
    "    out.model = MUSE_MODEL_FOR_TYPE[t];",
    "  }",
    '  if ("schema" in out) out.schema = museSchema(out.schema);',
    "  out.input = role ? `${role}\\n\\n${input}` : input;",
    "  return out;",
    "};",
    "// wfport:end-helpers",
  ].join("\n");
}

// A single JS string literal: double, single, or template (with ${}
// interpolation but no nesting — enough for schema description values).
const JS_STRING_ATOM =
  "\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|`(?:\\\\.|\\$\\{[^{}]*\\}|[^`\\\\])*`";

/**
 * When `source[slash]` is a `/` in code position, decide whether it opens
 * a regex literal and, when it does, return the index just past its flags.
 * The previous-significant-character heuristic separates `return /re/`
 * from `a / b`: only an operator, opener, comma, semicolon, keyword, or
 * start-of-input can precede a regex. Returns -1 when the slash is
 * division, a comment, or an unterminated pattern.
 * @param {string} source
 * @param {number} slash
 * @returns {number}
 */
export function regexLiteralEnd(source, slash) {
  const next = source[slash + 1] ?? "";
  if (next === "/" || next === "*" || next === "=") return -1;
  let j = slash - 1;
  while (j >= 0 && /\s/.test(source[j] ?? "")) j -= 1;
  const prev = j < 0 ? "" : (source[j] ?? "");
  const afterOpener = prev === "" || "([{,=:!&|?;".includes(prev);
  const afterOperator = "+-~^%*<>".includes(prev);
  let afterKeyword = false;
  if (!afterOpener && !afterOperator && /[$\w]/.test(prev)) {
    const m =
      /(?:^|[^\w$])(return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield)\s*$/.exec(
        source.slice(Math.max(0, j - 12), j + 1),
      );
    afterKeyword = !!m;
  }
  if (!afterOpener && !afterOperator && !afterKeyword) return -1;
  let k = slash + 1;
  let inClass = false;
  while (k < source.length) {
    const d = source[k];
    if (d === "\\") {
      k += 2;
      continue;
    }
    if (d === "\n") return -1;
    if (d === "[") inClass = true;
    else if (d === "]") inClass = false;
    else if (d === "/" && !inClass) {
      k += 1;
      while (k < source.length && /[a-z]/.test(source[k] ?? "")) k += 1;
      return k;
    }
    k += 1;
  }
  return -1;
}

/**
 * Source with comments blanked and string/template raw text blanked
 * (delimiters, newlines, and ${...} interpolation contents kept), so
 * code scans skip comment-text and string-text mentions. Regex literals
 * are blanked as a unit so a quote inside `/…/` never opens a phantom
 * string downstream.
 * @param {string} source
 * @returns {string}
 */
export function codeOnly(source) {
  const out = source.split("");
  let state = "code"; // code | sq | dq | tmpl | line | block
  const tmplStack = [];
  let depth = 0;
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1] ?? "";
    if (state === "line") {
      if (c === "\n") state = "code";
      else out[i] = " ";
      i += 1;
      continue;
    }
    if (state === "block") {
      if (c === "*" && n === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        state = "code";
        i += 2;
      } else {
        if (c !== "\n") out[i] = " ";
        i += 1;
      }
      continue;
    }
    if (state === "sq" || state === "dq") {
      const q = state === "sq" ? "'" : '"';
      if (c === "\\") {
        if (source[i + 1] !== "\n") out[i + 1] = " ";
        out[i] = " ";
        i += 2;
        continue;
      }
      if (c === q) {
        state = "code";
        i += 1;
        continue;
      }
      if (c !== "\n") out[i] = " ";
      i += 1;
      continue;
    }
    if (state === "tmpl") {
      if (c === "\\") {
        if (source[i + 1] !== "\n") out[i + 1] = " ";
        out[i] = " ";
        i += 2;
        continue;
      }
      if (c === "`") {
        state = "code";
        i += 1;
        continue;
      }
      if (c === "$" && n === "{") {
        tmplStack.push(depth);
        state = "code";
        depth += 1;
        i += 2;
        continue;
      }
      if (c !== "\n") out[i] = " ";
      i += 1;
      continue;
    }
    // code
    if (c === "/" && n === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      state = "line";
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      state = "block";
      i += 2;
      continue;
    }
    if (c === "/") {
      // A regex literal blanks as one unit; division falls through.
      const rend = regexLiteralEnd(source, i);
      if (rend > 0) {
        for (let k = i; k < rend; k += 1) {
          if (source[k] !== "\n") out[k] = " ";
        }
        i = rend;
        continue;
      }
    }
    if (c === "'") {
      state = "sq";
      i += 1;
      continue;
    }
    if (c === '"') {
      state = "dq";
      i += 1;
      continue;
    }
    if (c === "`") {
      state = "tmpl";
      i += 1;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth += 1;
    if (c === "}" || c === "]" || c === ")") {
      if (c === "}" && tmplStack.length && depth === tmplStack[tmplStack.length - 1] + 1) {
        depth -= 1;
        tmplStack.pop();
        state = "tmpl";
        i += 1;
        continue;
      }
      depth -= 1;
    }
    i += 1;
  }
  return out.join("");
}

/**
 * Blank helper-function bodies so top-level checks ignore helper-scoped
 * code: a `return` inside `function pickBest` is a helper early return,
 * not the workflow result. Mirrors the helper-excluding check in
 * src/grok.mjs (same declaration patterns). Length and newlines are
 * preserved so indices, line numbers, and `^` anchors keep working.
 * @param {string} source
 * @param {string} masked codeOnly(source)
 * @returns {string}
 */
export function maskHelperBodies(source, masked) {
  /** @type {{ start: number, end: number }[]} */
  const ranges = [];
  const seen = new Set();
  const patterns = [
    /(^|[^\w$])async\s+function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /(^|[^\w$])function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /const\s+([A-Za-z_$][\w$]*)\s*=\s*async\s*\(/g,
    /const\s+([A-Za-z_$][\w$]*)\s*=\s*\(/g,
    /const\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\s*=>/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(source)) !== null) {
      const name = m[2] ?? m[1];
      if (!name || seen.has(name)) continue;
      if (masked[m.index] === " ") continue;
      const parenOpen = source.indexOf("(", m.index);
      if (parenOpen < 0) continue;
      const parenClose = matchDelim(source, parenOpen, "(", ")");
      if (parenClose < 0) continue;
      const after = source.slice(parenClose + 1).trimStart();
      let end = -1;
      if (after.startsWith("{")) {
        const bOpen = source.indexOf("{", parenClose);
        const bClose = matchDelim(source, bOpen, "{", "}");
        if (bClose < 0) continue;
        end = bClose;
      } else if (after.startsWith("=>")) {
        const arrowAt = parenClose + 1 + source.slice(parenClose + 1).indexOf("=>") + 2;
        const bodyAt = arrowAt + source.slice(arrowAt).search(/\S/);
        if (source[bodyAt] !== "{") continue;
        const bClose = matchDelim(source, bodyAt, "{", "}");
        if (bClose < 0) continue;
        end = bClose;
      } else {
        continue;
      }
      const lineStart = source.lastIndexOf("\n", m.index - 1) + 1;
      seen.add(name);
      ranges.push({ start: lineStart, end });
    }
  }
  if (!ranges.length) return masked;
  return masked
    .split("")
    .map((ch, idx) =>
      ch !== "\n" && ranges.some((r) => idx >= r.start && idx <= r.end) ? " " : ch,
    )
    .join("");
}

/**
 * Remove Muse-rejected constraint keys (minimum, anyOf, format, ...)
 * at any depth of a schema literal. Values go whole — balanced, so a
 * nested `anyOf: [{...}, {...}]` never leaves a stump. A rejected name
 * used as a field name inside `properties:` (`pattern: { type:
 * "string" }`) is a field definition, not a constraint, and is kept.
 * Matches are located on the codeOnly mask so string and comment text
 * that merely mentions a key is never touched.
 * @param {string} text
 * @returns {{ text: string, removed: number }}
 */
function removeRejectedSchemaKeys(text) {
  const masked = codeOnly(text);
  /** @type {{ start: number, end: number }[]} */
  const spans = [];
  /** @type {{ fields: boolean, lastKey: string | null }[]} */
  const stack = [];
  const keyRe = /"?([A-Za-z_$][\w$]*|\$ref)"?\s*:/y;
  /** @param {number} from @returns {number} index just past the value at `from` */
  const valueEnd = (from) => {
    const ch = masked[from] ?? "";
    if (ch === "{") return matchDelim(text, from, "{", "}") + 1;
    if (ch === "[") return matchDelim(text, from, "[", "]") + 1;
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = from + 1;
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === ch) return j + 1;
        j += 1;
      }
      return j;
    }
    let depth = 0;
    let j = from;
    while (j < masked.length) {
      const d = masked[j] ?? "";
      if (d === "(" || d === "[" || d === "{") depth += 1;
      else if (d === ")" || d === "]" || d === "}") {
        if (depth === 0) return j;
        depth -= 1;
      } else if (d === "," && depth === 0) return j;
      j += 1;
    }
    return j;
  };
  let i = 0;
  while (i < masked.length) {
    const c = masked[i] ?? "";
    if (c === "{") {
      const parent = stack[stack.length - 1];
      stack.push({ fields: parent?.lastKey === "properties", lastKey: null });
      i += 1;
      continue;
    }
    if (c === "}") {
      stack.pop();
      i += 1;
      continue;
    }
    const frame = stack[stack.length - 1];
    if (!frame || !/[A-Za-z$"]/.test(c)) {
      i += 1;
      continue;
    }
    let p = i - 1;
    while (p >= 0 && /\s/.test(masked[p] ?? "")) p -= 1;
    if (p >= 0 && masked[p] !== "{" && masked[p] !== ",") {
      i += 1;
      continue;
    }
    keyRe.lastIndex = i;
    const km = keyRe.exec(masked);
    if (!km) {
      i += 1;
      continue;
    }
    const key = km[1] ?? "";
    frame.lastKey = key;
    let vs = i + km[0].length;
    while (vs < masked.length && /\s/.test(masked[vs] ?? "")) vs += 1;
    if (!SCHEMA_KEYWORDS_BAD.includes(key) || (frame.fields && masked[vs] === "{")) {
      i = vs;
      continue;
    }
    const ve = valueEnd(vs);
    let start = i;
    let end = ve;
    let j = end;
    while (j < masked.length && /\s/.test(masked[j] ?? "")) j += 1;
    if (masked[j] === ",") end = j + 1;
    else if (p >= 0 && masked[p] === ",") start = p;
    spans.push({ start, end });
    i = ve;
  }
  let out = text;
  for (let s = spans.length - 1; s >= 0; s -= 1) {
    const span = /** @type {{ start: number, end: number }} */ (spans[s]);
    out = out.slice(0, span.start) + out.slice(span.end);
  }
  return { text: out, removed: spans.length };
}

/**
 * Banned schema keys used as real schema keywords in one literal. A
 * rejected name directly under `properties:` whose value is a schema
 * object is a field name (data), not a keyword, and is exempt — mirroring
 * removeRejectedSchemaKeys so checking and stripping agree. `description`
 * / `title` only count when string-valued, matching the stripper
 * (`title: { type: "string" }` is a data field name).
 * @param {string} literal
 * @returns {string[]} banned key names in first-seen order
 */
export function findRejectedSchemaKeys(literal) {
  const masked = codeOnly(literal);
  /** @type {string[]} */
  const found = [];
  /** @type {{ fields: boolean, lastKey: string | null }[]} */
  const stack = [];
  const keyRe = /"?([A-Za-z_$][\w$]*|\$ref)"?\s*:/y;
  let i = 0;
  while (i < masked.length) {
    const c = masked[i] ?? "";
    if (c === "{") {
      const parent = stack[stack.length - 1];
      stack.push({ fields: parent?.lastKey === "properties", lastKey: null });
      i += 1;
      continue;
    }
    if (c === "}") {
      stack.pop();
      i += 1;
      continue;
    }
    const frame = stack[stack.length - 1];
    if (!frame || !/[A-Za-z$"]/.test(c)) {
      i += 1;
      continue;
    }
    let p = i - 1;
    while (p >= 0 && /\s/.test(masked[p] ?? "")) p -= 1;
    if (p >= 0 && masked[p] !== "{" && masked[p] !== ",") {
      i += 1;
      continue;
    }
    keyRe.lastIndex = i;
    const km = keyRe.exec(masked);
    if (!km) {
      i += 1;
      continue;
    }
    const key = km[1] ?? "";
    frame.lastKey = key;
    let vs = i + km[0].length;
    while (vs < masked.length && /\s/.test(masked[vs] ?? "")) vs += 1;
    if (frame.fields && masked[vs] === "{") {
      i = vs;
      continue;
    }
    if (key === "description" || key === "title") {
      const vc = masked[vs] ?? "";
      if (vc === '"' || vc === "'" || vc === "`") found.push(key);
    } else if (SCHEMA_KEYWORDS_BAD.includes(key)) {
      found.push(key);
    }
    i = vs;
  }
  return [...new Set(found)];
}

/**
 * Spans of object-valued `notes:` keys that are genuine schema keywords.
 * A `notes:` directly under `properties:` is a field definition (data,
 * kept) — mirroring removeRejectedSchemaKeys and
 * collectPreservedSchemaKeys so stripping and preserving agree.
 * @param {string} text
 * @param {string} masked codeOnly mask of `text`
 * @returns {{ start: number, end: number }[]}
 */
function genuineNotesSpans(text, masked) {
  /** @type {{ start: number, end: number }[]} */
  const spans = [];
  /** @type {{ fields: boolean, lastKey: string | null }[]} */
  const stack = [];
  const keyRe = /"?([A-Za-z_$][\w$]*|\$ref)"?\s*:/y;
  let i = 0;
  while (i < masked.length) {
    const c = masked[i] ?? "";
    if (c === "{") {
      const parent = stack[stack.length - 1];
      stack.push({ fields: parent?.lastKey === "properties", lastKey: null });
      i += 1;
      continue;
    }
    if (c === "}") {
      stack.pop();
      i += 1;
      continue;
    }
    const frame = stack[stack.length - 1];
    if (!frame || !/[A-Za-z$"]/.test(c)) {
      i += 1;
      continue;
    }
    let p = i - 1;
    while (p >= 0 && /\s/.test(masked[p] ?? "")) p -= 1;
    if (p >= 0 && masked[p] !== "{" && masked[p] !== ",") {
      i += 1;
      continue;
    }
    keyRe.lastIndex = i;
    const km = keyRe.exec(masked);
    if (!km) {
      i += 1;
      continue;
    }
    const key = km[1] ?? "";
    frame.lastKey = key;
    let vs = i + km[0].length;
    while (vs < masked.length && /\s/.test(masked[vs] ?? "")) vs += 1;
    if (key !== "notes" || frame.fields || masked[vs] !== "{") {
      i = vs;
      continue;
    }
    const ve = matchDelim(text, vs, "{", "}") + 1;
    const start = i;
    let end = ve;
    let j = end;
    while (j < masked.length && /\s/.test(masked[j] ?? "")) j += 1;
    if (masked[j] === ",") end = j + 1;
    spans.push({ start, end });
    i = ve;
  }
  return spans;
}

/**
 * Remove Muse-rejected keys from one schema-like object literal:
 * string-valued `description`/`title` keys and object-valued `notes` keys.
 * Property-name shapes (`title: { type: "string" }`, `notes` field
 * definitions under `properties:`) and runtime `notes: <expr>` are kept.
 * @param {string} literal
 * @returns {{ text: string, removed: { description: number, title: number, notes: number, constraints: number } }}
 */
export function stripSchemaProps(literal) {
  /** @type {{ description: number, title: number, notes: number, constraints: number }} */
  const removed = { description: 0, title: 0, notes: 0, constraints: 0 };
  let text = literal;
  const strVal = `(?:${JS_STRING_ATOM})(?:\\s*\\+\\s*(?:${JS_STRING_ATOM}))*`;
  /** @type {{ re: RegExp, key: "description" | "title" }[]} */
  const jobs = [
    { re: new RegExp(`([,{]\\s*)description\\s*:\\s*${strVal}\\s*,?`, "g"), key: "description" },
    { re: new RegExp(`([,{]\\s*)title\\s*:\\s*(?:${JS_STRING_ATOM})\\s*,?`, "g"), key: "title" },
  ];
  // Each match is located on the codeOnly mask (1:1 with the text, string
  // and comment contents blanked), so `description:` text inside a string
  // literal — e.g. an enum value like "a, description: 'x'" — never
  // matches; only real code keys are spliced from the original text.
  for (const { re, key } of jobs) {
    const masked = codeOnly(text);
    /** @type {{ start: number, end: number }[]} */
    const spans = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      const prefix = m[1] ?? "";
      spans.push({ start: m.index + prefix.length, end: m.index + m[0].length });
    }
    for (let s = spans.length - 1; s >= 0; s -= 1) {
      const span = /** @type {{ start: number, end: number }} */ (spans[s]);
      text = text.slice(0, span.start) + text.slice(span.end);
      removed[key] += 1;
    }
  }
  // Object-valued `notes` keys are genuine schema keywords only outside
  // `properties:` — a field named `notes` is data and stays, so `required`
  // keeps pointing at a defined property.
  for (const span of genuineNotesSpans(text, codeOnly(text)).reverse()) {
    text = text.slice(0, span.start) + text.slice(span.end);
    removed.notes += 1;
  }
  const rejected = removeRejectedSchemaKeys(text);
  text = rejected.text;
  removed.constraints = rejected.removed;
  return { text, removed };
}

/**
 * Find schema-like const object literals (contain a `type: "<string>"` key),
 * excluding `meta`. Covers *_SCHEMA consts and fragments like
 * INHERITED_PROPERTY that spread into schemas.
 * @param {string} code
 * @returns {{ name: string, openIdx: number, closeIdx: number }[]}
 */
export function collectSchemaConsts(code) {
  /** @type {{ name: string, openIdx: number, closeIdx: number }[]} */
  const out = [];
  const re = /const\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m[1] === "meta") continue;
    const openIdx = code.indexOf("{", m.index);
    const closeIdx = matchDelim(code, openIdx, "{", "}");
    if (closeIdx < 0) continue;
    const literal = code.slice(openIdx, closeIdx + 1);
    if (/(^|[^\w$])type\s*:\s*['"`]/.test(literal)) out.push({ name: m[1], openIdx, closeIdx });
  }
  return out;
}

/**
 * Collect custom (non-Muse) agentType string literals anywhere in code,
 * plus dynamic (non-string) agentType expressions. String/comment-text
 * mentions are excluded via codeOnly.
 * @param {string} source
 * @returns {{ literals: { value: string, line: number }[], dynamics: { expr: string, line: number }[] }}
 */
export function collectAgentTypes(source) {
  const masked = codeOnly(source);
  /** @type {{ value: string, line: number }[]} */
  const literals = [];
  /** @type {{ expr: string, line: number }[]} */
  const dynamics = [];
  const litRe = /agentType\s*:\s*(['"])([^'"]+)\1/g;
  let m;
  while ((m = litRe.exec(source)) !== null) {
    if (masked[m.index] === " ") continue;
    literals.push({ value: m[2], line: lineOf(source, m.index) });
  }
  const dynRe = /agentType\s*:\s*(?![`'"])([A-Za-z_$][\w$.]*)/g;
  while ((m = dynRe.exec(source)) !== null) {
    if (masked[m.index] === " ") continue;
    dynamics.push({ expr: m[1], line: lineOf(source, m.index) });
  }
  return { literals, dynamics };
}

// Find the index of the close char matching source[openIdx], skipping
// strings, template literals (with ${} nesting), and comments.
/**
 * @param {string} source
 * @param {number} openIdx
 * @param {string} open
 * @param {string} close
 * @returns {number} index of the match, or -1
 */
export function matchDelim(source, openIdx, open, close) {
  let depth = 0;
  let i = openIdx;
  let state = "code"; // code | sq | dq | tmpl | line | block
  const tmplStack = [];
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1] ?? "";
    if (state === "line") {
      if (c === "\n") state = "code";
      i += 1;
      continue;
    }
    if (state === "block") {
      if (c === "*" && n === "/") {
        state = "code";
        i += 2;
      } else i += 1;
      continue;
    }
    if (state === "sq" || state === "dq") {
      const q = state === "sq" ? "'" : '"';
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === q) state = "code";
      i += 1;
      continue;
    }
    if (state === "tmpl") {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        state = "code";
        i += 1;
        continue;
      }
      if (c === "$" && n === "{") {
        tmplStack.push(depth);
        state = "code";
        depth += 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    // code
    if (c === "/" && n === "/") {
      state = "line";
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      state = "block";
      i += 2;
      continue;
    }
    if (c === "/") {
      // Skip a regex literal as one unit so a quote inside `/…/` never
      // opens a phantom string; division falls through.
      const rend = regexLiteralEnd(source, i);
      if (rend > 0) {
        i = rend;
        continue;
      }
    }
    if (c === "'") {
      state = "sq";
      i += 1;
      continue;
    }
    if (c === '"') {
      state = "dq";
      i += 1;
      continue;
    }
    if (c === "`") {
      state = "tmpl";
      i += 1;
      continue;
    }
    if (c === "}" && tmplStack.length && depth === tmplStack[tmplStack.length - 1] + 1) {
      depth -= 1;
      tmplStack.pop();
      state = "tmpl";
      i += 1;
      continue;
    }
    if (c === open) depth += 1;
    if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

// Split a call's argument text on top-level commas.
/**
 * @param {string} text
 * @returns {string[]}
 */
export function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let state = "code"; // code | sq | dq | tmpl | line | block
  const tmplStack = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1] ?? "";
    if (state === "line") {
      if (c === "\n") state = "code";
      continue;
    }
    if (state === "block") {
      if (c === "*" && n === "/") {
        state = "code";
        i += 1;
      }
      continue;
    }
    if (state === "sq" || state === "dq") {
      const q = state === "sq" ? "'" : '"';
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === q) state = "code";
      continue;
    }
    if (state === "tmpl") {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === "`") {
        state = "code";
        continue;
      }
      if (c === "$" && n === "{") {
        tmplStack.push(depth);
        state = "code";
        depth += 1;
        i += 1;
      }
      continue;
    }
    if (c === "/") {
      // Skip a regex literal so a comma or quote inside `/…/` neither
      // splits nor opens a phantom string; division falls through.
      const rend = regexLiteralEnd(text, i);
      if (rend > 0) {
        i = rend - 1;
        continue;
      }
    }
    if (c === "/" && n === "/") {
      state = "line";
      continue;
    }
    if (c === "/" && n === "*") {
      state = "block";
      i += 1;
      continue;
    }
    if (c === "/") {
      // A regex literal cannot hold a top-level comma — skip one so a
      // `/,/` inside never splits the list.
      const rend = regexLiteralEnd(text, i);
      if (rend > 0) {
        i = rend - 1;
        continue;
      }
    }
    if (c === "'") {
      state = "sq";
      continue;
    }
    if (c === '"') {
      state = "dq";
      continue;
    }
    if (c === "`") {
      state = "tmpl";
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      if (tmplStack.length && depth === tmplStack[tmplStack.length - 1]) {
        tmplStack.pop();
        state = "tmpl";
      }
      continue;
    }
    if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * @param {string} source
 * @param {number} idx
 * @returns {number}
 */
export function lineOf(source, idx) {
  return source.slice(0, idx).split("\n").length;
}

// Split a { input: EXPR, ...rest } request object. Returns null when the
// text is not an object literal or the object has no input field.
/**
 * @param {string} obj
 * @returns {{ prompt: string, rest: string } | null}
 */
export function splitRequestObject(obj) {
  const trimmed = obj.trimStart();
  if (!trimmed.startsWith("{")) return null;
  const openIdx = obj.indexOf("{");
  const closeIdx = matchDelim(obj, openIdx, "{", "}");
  if (closeIdx < 0) return null;
  const parts = splitTopLevel(obj.slice(openIdx + 1, closeIdx));
  const at = parts.findIndex((p) => /^input\s*:/.test(p));
  if (at < 0) return null;
  const prompt = parts[at].slice(parts[at].indexOf(":") + 1).trim();
  const rest = parts.filter((_, i) => i !== at).join(", ");
  return { prompt, rest };
}

// Rewrite one agent(prompt[, opts]) call to the V1 body shape, routing the
// dispatch through the choke points: museDispatchArgs (agentType/model
// mapping) + museResult (envelope unwrap). The agentType is passed through
// untouched here: the injected choke point maps custom types to
// general-purpose at runtime (so dynamic flows like spec.agentType are
// covered too), and agentTypes are reported globally.
/**
 * @param {string} inner
 * @param {Gap[]} gaps
 * @param {number} line
 * @returns {{ code: string }}
 */
function convertAgentCall(inner, gaps, line) {
  const args = splitTopLevel(inner);
  const prompt = args[0] ?? "";
  const opts = args[1];
  if (!opts) return { code: `agent(museDispatchArgs(${prompt}, {})).then(museResult)` };
  if (!opts.startsWith("{")) {
    gaps.push({
      kind: "dynamic-options",
      line,
      detail: `options from ${opts.slice(0, 60)} — mapped via museDispatchArgs; verify agentType/schema by hand`,
    });
    return { code: `agent(museDispatchArgs(${prompt}, { ...${opts} })).then(museResult)` };
  }
  const closeIdx = matchDelim(opts, 0, "{", "}");
  const body = opts.slice(1, closeIdx).trim();
  return {
    code:
      `agent(museDispatchArgs(${prompt}${body ? `, { ${body} }` : `, {}`}))` + `.then(museResult)`,
  };
}

/**
 * One schema key a target dialect cannot express, recorded for round-trip
 * restore in a wfport:preserve block.
 * @typedef {object} PreserveEntry
 * @property {string} kind
 * @property {string} schema
 * @property {(string | number)[]} path
 * @property {string} key
 * @property {string} valueSrc
 */

/** Schema keys Muse rejects that Claude/Grok can express again. */
const PRESERVE_SCHEMA_KEYS = new Set(["description", "title", "notes", ...SCHEMA_KEYWORDS_BAD]);

/**
 * End index (exclusive) of the value starting at `from` in `code`, using
 * the codeOnly mask so strings/comments never confuse the depth scan.
 * @param {string} code
 * @param {string} masked
 * @param {number} from
 * @returns {number}
 */
function schemaValueEnd(code, masked, from) {
  const ch = masked[from] ?? "";
  if (ch === "{") return matchDelim(code, from, "{", "}") + 1;
  if (ch === "[") return matchDelim(code, from, "[", "]") + 1;
  if (ch === '"' || ch === "'" || ch === "`") {
    const close = masked.indexOf(ch, from + 1);
    return close < 0 ? code.length : close + 1;
  }
  let depth = 0;
  let i = from;
  while (i < masked.length) {
    const c = masked[i] ?? "";
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return i;
      depth -= 1;
    } else if (c === "," && depth === 0) return i;
    i += 1;
  }
  return i;
}

/**
 * Entries of the object literal whose `{` is at `openIdx`: key plus the
 * value's span in `code`. Returns [] for a non-object or unbalanced text.
 * @param {string} code
 * @param {number} openIdx
 * @returns {{ key: string, valueStart: number, valueEnd: number }[]}
 */
export function parseSchemaEntries(code, openIdx) {
  if (code[openIdx] !== "{") return [];
  const closeIdx = matchDelim(code, openIdx, "{", "}");
  if (closeIdx < 0) return [];
  const masked = codeOnly(code);
  /** @type {{ key: string, valueStart: number, valueEnd: number }[]} */
  const out = [];
  let i = openIdx + 1;
  while (i < closeIdx) {
    while (i < closeIdx && /[\s,]/.test(masked[i] ?? "")) i += 1;
    if (i >= closeIdx) break;
    let key = "";
    if (masked[i] === '"' || masked[i] === "'") {
      const q = masked[i];
      const end = masked.indexOf(q ?? "", i + 1);
      if (end < 0 || end > closeIdx) break;
      key = code.slice(i + 1, end);
      i = end + 1;
    } else {
      const km = /^[A-Za-z_$][\w$]*/.exec(masked.slice(i, closeIdx));
      if (!km) break;
      key = km[0];
      i += km[0].length;
    }
    while (i < closeIdx && /\s/.test(masked[i] ?? "")) i += 1;
    if (masked[i] !== ":") break;
    i += 1;
    while (i < closeIdx && /\s/.test(masked[i] ?? "")) i += 1;
    const valueStart = i;
    const valueEnd = schemaValueEnd(code, masked, i);
    out.push({ key, valueStart, valueEnd });
    i = valueEnd;
  }
  return out;
}

/**
 * Element spans of the array literal whose `[` is at `openIdx`.
 * @param {string} code
 * @param {number} openIdx
 * @returns {{ start: number, end: number }[]}
 */
export function parseSchemaElements(code, openIdx) {
  if (code[openIdx] !== "[") return [];
  const closeIdx = matchDelim(code, openIdx, "[", "]");
  if (closeIdx < 0) return [];
  const masked = codeOnly(code);
  /** @type {{ start: number, end: number }[]} */
  const out = [];
  let i = openIdx + 1;
  while (i < closeIdx) {
    while (i < closeIdx && /[\s,]/.test(masked[i] ?? "")) i += 1;
    if (i >= closeIdx) break;
    const end = schemaValueEnd(code, masked, i);
    out.push({ start: i, end });
    i = end;
  }
  return out;
}

/**
 * Collect the schema keys stripping will remove from one literal, with
 * their property paths, so they can be recorded and later restored.
 * Entries under `properties:` are field definitions, not keywords — a
 * field *named* `pattern` or `description` is data and is descended into,
 * never recorded itself.
 * @param {string} literal
 * @param {string} schema
 * @returns {PreserveEntry[]}
 */
function collectPreservedSchemaKeys(literal, schema) {
  /** @type {PreserveEntry[]} */
  const out = [];
  /**
   * @param {number} start
   * @param {(string | number)[]} path
   * @param {boolean} inProperties
   */
  const visit = (start, path, inProperties) => {
    const ch = literal[start];
    if (ch === "[") {
      parseSchemaElements(literal, start).forEach((el, idx) =>
        visit(el.start, [...path, idx], false),
      );
      return;
    }
    if (ch !== "{") return;
    for (const e of parseSchemaEntries(literal, start)) {
      const valueSrc = literal.slice(e.valueStart, e.valueEnd).trim();
      if (inProperties) {
        visit(e.valueStart, [...path, e.key], false);
        continue;
      }
      if (PRESERVE_SCHEMA_KEYS.has(e.key)) {
        // Mirror what stripSchemaProps actually removes: description/title
        // only when string-valued, notes only when object-valued.
        const stringValued =
          valueSrc.startsWith('"') || valueSrc.startsWith("'") || valueSrc.startsWith("`");
        if ((e.key === "description" || e.key === "title") && !stringValued) {
          visit(e.valueStart, [...path, e.key], false);
          continue;
        }
        if (e.key === "notes" && !valueSrc.startsWith("{")) {
          visit(e.valueStart, [...path, e.key], false);
          continue;
        }
        out.push({ kind: "schema-key", schema, path, key: e.key, valueSrc });
        continue;
      }
      visit(e.valueStart, [...path, e.key], e.key === "properties");
    }
  };
  visit(0, [], false);
  return out;
}

/**
 * Render recorded entries as a wfport:preserve comment block. Comments are
 * data in every dialect — runners ignore them, converters read them back.
 * @param {PreserveEntry[]} entries
 * @returns {string}
 */
function preserveBlock(entries) {
  if (!entries.length) return "";
  const lines = [
    "// wfport:preserve-v1 begin",
    "// Schema keys the Muse spec cannot express, recorded by workflow-port",
    "// so a conversion back to Claude/Grok restores them. Data only — the",
    "// runner ignores comments. Edit the schema, not this block; a stale",
    "// entry is reported and dropped on the way back.",
    ...entries.map((e) => `// wfport:preserve ${JSON.stringify(e)}`),
    "// wfport:preserve-v1 end",
    "",
  ];
  return lines.join("\n");
}

/**
 * Parse a wfport:preserve block out of converted code, removing it.
 * @param {string} code
 * @returns {{ entries: PreserveEntry[], code: string, bad: number }}
 */
export function takePreserveBlock(code) {
  /** @type {PreserveEntry[]} */
  const entries = [];
  let bad = 0;
  const kept = [];
  for (const line of code.split("\n")) {
    if (/^\/\/ wfport:preserve-v1 (begin|end)\s*$/.test(line)) continue;
    const m = /^\/\/ wfport:preserve (\{.*\})\s*$/.exec(line);
    if (m) {
      try {
        const parsed = JSON.parse(m[1] ?? "");
        if (parsed && parsed.kind === "schema-key" && typeof parsed.schema === "string") {
          entries.push(parsed);
        } else bad += 1;
      } catch {
        bad += 1;
      }
      continue;
    }
    kept.push(line);
  }
  return { entries, code: kept.join("\n"), bad };
}

/**
 * Schema object literals passed inline at agent() call sites
 * (`agent(prompt, { ..., schema: {...} })`, the Muse request-object form
 * `agent({ input, ..., schema: {...} })`, and the rewritten
 * `agent(museDispatchArgs(prompt, {...}))` form). A `schema:` value that
 * is an identifier (a named const, handled separately) or a dynamic
 * expression is not an inline literal and is skipped.
 * @param {string} code
 * @returns {{ openIdx: number, closeIdx: number, line: number }[]}
 */
function collectInlineSchemas(code) {
  const masked = codeOnly(code);
  /** @type {{ openIdx: number, closeIdx: number, line: number }[]} */
  const out = [];
  const agentRe = /(?<![\w$.])agent\s*\(/g;
  let am;
  while ((am = agentRe.exec(code)) !== null) {
    if (masked[am.index] === " ") continue;
    const openIdx = code.indexOf("(", am.index);
    const closeIdx = matchDelim(code, openIdx, "(", ")");
    if (closeIdx < 0) continue;
    const inner = code.slice(openIdx + 1, closeIdx);
    const args = splitTopLevel(inner);
    let optsText = null;
    if (args.length >= 2) {
      optsText = args[1] ?? null;
    } else if (args.length === 1) {
      const first = (args[0] ?? "").trim();
      if (first.startsWith("{")) {
        optsText = first;
      } else {
        const dm = /^\s*museDispatchArgs\s*\(/.exec(first);
        if (dm) {
          const dOpen = first.indexOf("(");
          const dClose = matchDelim(first, dOpen, "(", ")");
          if (dClose > 0) {
            const dArgs = splitTopLevel(first.slice(dOpen + 1, dClose));
            if (dArgs.length >= 2) optsText = dArgs[1] ?? null;
          }
        }
      }
    }
    if (!optsText || !optsText.trimStart().startsWith("{")) continue;
    const rel = inner.lastIndexOf(optsText);
    if (rel < 0) continue;
    const absOptsOpen = openIdx + 1 + rel + (optsText.length - optsText.trimStart().length);
    if (code[absOptsOpen] !== "{") continue;
    const optsClose = matchDelim(code, absOptsOpen, "{", "}");
    if (optsClose < 0) continue;
    // Top-level `schema:` key of the opts object (depth 1), so a nested
    // `schema:` inside another option is never mistaken for the schema.
    let depth = 0;
    let found = -1;
    for (let i = absOptsOpen + 1; i < optsClose; i += 1) {
      const c = masked[i] ?? "";
      if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") depth -= 1;
      else if (depth === 0 && /[A-Za-z$"]/.test(c)) {
        const rest = masked.slice(i, optsClose);
        const km = /^(?:"schema"|schema)\s*:/.exec(rest);
        if (km) {
          found = i;
          break;
        }
      }
    }
    if (found < 0) continue;
    const colon = code.indexOf(":", found);
    let vs = colon + 1;
    while (vs < code.length && /\s/.test(code[vs] ?? "")) vs += 1;
    if (code[vs] !== "{") continue;
    const end = matchDelim(code, vs, "{", "}");
    if (end < 0) continue;
    out.push({ openIdx: vs, closeIdx: end, line: lineOf(code, am.index) });
  }
  return out;
}

/**
 * Strip Muse-rejected keys from schema-like consts and from inline
 * `schema:` literals at agent() call sites, in place (right to left so
 * offsets stay valid), recording each removed key for round-trip restore.
 * Lines reported are source-relative: later splices never move an earlier
 * site's start.
 * @param {string} code
 * @param {Gap[]} gaps
 * @returns {{ code: string, preserved: PreserveEntry[] }}
 */
function stripSchemas(code, gaps) {
  const consts = collectSchemaConsts(code);
  const inlines = collectInlineSchemas(code);
  // One pass over every schema literal, right to left so earlier offsets
  // stay valid while splicing. Inline call-site schemas are named
  // "inline schema", matching the verifier's wording for the same literal.
  /** @type {{ name: string, openIdx: number, closeIdx: number, line: number }[]} */
  const targets = [
    ...consts.map((c) => ({
      name: c.name,
      openIdx: c.openIdx,
      closeIdx: c.closeIdx,
      line: lineOf(code, c.openIdx),
    })),
    ...inlines.map((s) => ({
      name: "inline schema",
      openIdx: s.openIdx,
      closeIdx: s.closeIdx,
      line: s.line,
    })),
  ].sort((a, b) => b.openIdx - a.openIdx);
  /** @type {PreserveEntry[]} */
  const preserved = [];
  for (let i = 0; i < targets.length; i += 1) {
    const c = /** @type {{ name: string, openIdx: number, closeIdx: number, line: number }} */ (
      targets[i]
    );
    const literal = code.slice(c.openIdx, c.closeIdx + 1);
    const entries = collectPreservedSchemaKeys(literal, c.name);
    preserved.unshift(...entries);
    // Two losses the aggregate schema gap would bury: conditional
    // requirements carried only by a description ("Required when status
    // is picked" — Muse schemas cannot express conditionals, and the
    // preserve block is comments the runner ignores, so nothing enforces
    // them), and rejected constraints (minimum/pattern/…) whose removal
    // silently weakens validation. Name each one.
    for (const e of entries) {
      const field = e.path.length ? e.path.join(".") : e.key;
      if (e.key === "description" && /^"?\s*required\s+(when|if|for)\b/i.test(e.valueSrc)) {
        gaps.push({
          kind: "conditional-required",
          line: lineOf(code, c.openIdx),
          detail: `${c.name}.${field}: ${e.valueSrc} — this conditional requirement lived only in the description, which Muse inline schemas cannot express; it is demoted to optional in the port. Compensate by hand: inline the requirement in the dispatch prompt, or promote the field to required with an empty-value convention for the other cases`,
        });
      } else if (SCHEMA_KEYWORDS_BAD.includes(e.key)) {
        gaps.push({
          kind: "schema-constraint",
          line: lineOf(code, c.openIdx),
          detail: `${c.name}.${field}: ${e.key} (${e.valueSrc}) is stripped for Muse — values the Claude schema rejected now pass and fail later, downstream. Add an explicit check where the value is consumed if that validation matters`,
        });
      }
    }
    const { text, removed } = stripSchemaProps(literal);
    const total = removed.description + removed.title + removed.notes + removed.constraints;
    if (total === 0) continue;
    code = code.slice(0, c.openIdx) + text + code.slice(c.closeIdx + 1);
    /** @type {string[]} */
    const parts = [];
    if (removed.description) parts.push(`${removed.description} description`);
    if (removed.title) parts.push(`${removed.title} title`);
    if (removed.notes) parts.push(`${removed.notes} notes`);
    if (removed.constraints) parts.push(`${removed.constraints} rejected constraint`);
    gaps.push({
      kind: "schema",
      line: lineOf(code, c.openIdx),
      detail: `${c.name}: removed ${parts.join(", ")} (Muse inline schemas reject them; recorded in the wfport:preserve block)`,
    });
  }
  return { code, preserved };
}

/**
 * Check *_SCHEMA consts and inline agent() `schema:` literals against the
 * Muse inline-schema subset. Names and lines come from the original
 * source; the checked literal is the stripped converted code, so removed
 * keys and post-strip size are what the runner will see.
 * `description`/`title` only count when string-valued — `title:
 * { type: "string" }` is a data field name.
 * @param {string} source
 * @param {string} strippedCode
 * @param {Gap[]} gaps
 * @returns {SchemaInfo[]}
 */
function analyzeSchemas(source, strippedCode, gaps) {
  /** @type {SchemaInfo[]} */
  const schemas = [];
  const re = /const\s+([A-Za-z_$][\w$]*(?:SCHEMA|Schema)[\w$]*)\s*=\s*\{/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const name = m[1];
    const line = lineOf(source, m.index);
    const nameRe = new RegExp(`const\\s+${name.replace(/\$/g, "\\$")}\\s*=\\s*\\{`);
    const hit = nameRe.exec(strippedCode);
    let literal = "";
    if (hit) {
      const openIdx = strippedCode.indexOf("{", hit.index);
      const closeIdx = matchDelim(strippedCode, openIdx, "{", "}");
      if (closeIdx > 0) literal = strippedCode.slice(openIdx, closeIdx + 1);
    }
    if (!literal) {
      const openIdx = source.indexOf("{", m.index);
      const closeIdx = matchDelim(source, openIdx, "{", "}");
      if (closeIdx > 0) literal = source.slice(openIdx, closeIdx + 1);
    }
    const issues = [];
    for (const kw of findRejectedSchemaKeys(literal)) {
      issues.push(`uses "${kw}", not allowed in Muse inline schemas`);
    }
    if (Buffer.byteLength(literal, "utf8") > 4096) issues.push("exceeds 4 KiB inline limit");
    schemas.push({ name, line, issues });
    for (const issue of issues) gaps.push({ kind: "schema", line, detail: `${name}: ${issue}` });
  }
  // Inline agent() schemas get the same subset check on the stripped
  // literal — including the 4 KiB size check, which stripping cannot fix
  // and which the verifier will reject. Positions are post-strip, so a
  // line may sit above its source line when keys were removed earlier.
  for (const s of collectInlineSchemas(strippedCode)) {
    const literal = strippedCode.slice(s.openIdx, s.closeIdx + 1);
    const line = lineOf(strippedCode, s.openIdx);
    /** @type {string[]} */
    const issues = [];
    for (const kw of findRejectedSchemaKeys(literal)) {
      issues.push(`uses "${kw}", not allowed in Muse inline schemas`);
    }
    if (Buffer.byteLength(literal, "utf8") > 4096) issues.push("exceeds 4 KiB inline limit");
    schemas.push({ name: "inline schema", line, issues });
    for (const issue of issues)
      gaps.push({ kind: "schema", line, detail: `inline schema: ${issue}` });
  }
  return schemas;
}

/**
 * Known Claude built-in tools with no Muse equivalent. In a tool
 * inventory they are dropped (with a gap): Muse children inherit the
 * full toolset, so leaving Claude allowlist names in place misleads
 * tool-gap reporting into comparing against names never held.
 */
export const CLAUDE_TOOLS_NO_MUSE = new Set([
  "Artifact",
  "Monitor",
  "Task",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
  "TaskOutput",
  "NotebookEdit",
  "Skill",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
]);

/** Claude tool names with a Muse equivalent, for tool inventories. */
export const CLAUDE_TO_MUSE_TOOL_NAMES = {
  Read: "muse.read_file",
  Write: "muse.write_file",
  Edit: "muse.edit_file",
  Bash: "muse.bash",
  shell: "muse.bash",
  Glob: "muse.search",
  Grep: "muse.search",
  TodoWrite: "muse.write_todos",
  WebFetch: "muse.web_fetch",
  WebSearch: "muse.web_search",
  NotebookRead: "muse.read_file",
};

/**
 * Map Claude tool names to Muse names where a whole string literal is a
 * tool-inventory entry (an array element or object value, e.g.
 * `AGENT_TOOLS = { runner: ["Read", "Bash"] }`). Muse children report
 * tools as muse.bash/muse.read_file/muse.search, so an inventory left in Claude
 * names makes tool-gap checks compare against names no child ever holds.
 * Prose strings that merely mention a tool are not entries and pass
 * through. `ToolSearch` and `mcp__*` entries have no Muse equivalent:
 * as array elements they are dropped (with a gap — keeping them would
 * make tool-gap checks chase tools no Muse child ever holds); as lone
 * object values they stay, with the same gap, since removing a value
 * would break the object.
 * @param {string} code
 * @param {Gap[]} gaps
 * @returns {string}
 */
function mapToolInventories(code, gaps) {
  // Spans of TOOLS-named const values: inside those, any single-token name
  // wfport cannot map (DesignSync, project-specific tools, …) is treated
  // as unmappable rather than copied through — copying it would claim a
  // Muse child holds a tool by that name.
  /** @type {{ start: number, end: number }[]} */
  const toolConstSpans = [];
  {
    const declRe = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*tools[\w$]*\s*=\s*/gi;
    let dm;
    while ((dm = declRe.exec(code)) !== null) {
      const openIdx = dm.index + dm[0].length;
      const ch = code[openIdx];
      if (ch !== "{" && ch !== "[") continue;
      const closeIdx = matchDelim(code, openIdx, ch, ch === "{" ? "}" : "]");
      if (closeIdx > openIdx) toolConstSpans.push({ start: openIdx, end: closeIdx });
    }
  }
  const re = /"([^"\n]*)"|'([^'\n]*)'/g;
  /** @type {{ start: number, end: number, muse: string, litStart: number, litEnd: number }[]} */
  const edits = [];
  /** @type {Map<string, number>} */
  const mapped = new Map();
  /** @type {Map<string, number>} */
  const unmappable = new Map();
  /** @type {{ litStart: number, litEnd: number }[]} */
  const drops = [];
  /** @type {RegExpExecArray | null} */
  let m;
  while ((m = re.exec(code)) !== null) {
    const name = m[1] ?? m[2] ?? "";
    const muse = /** @type {Record<string, string>} */ (CLAUDE_TO_MUSE_TOOL_NAMES)[name];
    const mIndex = m.index;
    const inToolsConst = toolConstSpans.some((s) => mIndex > s.start && mIndex < s.end);
    const isUnmappable =
      name === "ToolSearch" ||
      name.startsWith("mcp__") ||
      CLAUDE_TOOLS_NO_MUSE.has(name) ||
      (inToolsConst && /^[A-Za-z][\w-]*$/.test(name) && !name.startsWith("muse."));
    if (!muse && !isUnmappable) continue;
    let p = m.index - 1;
    while (p >= 0 && /\s/.test(code[p] ?? "")) p -= 1;
    let q = m.index + m[0].length;
    while (q < code.length && /\s/.test(code[q] ?? "")) q += 1;
    const prev = p >= 0 ? code[p] : "";
    const next = q < code.length ? code[q] : "";
    const isEntry = (prev === "[" || prev === "," || prev === ":") && ",]}".includes(next ?? "");
    if (!isEntry) continue;
    const line = lineOf(code, m.index);
    if (muse) {
      edits.push({
        start: m.index + 1,
        end: m.index + 1 + name.length,
        muse,
        litStart: m.index,
        litEnd: m.index + m[0].length,
      });
      if (!mapped.has(name)) mapped.set(name, line);
    } else {
      if (!unmappable.has(name)) unmappable.set(name, line);
      // Array elements are dropped with their comma (below); a lone object
      // value stays, since removing it would break the object.
      if (prev === "[" || prev === ",")
        drops.push({ litStart: m.index, litEnd: m.index + m[0].length });
    }
  }
  // Glob and Grep both map to "search": within one array, a second entry
  // landing on an already-emitted Muse name is dropped (with its comma),
  // so list consumers like recordToolGaps never see a duplicate.
  /** @type {{ start: number, end: number }[]} */
  const arraySpans = [];
  {
    const masked = codeOnly(code);
    const bracketRe = /\[/g;
    let bm;
    while ((bm = bracketRe.exec(masked)) !== null) {
      const close = matchDelim(code, bm.index, "[", "]");
      if (close > bm.index) arraySpans.push({ start: bm.index, end: close });
    }
  }
  /** @type {Set<string>} */
  const seenInArray = new Set();
  /** @type {{ start: number, end: number, muse: string | null }[]} */
  const ops = [];
  for (const e of edits) {
    const span = arraySpans
      .filter((s) => s.start < e.litStart && s.end >= e.litEnd)
      .sort((a, b) => b.start - a.start)[0];
    const key = span ? `${span.start}:${e.muse}` : null;
    if (key && seenInArray.has(key)) {
      let s = e.litStart;
      let en = e.litEnd;
      let p = s - 1;
      while (p >= 0 && /\s/.test(code[p] ?? "")) p -= 1;
      if (code[p] === ",") s = p;
      else {
        let q = en;
        while (q < code.length && /\s/.test(code[q] ?? "")) q += 1;
        if (code[q] === ",") en = q + 1;
      }
      ops.push({ start: s, end: en, muse: null });
      continue;
    }
    if (key) seenInArray.add(key);
    ops.push({ start: e.start, end: e.end, muse: e.muse });
  }
  for (const d of drops) {
    let s = d.litStart;
    let en = d.litEnd;
    let p = s - 1;
    while (p >= 0 && /\s/.test(code[p] ?? "")) p -= 1;
    if (code[p] === ",") s = p;
    else {
      let q = en;
      while (q < code.length && /\s/.test(code[q] ?? "")) q += 1;
      if (code[q] === ",") en = q + 1;
    }
    ops.push({ start: s, end: en, muse: null });
  }
  ops.sort((a, b) => b.start - a.start);
  for (const op of ops) {
    code = code.slice(0, op.start) + (op.muse ?? "") + code.slice(op.end);
  }
  if (mapped.size) {
    const pairs = [...mapped.keys()]
      .map((n) => `${n}->${/** @type {Record<string, string>} */ (CLAUDE_TO_MUSE_TOOL_NAMES)[n]}`)
      .join(", ");
    gaps.push({
      kind: "tool-names",
      line: [...mapped.values()][0] ?? 1,
      detail: `tool inventory names mapped to Muse equivalents (${pairs}) — ruling: these lists are the Claude agent files' carried requirements, not a claim about what a Muse child holds; Muse children inherit the full session toolset, so use the mapped list only to check required tools are available, never as a per-type allowlist`,
    });
  }
  for (const [name, line] of unmappable) {
    gaps.push({
      kind: "tool-names",
      line,
      detail: `${name} has no Muse equivalent — dropped from tool inventory arrays (kept only as a lone object value); Muse children never hold it, so tool-gap reporting must not chase it`,
    });
  }
  return code;
}

/**
 * Strip `export` from declarations other than meta. The Muse runner wraps
 * the script as a function body, where any export is a SyntaxError at
 * preflight ("Unexpected token 'export'") — so a Claude source exporting a
 * helper const or function must lose the keyword, keeping the local name.
 * `export { ... }` lists are dropped (the names are already local);
 * `export default <value>` keeps the value as a bare expression with a gap,
 * since the port has no module consumer for it. Matches are located on the
 * codeOnly mask so comment/string mentions are untouched.
 * @param {string} code
 * @param {Gap[]} gaps
 * @returns {string}
 */
function stripExports(code, gaps) {
  const masked = codeOnly(code);
  /** @type {{ start: number, end: number }[]} */
  const spans = [];
  const re = /\bexport\b/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const start = m.index;
    let i = start + "export".length;
    while (i < masked.length && /\s/.test(masked[i] ?? "")) i += 1;
    const rest = masked.slice(i);
    const line = lineOf(code, start);
    const decl = /^(const|let|var|function|class|async\s+function)\s+([A-Za-z_$][\w$]*)?/.exec(
      rest,
    );
    if (decl) {
      spans.push({ start, end: i });
      gaps.push({
        kind: "export",
        line,
        detail: `export stripped from ${decl[2] ?? decl[1]} — Muse wraps the script as a function body, where export is a SyntaxError`,
      });
      continue;
    }
    if (/^default\b/.test(rest)) {
      let j = i + "default".length;
      while (j < masked.length && /\s/.test(masked[j] ?? "")) j += 1;
      const named = /^(function|class|async\s+function)\s+([A-Za-z_$][\w$]*)/.exec(masked.slice(j));
      spans.push({ start, end: j });
      gaps.push({
        kind: "export",
        line,
        detail: named
          ? `export default stripped from ${named[2]} — kept as a local declaration in the Muse body`
          : "export default value kept as a bare expression — the Muse body has no module consumer; wire it up by hand if anything imported it",
      });
      continue;
    }
    if (rest.startsWith("{")) {
      const closeIdx = matchDelim(code, i, "{", "}");
      if (closeIdx < 0) continue;
      let end = closeIdx + 1;
      const tail = masked.slice(end);
      const from = /^\s*from\s*['"][^'"]*['"]\s*;?/.exec(tail);
      if (from) end += from[0].length;
      else if (masked[end] === ";") end += 1;
      spans.push({ start, end });
      gaps.push({
        kind: "export",
        line,
        detail: from
          ? "re-export dropped — imports/re-exports have no Muse body equivalent; inline the value by hand"
          : "export list dropped — the names stay local in the Muse body",
      });
      continue;
    }
    if (rest.startsWith("*")) {
      const semi = masked.indexOf(";", i);
      const end = semi >= 0 ? semi + 1 : i;
      spans.push({ start, end });
      gaps.push({
        kind: "export",
        line,
        detail:
          "export * dropped — imports/re-exports have no Muse body equivalent; inline the values by hand",
      });
    }
  }
  for (let s = spans.length - 1; s >= 0; s -= 1) {
    const span = /** @type {{ start: number, end: number }} */ (spans[s]);
    code = code.slice(0, span.start) + code.slice(span.end);
  }
  return code;
}

/**
 * Map Claude model pins in the text itself: `model: "<tier|claude-id>"`
 * option literals and string constants whose name says MODEL
 * (`const CITATION_AUDIT_MODEL = "sonnet"`). Runtime dispatch mapping alone
 * leaves the Claude tier sitting in the Muse file, where a reader (or a
 * later static check) sees a model the Muse catalogue does not have.
 * @param {string} code
 * @param {Gap[]} gaps
 * @returns {string}
 */
function mapModelText(code, gaps) {
  const masked = codeOnly(code);
  /** @type {{ start: number, end: number, muse: string }[]} */
  const edits = [];
  const optRe = /\bmodel\s*:\s*(["'])([^"']+)\1/g;
  let m;
  while ((m = optRe.exec(code)) !== null) {
    if (masked[m.index] === " ") continue;
    const muse = museModelForClaude(m[2]);
    if (!muse || muse === m[2]) continue;
    const start = m.index + m[0].indexOf(m[1] ?? '"') + 1;
    edits.push({ start, end: start + (m[2] ?? "").length, muse });
  }
  const constRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(["'])([^"']+)\2/g;
  while ((m = constRe.exec(code)) !== null) {
    if (masked[m.index] === " ") continue;
    if (!/model/i.test(m[1] ?? "")) continue;
    const muse = museModelForClaude(m[3]);
    if (!muse || muse === m[3]) continue;
    const start = m.index + m[0].indexOf(m[2] ?? '"', m[0].indexOf("=")) + 1;
    edits.push({ start, end: start + (m[3] ?? "").length, muse });
  }
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) code = code.slice(0, e.start) + e.muse + code.slice(e.end);
  if (edits.length) {
    gaps.push({
      kind: "model",
      line: 1,
      detail: `${edits.length} model pin(s) rewritten in the text to Muse models (opus->muse-wonder-1.0, sonnet->muse-spark-1.3, haiku->muse-ember-1.0)`,
    });
  }
  return code;
}

/**
 * Trim trailing spaces/tabs at line ends outside template literals
 * (template contents are string data and keep theirs). Converter output
 * should not trip the target project's formatter over whitespace it
 * carried in from the source.
 * @param {string} code
 * @returns {string}
 */
function trimTrailingWhitespace(code) {
  const out = code.split("");
  let state = "code"; // code | sq | dq | tmpl | line | block
  const tmplStack = [];
  let depth = 0;
  let i = 0;
  /** @param {number} at */
  const trimAt = (at) => {
    let j = at - 1;
    while (j >= 0 && (out[j] === " " || out[j] === "\t")) {
      out[j] = "";
      j -= 1;
    }
  };
  while (i < code.length) {
    const c = code[i];
    const n = code[i + 1] ?? "";
    if (c === "\n") {
      if (state !== "tmpl") trimAt(i);
      if (state === "line" || state === "sq" || state === "dq") state = "code";
      i += 1;
      continue;
    }
    if (state === "line") {
      i += 1;
      continue;
    }
    if (state === "block") {
      if (c === "*" && n === "/") state = "code";
      i += 1;
      continue;
    }
    if (state === "sq" || state === "dq") {
      const q = state === "sq" ? "'" : '"';
      if (c === "\\") i += 1;
      else if (c === q) state = "code";
      i += 1;
      continue;
    }
    if (state === "tmpl") {
      if (c === "\\") i += 1;
      else if (c === "`") state = "code";
      else if (c === "$" && n === "{") {
        tmplStack.push(depth);
        state = "code";
        depth += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === "/" && n === "/") {
      state = "line";
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      state = "block";
      i += 2;
      continue;
    }
    if (c === "'") state = "sq";
    else if (c === '"') state = "dq";
    else if (c === "`") state = "tmpl";
    else if (c === "{" || c === "[" || c === "(") depth += 1;
    else if (c === "}" || c === "]" || c === ")") {
      depth -= 1;
      if (c === "}" && tmplStack.length && depth === tmplStack[tmplStack.length - 1]) {
        tmplStack.pop();
        state = "tmpl";
      }
    }
    i += 1;
  }
  if (state !== "tmpl") trimAt(code.length);
  return out.join("");
}

/**
 * Extract a `// wfport:maintainer-notes begin … end` comment block, so it
 * can be re-emitted at a defined place in the output header (alongside
 * the wfport:preserve block) instead of wherever it sat in the source.
 * Maintainer fork notes live here; wfport carries them, never edits them.
 * @param {string} code
 * @returns {{ notes: string, code: string }}
 */
function takeMaintainerNotes(code) {
  const lines = code.split("\n");
  const begin = lines.findIndex((l) => /^\/\/ wfport:maintainer-notes begin\s*$/.test(l));
  if (begin < 0) return { notes: "", code };
  const end = lines.findIndex(
    (l, i) => i > begin && /^\/\/ wfport:maintainer-notes end\s*$/.test(l),
  );
  if (end < 0) return { notes: "", code };
  const notes = `${lines.slice(begin, end + 1).join("\n")}\n`;
  const rest = [...lines.slice(0, begin), ...lines.slice(end + 1)].join("\n");
  return { notes, code: rest };
}

// Convert Claude Workflow source to Muse Workflow source + gap report.
/**
 * @param {string} source
 * @param {{ inputName?: string, agentsDir?: string | null, codexReviewScript?: string | null }} [options]
 * @returns {{ code: string, report: ConvertReport }}
 */
export function convert(
  source,
  { inputName = "<input>", agentsDir = null, codexReviewScript = null } = {},
) {
  /** @type {Gap[]} */
  const gaps = [];
  let code = source;

  // meta: drop the export; the object stays as data (Muse takes the
  // workflow name/description at launch, not from an export). Matches in
  // comments or strings are not the meta export — codeOnly blanks those.
  const maskedForMeta = codeOnly(code);
  const metaMatch = /export\s+const\s+meta\s*=\s*\{/.exec(code);
  let metaName = null;
  if (metaMatch && maskedForMeta[metaMatch.index] !== " ") {
    // The match covers the whole `export <ws> const <ws> meta <ws> = <ws> {`
    // declarator, so slice by its length — a fixed prefix length corrupts
    // non-canonical whitespace. The trailing `{` is the meta object's brace.
    const openBrace = metaMatch.index + metaMatch[0].length - 1;
    // `name:` is read from the meta object's own top-level entries only, so
    // an unrelated `name:` in a later object literal is never stolen.
    const nameEntry = parseSchemaEntries(code, openBrace).find((e) => e.key === "name");
    const nameSrc = nameEntry ? code.slice(nameEntry.valueStart, nameEntry.valueEnd).trim() : "";
    const nameLit = /^(['"])([\s\S]*)\1$/.exec(nameSrc);
    metaName = nameLit ? nameLit[2] : null;
    if (metaName === null) {
      gaps.push({
        kind: "meta",
        line: 1,
        detail: "export const meta has no name — pass name/description at the Workflow launch",
      });
    }
    code =
      code.slice(0, metaMatch.index) +
      "const meta /* Muse: name/description move to the Workflow launch */ = {" +
      code.slice(openBrace + 1);
  } else {
    gaps.push({ kind: "meta", line: 1, detail: "no export const meta found" });
  }

  // Any other export is a preflight SyntaxError in the wrapped Muse body.
  code = stripExports(code, gaps);

  // Maintainer fork notes get a defined place in the output header.
  const maintainer = takeMaintainerNotes(code);
  code = maintainer.code;

  // A project may declare its Codex route in the source:
  // `// wfport:codex-route script-only` (or mcp-first). Only a declared
  // override rewrites prompts — wfport never assumes the session's gh
  // identity on its own (see the codex-mcp gap).
  const codexDirective = /\/\/\s*wfport:codex-route\s+(script-only|mcp-first)\b/.exec(source);
  const codexRoute = codexDirective ? codexDirective[1] : null;
  if (codexRoute === "script-only") {
    const script = codexReviewScript ?? "scripts/codex-review.ts";
    code = code
      .split("\n")
      .map((line) =>
        /^\s*\/\//.test(line)
          ? line
          : line.replaceAll("mcp__github__add_issue_comment", `bun ${script} request <pr>`),
      )
      .join("\n");
  }

  // agent(...) calls, rewritten right-to-left so offsets stay valid.
  // Matches inside comments or string/template text are skipped: the old
  // regex rewrote `` `await agent()` `` inside doc comments into garbage.
  /** @type {AgentCallSite[]} */
  const calls = [];
  const maskedForAgents = codeOnly(code);
  const agentRe = /(?<![\w$.])agent\s*\(/g;
  let am;
  while ((am = agentRe.exec(code)) !== null) {
    if (maskedForAgents[am.index] === " ") continue;
    const openIdx = code.indexOf("(", am.index);
    const closeIdx = matchDelim(code, openIdx, "(", ")");
    if (closeIdx < 0) continue;
    calls.push({ start: am.index, openIdx, closeIdx, line: lineOf(code, am.index) });
  }
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    const inner = code.slice(call.openIdx + 1, call.closeIdx);
    const { code: replacement } = convertAgentCall(inner, gaps, call.line);
    code = code.slice(0, call.start) + replacement + code.slice(call.closeIdx + 1);
  }

  // Bare orchestration globals (phase, log, parallel, pipeline) are already
  // the V1 body shape — they pass through untouched. (An earlier release
  // renamed them to host.* methods, which the runner does not provide.)

  // Strip Muse-rejected keys from schema-like consts, including helper
  // fragments (INHERITED_PROPERTY) that spread into schemas.
  const strippedSchemas = stripSchemas(code, gaps);
  code = strippedSchemas.code;

  // Tool inventories (AGENT_TOOLS-style name lists) become Muse tool names.
  code = mapToolInventories(code, gaps);

  // Model pins also map in the text (constants and option literals).
  code = mapModelText(code, gaps);

  // Custom agentTypes: every literal anywhere in code plus dynamic
  // expressions. The injected museDispatchArgs choke point maps them at
  // runtime, so per-literal static rewrites would lose the role prompt.
  const found = collectAgentTypes(code);
  const customTypes = [
    ...new Set(found.literals.filter((l) => !MUSE_AGENT_TYPES.has(l.value)).map((l) => l.value)),
  ].sort();
  /** @type {Record<string, string>} */
  const agentFiles = {};
  /** @type {Record<string, string>} */
  const modelForType = {};
  /** @type {Record<string, string>} */
  const roleNotes = {};
  /** @type {string[]} */
  const readonlyTypes = [];
  for (const t of customTypes) {
    if (agentsDir && existsSync(join(agentsDir, `${t}.md`))) {
      agentFiles[t] = join(agentsDir, `${t}.md`);
      const model = readAgentModel(agentsDir, t);
      if (model) modelForType[t] = model;
    }
    // Read-only roles keep the hand port's binds-exactly instruction: the
    // restriction is unenforced in Muse, and the prompt should say so
    // at the dispatch, not only in the report.
    if (isReadOnlyTools(readAgentTools(agentsDir, t))) {
      roleNotes[t] =
        "In this dialect that is an instruction, not a capability limit, and it binds exactly as if it were one.";
      readonlyTypes.push(t);
    }
  }
  for (const l of found.literals) {
    if (MUSE_AGENT_TYPES.has(l.value)) continue;
    const file = agentFiles[l.value];
    gaps.push({
      kind: "agentType",
      line: l.line,
      detail: file
        ? `${l.value} — mapped to general-purpose via museDispatchArgs; role prompt points at ${file} (child reads it fresh at dispatch)`
        : `${l.value} — mapped to general-purpose via museDispatchArgs; refine the role prompt by inlining .claude/agents/${l.value}.md`,
    });
    // A read-only tools list in the agent file is a physical restriction
    // in Claude; Muse general-purpose children get full tools, so the
    // inlined "edit nothing" role prompt is prompt-only and NOT enforced.
    const tools = readAgentTools(agentsDir, l.value);
    if (tools && isReadOnlyTools(tools)) {
      gaps.push({
        kind: "tool-restriction",
        line: l.line,
        detail:
          `${l.value}: agent file limits tools to ${tools.join(", ")} — Muse ` +
          `general-purpose has no tool restriction, so this becomes prompt-only and NOT enforced ` +
          `(the child can still edit, commit, and push). Dispatch of this type warns at ` +
          `runtime; args.strictReadonlyGate = true makes it refuse. Do not run read-only gates through this ` +
          `port: enforce it Muse-side (a per-call tools allowlist), or isolate the review leg ` +
          `in a disposable worktree without push credentials and abort if the tree or HEAD ` +
          `changes, or keep that leg on a host that enforces capability.`,
      });
    } else if (tools) {
      // Every agent-file tools list is a cap (and possibly a grant of MCP
      // tools), not just the read-only reviewer's. Muse general-purpose
      // inherits the full session toolset, so the cap is lost in both
      // directions: the child may hold tools the file forbids, and lacks
      // any mcp__* tools the file grants.
      const mcpTools = tools.filter((t) => t.startsWith("mcp__"));
      gaps.push({
        kind: "tool-restriction",
        line: l.line,
        detail:
          `${l.value}: agent file limits tools to ${tools.join(", ")} — Muse ` +
          `general-purpose inherits the full session toolset, so this cap is not enforced ` +
          `(prompt and agent-file text only)` +
          (mcpTools.length
            ? `; the file's MCP tools (${mcpTools.join(", ")}) are lost outright — Muse children have no MCP tools`
            : "") +
          `. Do not treat AGENT_TOOLS as an enforced allowlist for this type.`,
      });
    }
  }
  for (const d of found.dynamics) {
    gaps.push({
      kind: "agentType",
      line: d.line,
      detail: `dynamic agentType ${d.expr} — mapped at runtime via museDispatchArgs; verify the role prompt covers its values`,
    });
  }
  const agentTypeReport = customTypes.map((value) => {
    const tools = readAgentTools(agentsDir, value);
    const file = agentFiles[value];
    const base = file
      ? `mapped to general-purpose via museDispatchArgs; role prompt points at ${file} — child reads it fresh each dispatch`
      : "mapped to general-purpose via museDispatchArgs with a short role prompt — refine by inlining the agent file's prompt";
    return {
      value,
      muse: "general-purpose",
      agentFile: agentsDir ? join(agentsDir, `${value}.md`) : null,
      agentFileExists: agentsDir ? existsSync(join(agentsDir, `${value}.md`)) : null,
      tools,
      model: modelForType[value] ?? null,
      action: isReadOnlyTools(tools)
        ? `${base} — WARNING: the agent file's read-only tools restriction is lost (prompt-only, not enforced); see the tool-restriction gap`
        : base,
    };
  });

  // Every dispatch already routes through the choke points (mapping +
  // unwrap) — convertAgentCall emits that form directly.

  // Model pins map at runtime via MUSE_MODEL_FOR_CLAUDE in the dispatch
  // helper; unrecognized pins are dropped there (session route inherits).
  if (/(^|[^\w$])model\s*:/.test(codeOnly(source))) {
    gaps.push({
      kind: "model",
      line: 1,
      detail:
        "model pin(s) mapped at runtime (opus->muse-wonder-1.0, sonnet->muse-spark-1.3, haiku->muse-ember-1.0; agent-file pins via MUSE_MODEL_FOR_TYPE) — unrecognized pins are dropped; CITATION_AUDIT_MODEL-style constants still read as Claude tiers in the text but dispatch as Muse models",
    });
  }

  // MCP tool orders inside prompts: Muse children have no MCP tools, so
  // an instruction like "post with mcp__github__add_issue_comment" cannot
  // run as written. Prompt text lives in string literals, so scan the raw
  // source (codeOnly would blank it); comment-only lines are not orders.
  /** @type {{ tool: string, line: number }[]} */
  const mcpOrders = [];
  source.split("\n").forEach((text, i) => {
    if (/^\s*(\/\/|\*)/.test(text)) return;
    for (const m of text.matchAll(/mcp__[A-Za-z0-9_-]+/g)) {
      mcpOrders.push({ tool: m[0], line: i + 1 });
    }
  });
  const codexScriptKnown =
    !!codexReviewScript && mcpOrders.some((o) => o.tool === "mcp__github__add_issue_comment");
  // One gap per distinct MCP tool, with a site count — an inventory plus
  // per-step prompts can otherwise restate the same tool dozens of times.
  /** @type {Map<string, { line: number, count: number }>} */
  const mcpByTool = new Map();
  for (const order of mcpOrders) {
    if (codexRoute === "script-only" && order.tool === "mcp__github__add_issue_comment") continue;
    const hit = mcpByTool.get(order.tool);
    if (hit) hit.count += 1;
    else mcpByTool.set(order.tool, { line: order.line, count: 1 });
  }
  for (const [tool, hit] of mcpByTool) {
    gaps.push({
      kind: "mcp-tool",
      line: hit.line,
      detail:
        `${tool} (${hit.count} site${hit.count === 1 ? "" : "s"}) — Muse children have no MCP tools, so this order cannot run as ` +
        `written and the step it drives will silently never happen. Replace it with a ` +
        `Muse-side posting/collection route, or document an explicit skip before running.`,
    });
  }
  if (codexRoute) {
    gaps.push({
      kind: "codex-mcp",
      line: 1,
      detail:
        codexRoute === "script-only"
          ? `codex review round follows the project override (// wfport:codex-route script-only): prompts ordering mcp__github__add_issue_comment were rewritten to bun ${codexReviewScript ?? "scripts/codex-review.ts"} request <pr> — the project has declared that its authenticated gh identity is the one that should post; wfport applied the declaration, it did not infer it`
          : "codex review round follows the project override (// wfport:codex-route mcp-first): MCP-first prompt text retained by declaration — the project has declared the connector account should post",
    });
  }
  if (codexScriptKnown && !codexRoute) {
    gaps.push({
      kind: "codex-mcp",
      line: 1,
      detail: `codex review round is a gap, not a converted strategy: this project carries ${codexReviewScript} as one candidate route, but neither the source nor wfport can know the session's authenticated gh identity — the MCP path posts as the connector account (e.g. claude[bot]) while the script posts as whoever gh is authenticated as, and an MCP-first two-call flow premised on one identity silently becomes wrong under the other. No prompt was rewritten. Candidate variants: Variant A (MCP-first) keeps the source prompt text and posts as the connector account; Variant B (script-only) replaces the mention order with bun ${codexReviewScript} request <pr> and drops the MCP flow, posting as the authenticated gh account. Decide which identity this session actually has and apply one variant before running. To declare the choice in the Claude source, add a comment line: // wfport:codex-route script-only (for Variant B) or // wfport:codex-route mcp-first (for Variant A); with a declared script-only directive, wfport performs the rewrite for you`,
    });
  }

  // Codex-review degradation: the @codex mention path (GitHub MCP write,
  // or the scripts/codex-review.ts fallback outside the child) has no Muse
  // equivalent — a documented skip, not a silent mapping. The fallback
  // posts outside the child, may post as a different account, and its
  // result may not be collected as a reviewable review.
  if (
    !codexScriptKnown &&
    !codexRoute &&
    ((customTypes.includes("tl-runner") && /@codex|\bMCP\b/i.test(source)) ||
      /codex-review(\.ts)?\b/i.test(source) ||
      (/@codex\b/i.test(source) && mcpOrders.length > 0))
  ) {
    gaps.push({
      kind: "codex-mcp",
      line: 1,
      detail:
        "codex review round: the @codex mention rides the GitHub MCP write path (e.g. mcp__github__add_issue_comment), which Muse children lack, and the scripts/codex-review.ts fallback posts outside the child — it may post as the wrong account and come back not reviewable, so the round is dropped from collection. Document an explicit skip or wire a Muse-side posting + collection route before running; do not assume the third-party review happens. To declare the route in the Claude source, add a comment line: // wfport:codex-route script-only or // wfport:codex-route mcp-first.",
    });
  }

  const schemas = analyzeSchemas(source, code, gaps);

  // Banned APIs count only in code — comment-text mentions are not uses.
  const banned = [];
  const masked = codeOnly(source);
  for (const pat of ["Date.now", "Math.random", "new Date("]) {
    let from = 0;
    let seen = false;
    while (true) {
      const idx = masked.indexOf(pat, from);
      if (idx < 0) break;
      const before = idx > 0 ? masked[idx - 1] : "";
      if (/[\w$]/.test(before)) {
        from = idx + 1;
        continue;
      }
      if (!seen) {
        banned.push(pat);
        seen = true;
      }
      gaps.push({
        kind: "banned-api",
        line: lineOf(masked, idx),
        detail: `${pat} throws under deterministic replay in both dialects`,
      });
      from = idx + 1;
    }
  }
  if (/^\s*import\s|require\s*\(/m.test(source))
    gaps.push({
      kind: "import",
      line: 1,
      detail: "imports/requires are not allowed in Workflow scripts",
    });

  // parallel() sites count in code only — comment text like
  // "rebuild as parallel([...])" is not a call site.
  const maskedSource = codeOnly(source);
  const parallelSites = [...source.matchAll(/(?<![\w$.])parallel\s*\(/g)].filter(
    (m) => maskedSource[/** @type {number} */ (m.index)] !== " ",
  ).length;
  if (calls.length > 15)
    gaps.push({
      kind: "fanout",
      line: 1,
      detail: `${calls.length} agent() call sites — a multi-round sweep exceeds the ~15-child guideline; chunk rounds across runs`,
    });
  // Helper-scoped returns are not the workflow result — only a
  // top-level return satisfies the terminal-return check.
  if (!/^\s*return\b/m.test(maskHelperBodies(source, codeOnly(source)))) {
    gaps.push({
      kind: "return",
      line: 1,
      detail: "no top-level return — Muse expects the run to end with return { status, ref, text }",
    });
  } else {
    // A top-level object return without status: gains status: "ok" so the
    // Muse terminal shape is present. Source fields ride along after it.
    const retMasked = maskHelperBodies(code, codeOnly(code));
    const retMatch = /^return\s*\{/m.exec(retMasked);
    if (retMatch) {
      const openIdx = code.indexOf("{", retMatch.index);
      const closeIdx = matchDelim(code, openIdx, "{", "}");
      const inner = closeIdx > 0 ? code.slice(openIdx + 1, closeIdx) : "";
      const hasSpread = splitTopLevel(inner).some((p) => p.trimStart().startsWith("..."));
      const keys = parseSchemaEntries(code, openIdx).map((e) => e.key);
      if (hasSpread) {
        gaps.push({
          kind: "return",
          line: lineOf(code, retMatch.index),
          detail:
            "terminal return spreads a value that may already carry status — no hardcoded status inserted; confirm the Muse terminal shape by hand",
        });
      } else if (!keys.includes("status")) {
        const values = splitTopLevel(inner).map((part) => {
          const trimmed = part.trim();
          const kv = /^[A-Za-z_$][\w$]*\s*:\s*/.exec(trimmed);
          return kv ? trimmed.slice(kv[0].length) : trimmed;
        });
        code = `${code.slice(0, openIdx + 1)} status: museClassifyStatus([${values.join(", ")}]),${code.slice(openIdx + 1)}`;
        gaps.push({
          kind: "return",
          line: lineOf(code, retMatch.index),
          detail:
            "terminal return gained status: museClassifyStatus([...returned values]) — needs-fix only when a returned outcome reports needs-fix/abort/error/failed (legitimate null optional outcomes are ignored); confirm that classification matches the run's real outcomes",
        });
      }
    }
  }

  // V1 body shape: header comments + injected shims, then the script
  // itself with top-level await/return. No wrapper function, no export,
  // no host object — the runner wraps this text as a function body.
  const headerLines = [
    `// Converted from Claude Workflow${metaName ? ` "${metaName}"` : ""} by workflow-port.`,
    formatStamp("claude", "muse"),
    "// Review every TODO/gap in the conversion report before running.",
  ];
  const restrictedTypes = [
    ...new Set(
      gaps
        .filter((g) => g.kind === "tool-restriction")
        .map((g) => /^([^:]+):/.exec(g.detail)?.[1] ?? "")
        .filter(Boolean),
    ),
  ];
  if (restrictedTypes.length) {
    headerLines.push(
      `// WARNING: agent tool caps are prompt-only in this port for: ${restrictedTypes.join(", ")} —`,
      "// general-purpose children inherit the full session toolset, so the",
      "// caps (and any MCP grants) in their agent files are NOT enforced",
      "// here. Read-only dispatch warns at dispatch; pass",
      "// args.strictReadonlyGate = true to refuse it, or",
      "// args.allowUnenforcedReadonly = true to silence the warning.",
    );
  }
  headerLines.push("");
  const header = headerLines.join("\n");
  const helpers = museHelpers(customTypes, agentFiles, modelForType, roleNotes, readonlyTypes);
  const wrapped = trimTrailingWhitespace(
    `${header}${preserveBlock(strippedSchemas.preserved)}${maintainer.notes}${helpers}\n${code.trimEnd()}\n`,
  );

  const report = {
    input: inputName,
    metaName,
    agentCallSites: calls.length,
    parallelCallSites: parallelSites,
    agentTypes: agentTypeReport,
    schemas,
    banned,
    preserved: strippedSchemas.preserved,
    gaps,
  };
  return { code: wrapped, report };
}
