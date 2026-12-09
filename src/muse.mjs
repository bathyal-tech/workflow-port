// Muse Workflow as a source and target (V1 script body: top-level await,
// bare agent/parallel/phase/log globals, no wrapper, no export, no host).
//
// Muse sources use the canonical agent request-object shape, so extraction
// is mechanical: input becomes the prompt, the remaining object fields map
// one-to-one. Both the legacy wrapper shape (export default async function
// workflow(host) with host.* calls) and the V1 body shape (bare calls) are
// accepted as sources. Muse has no meta export (name/description move to
// the Workflow launch), so every conversion away from Muse reports a meta
// gap, and every conversion to Muse reports one when the incoming meta has
// nowhere to go.

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  matchDelim,
  splitTopLevel,
  splitRequestObject,
  lineOf,
  codeOnly,
  MUSE_AGENT_TYPES,
  museRoleFor,
  museAgentFileRole,
} from "./convert.mjs";
import { formatStamp } from "./stamp.mjs";
import {
  field,
  fieldIdent,
  extractFieldExpr,
  grokEmittedVar,
  grokParallelGroups,
  grokVarRenames,
  remapGrokNames,
  rhaiMapToJs,
} from "./grok.mjs";

/**
 * @typedef {import("./convert.mjs").Gap} Gap
 * @typedef {import("./grok.mjs").WorkflowFacts} WorkflowFacts
 */

// Split a museDispatchArgs(prompt, opts) choke call back into its prompt
// and options source. Returns null when the text is not that shape. A
// non-object opts expression comes back as a `...expr` spread remainder so
// callers can re-enclose it in braces.
/**
 * @param {string} expr
 * @returns {{ prompt: string, rest: string } | null}
 */
export function splitMuseDispatch(expr) {
  const m = /^\s*museDispatchArgs\s*\(/.exec(expr);
  if (!m) return null;
  const openIdx = expr.indexOf("(", m.index);
  const closeIdx = matchDelim(expr, openIdx, "(", ")");
  if (closeIdx < 0 || expr.slice(closeIdx + 1).trim() !== "") return null;
  const args = splitTopLevel(expr.slice(openIdx + 1, closeIdx));
  if (!args[0]) return null;
  const opts = (args[1] ?? "").trim();
  if (!opts || opts === "{}") return { prompt: args[0], rest: "" };
  if (!opts.startsWith("{")) return { prompt: args[0], rest: `...${opts}` };
  const bodyClose = matchDelim(opts, 0, "{", "}");
  if (bodyClose < 0 || opts.slice(bodyClose + 1).trim() !== "") {
    return { prompt: args[0], rest: `...${opts}` };
  }
  return { prompt: args[0], rest: opts.slice(1, bodyClose).trim() };
}

// Extract canonical facts from a Muse Workflow script, in either the
// legacy wrapper shape (host.agent) or the V1 body shape (bare agent,
// possibly routed through the museDispatchArgs choke point).
/**
 * @param {string} source
 * @returns {WorkflowFacts}
 */
export function extractMuseFacts(source) {
  /** @type {WorkflowFacts} */
  const facts = {
    meta: null,
    calls: [],
    parallelSites: 0,
    hasReturn: /^\s*return\b/m.test(source),
  };
  const masked = codeOnly(source);
  /** @param {RegExp} re @returns {number} */
  const countCodeSites = (re) => {
    let n = 0;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(source)) !== null) {
      if (masked[/** @type {number} */ (m.index)] !== " ") n += 1;
    }
    return n;
  };
  facts.parallelSites =
    countCodeSites(/(?<![\w$.])host\.parallel\s*\(/g) + countCodeSites(/(?<![\w$.])parallel\s*\(/g);
  const siteRes = [/(?<![\w$.])host\.agent\s*\(/g, /(?<![\w$.])agent\s*\(/g];
  /** @type {{ start: number, openIdx: number, closeIdx: number }[]} */
  const sites = [];
  for (const re of siteRes) {
    let am;
    while ((am = re.exec(source)) !== null) {
      if (masked[am.index] === " ") continue;
      const openIdx = source.indexOf("(", am.index);
      const closeIdx = matchDelim(source, openIdx, "(", ")");
      if (closeIdx < 0) continue;
      sites.push({ start: am.index, openIdx, closeIdx });
    }
  }
  sites.sort((a, b) => a.start - b.start);
  for (const site of sites) {
    const openIdx = site.openIdx;
    const closeIdx = site.closeIdx;
    // The agent call takes a single request object; fields other than
    // input are read from the remainder so a prompt mentioning "label:"
    // cannot shadow the real options. Choke-routed dispatches
    // (agent(museDispatchArgs(prompt, opts))) unwrap to the same shape.
    const args = splitTopLevel(source.slice(openIdx + 1, closeIdx));
    const split = args[0] ? (splitRequestObject(args[0]) ?? splitMuseDispatch(args[0])) : null;
    const restBody = split ? `{ ${split.rest} }` : "";
    const schema = split ? fieldIdent(restBody, "schema") : null;
    facts.calls.push({
      line: lineOf(source, site.start),
      promptSrc: split ? split.prompt : (args[0] ?? ""),
      agentType: split ? field(restBody, "agentType") : null,
      label: split ? field(restBody, "label") : null,
      phase: split ? field(restBody, "phase") : null,
      model: split ? field(restBody, "model") : null,
      effort: split ? extractFieldExpr(split.rest, "effort") : null,
      isolation: split ? extractFieldExpr(split.rest, "isolation") : null,
      schema,
      schemaInline: split != null && !schema && /schema\s*:/.test(restBody) ? true : undefined,
      capability: undefined,
      dynamicOpts: split == null ? true : undefined,
      inParallel:
        /parallel\s*\([^)]*$/.test(source.slice(Math.max(0, site.start - 200), site.start)) ||
        undefined,
    });
  }
  return facts;
}

// Carry a prompt expression to a Muse (JS) module. Rhai prompts arrive
// pre-normalized as JSON strings, which are valid JS too; JS expressions
// pass through untouched. Only an unparseable quoted string needs a human.
/**
 * @param {string} promptSrc
 * @returns {string | null}
 */
function jsPrompt(promptSrc) {
  const t = promptSrc.trim();
  if (/^".*"$/.test(t)) {
    try {
      return JSON.stringify(JSON.parse(t));
    } catch {
      return null;
    }
  }
  return t;
}

/**
 * @param {string | null} value
 * @param {string} key
 * @returns {string | null}
 */
function jsField(value, key) {
  return value == null ? null : `${key}: ${JSON.stringify(value)}`;
}

// Lower canonical facts to a Muse Workflow script skeleton (V1 body shape).
/**
 * @param {WorkflowFacts} facts
 * @param {{ inputName?: string, sourceName?: string, agentsDir?: string | null }} [options]
 * @returns {{ code: string, gaps: Gap[] }}
 */
export function emitMuseFromFacts(
  facts,
  { inputName = "<input>", sourceName = "Grok Build", agentsDir = facts.agentsDir ?? null } = {},
) {
  /** @type {Gap[]} */
  const gaps = [];
  /** @type {string[]} */
  const out = [];
  out.push(`// Converted from ${sourceName} ${inputName} by workflow-port.`);
  out.push(formatStamp("grok", "muse"));
  out.push("// Review every TODO/gap in the conversion report before running.");
  out.push("");

  if (facts.meta?.name)
    out.push(`// Meta "${facts.meta.name}" — pass name/description at the Workflow launch.`);
  gaps.push({
    kind: "meta",
    line: 1,
    detail: facts.meta?.name
      ? `"${facts.meta.name}" lives in Grok meta — move it to the Workflow launch`
      : "no meta block — Muse takes name/description at launch",
  });

  // Schema consts referenced as output_schema that resolve to a `let`
  // binding in the Grok source are defined so `schema:` stops dangling.
  // The per-leg confirm-keys gap below stays: Muse only accepts the
  // inline-schema subset, so a carried const still needs review.
  /** @type {Map<string, string>} */
  const carriedSchemas = new Map();
  for (const s of facts.schemas ?? []) {
    if (!carriedSchemas.has(s.name)) carriedSchemas.set(s.name, s.literal);
  }
  /** @type {string[]} */
  const referencedSchemas = [
    ...new Set((facts.calls ?? []).map((c) => c.schema).filter((s) => typeof s === "string")),
  ];
  for (const name of referencedSchemas) {
    const literal = carriedSchemas.get(name);
    if (literal != null) out.push(`const ${name} = ${rhaiMapToJs(literal)};`);
  }
  if (referencedSchemas.some((name) => carriedSchemas.has(name))) out.push("");

  // One agent() request per call, with per-leg gaps. Fan-out legs reuse
  // this so sequential and parallel legs carry identical options.
  /**
   * @param {import("./grok.mjs").AgentCallFact} call
   * @returns {string}
   */
  const museCallExpr = (call) => {
    const prompt = jsPrompt(call.promptSrc);
    if (prompt === null) {
      gaps.push({
        kind: "prompt",
        line: call.line,
        detail: "prompt string could not be carried — re-express by hand",
      });
    }
    if (call.capability && call.capability !== "all") {
      gaps.push({
        kind: "capability",
        line: call.line,
        detail: `capability_mode "${call.capability}" has no Muse equivalent — a general-purpose child is not tool-restricted, so a read-only scope would be prompt-only and NOT enforced; enforce it Muse-side or isolate the leg before running`,
      });
    }
    for (const m of call.promptSrc.matchAll(/mcp__[A-Za-z0-9_-]+/g)) {
      gaps.push({
        kind: "mcp-tool",
        line: call.line,
        detail: `${m[0]} — Muse children have no MCP tools, so this order cannot run as written; replace it with a Muse-side route or document an explicit skip`,
      });
    }
    if (call.schema) {
      gaps.push({
        kind: "output_schema",
        line: call.line,
        detail: `${call.schema}: confirm keys against the Muse inline-schema subset (type/enum/required/properties/items)`,
      });
    } else if (call.schemaInline) {
      gaps.push({
        kind: "output_schema",
        line: call.line,
        detail: "inline output_schema map was not carried — re-add a Muse schema by hand",
      });
    }
    if (call.dynamicOpts) {
      gaps.push({
        kind: "dynamic-options",
        line: call.line,
        detail: "options built dynamically — map agentType/schema onto the agent request by hand",
      });
    }
    let agentType = call.agentType;
    let promptExpr = prompt ?? `"TODO: translate prompt (source line ${call.line})"`;
    if (agentType && !MUSE_AGENT_TYPES.has(agentType)) {
      const file = agentsDir ? join(agentsDir, `${agentType}.md`) : null;
      const agentFile = file && existsSync(file) ? file : null;
      const fallback = museRoleFor(agentType);
      const role = agentFile ? museAgentFileRole(agentFile, fallback) : fallback;
      promptExpr = `${JSON.stringify(`${role}\n\n`)} + (${promptExpr})`;
      gaps.push({
        kind: "agentType",
        line: call.line,
        detail: agentFile
          ? `${agentType} — mapped to general-purpose; role prompt points at ${agentFile} (child reads it fresh at dispatch)`
          : `${agentType} — mapped to general-purpose with a short fallback role; refine it by inlining the source agent file's prompt`,
      });
      agentType = "general-purpose";
    }
    /** @type {string[]} */
    const opts = [];
    for (const rendered of [
      agentType ? `agentType: ${JSON.stringify(agentType)}` : null,
      jsField(call.label, "label"),
      jsField(call.phase, "phase"),
      jsField(call.model, "model"),
      call.schema ? `schema: ${call.schema}` : null,
    ]) {
      if (rendered) opts.push(rendered);
    }
    return `agent({ input: ${promptExpr}${opts.length ? `, ${opts.join(", ")}` : ""} })`;
  };

  // Sequential calls and fan-outs emit in source order: legs never consume
  // sequential `rN` variables, so the fan-out holds the grouped result.
  const groups = grokParallelGroups(facts);
  /** @type {Set<import("./grok.mjs").AgentCallFact>} */
  const memberSet = new Set();
  for (const g of groups) for (const m of g.members) memberSet.add(m);
  /** @type {({ pos: number, call: import("./grok.mjs").AgentCallFact } | { pos: number, group: import("./grok.mjs").ParallelGroup })[]} */
  const events = [];
  for (const call of facts.calls ?? []) {
    if (!memberSet.has(call)) events.push({ pos: call.start ?? call.line ?? 0, call });
  }
  for (const group of groups) {
    events.push({ pos: group.site.start ?? group.site.line ?? 0, group });
  }
  events.sort((a, b) => a.pos - b.pos);
  let seq = 0;
  for (const ev of events) {
    if ("group" in ev) {
      const group = ev.group;
      if (group.members.length === 0) {
        gaps.push({
          kind: "parallel",
          line: group.site.line,
          detail: `parallel(${group.site.inner.slice(0, 60)}) has no static job maps — rebuild the fan-out by hand`,
        });
        out.push(
          `// TODO: rebuild this parallel() fan-out (source line ${group.site.line}) by hand, then:`,
        );
        continue;
      }
      out.push(
        `// source line ${group.site.line}: parallel fan-out with ${group.members.length} job(s)`,
      );
      const thunks = group.members.map((m) => `() => ${museCallExpr(m)}`);
      out.push(`const ${group.varName} = await parallel([${thunks.join(", ")}]);`);
      continue;
    }
    seq += 1;
    out.push(`// source line ${ev.call.line}`);
    out.push(`const r${seq} = await ${museCallExpr(ev.call)};`);
  }

  // Linear scripts lower completely; only actual Rhai branching/loops
  // need a hand rewrite.
  if (facts.hasControlFlow) {
    gaps.push({
      kind: "control-flow",
      line: 1,
      detail: "Rhai control flow was not translated — rewrite branching/loops by hand",
    });
  }
  // A bare `complete(<ident>)` carries its value: an agent result becomes
  // the ref, a bound map spreads its fields into the return. Anything else
  // keeps the placeholder and gets a precise gap instead of a dropped value.
  const renames = grokVarRenames(facts);
  // Prefer the last sequential result as the ref; when the map names no
  // sequential variable, fall back to a grouped parallel result it names.
  /**
   * @param {string} jsObj
   * @returns {string}
   */
  const museReturnRef = (jsObj) => {
    const fallback = seq > 0 ? `r${seq}` : "null";
    let ref = fallback;
    const objMask = codeOnly(jsObj);
    const refRe = /\br\d+\b/g;
    let refHit;
    while ((refHit = refRe.exec(jsObj)) !== null) {
      if (objMask[refHit.index] === " ") continue;
      ref = refHit[0];
      break;
    }
    if (ref === fallback) {
      for (const g of groups) {
        const wordRe = new RegExp(`\\b${g.varName.replace(/\$/g, "\\$")}\\b`);
        const hit = wordRe.exec(jsObj);
        if (hit && objMask[hit.index] !== " ") {
          ref = g.varName;
          break;
        }
      }
    }
    return ref;
  };
  const completeArg = (facts.returnSrc ?? "").trim();
  const completeIdent = /^[A-Za-z_$][\w$]*$/.test(completeArg) ? completeArg : null;
  if (completeIdent) {
    const agentVar = grokEmittedVar(facts, facts.completeName ?? completeIdent, seq);
    const bound = (facts.completeValue ?? "").trim();
    if (agentVar && (!bound || /agent\s*\(|parallel\s*\(/.test(codeOnly(bound)))) {
      out.push(`return { status: "converted", ref: ${agentVar}, text: "converted" };`);
    } else if (bound.startsWith("#{") && bound.endsWith("}")) {
      const jsObj = remapGrokNames(rhaiMapToJs(bound), renames);
      const ref = museReturnRef(jsObj);
      out.push(`return { status: "converted", ref: ${ref}, text: "converted", ...${jsObj} };`);
    } else if (bound) {
      const jsVal = remapGrokNames(bound, renames);
      gaps.push({
        kind: "complete",
        line: 1,
        detail: `complete(${completeIdent}) carries ${jsVal.slice(0, 60)} — wire it into the return by hand`,
      });
      out.push(`// complete(${completeIdent}) value carried below — confirm the return shape.`);
      out.push(`const ${completeIdent} = ${jsVal};`);
      out.push(
        `return { status: "converted", ref: ${seq > 0 ? `r${seq}` : "null"}, text: "converted" };`,
      );
    } else {
      gaps.push({
        kind: "complete",
        line: 1,
        detail: `complete(${completeIdent}) names an unknown binding — map it by hand`,
      });
      out.push("// TODO: map the Grok complete() value here.");
      out.push(
        `return { status: "converted", ref: ${seq > 0 ? `r${seq}` : "null"}, text: "converted" };`,
      );
    }
  } else if (completeArg.startsWith("#{") && completeArg.endsWith("}")) {
    // An inline map names the grouped result directly (e.g. the parallel
    // fan-out variable) — carry it so every leg reaches the return.
    const jsObj = remapGrokNames(rhaiMapToJs(completeArg), renames);
    const ref = museReturnRef(jsObj);
    out.push(`return { status: "converted", ref: ${ref}, text: "converted", ...${jsObj} };`);
  } else {
    out.push("// TODO: map the Grok complete() value here.");
    out.push(
      `return { status: "converted", ref: ${seq > 0 ? `r${seq}` : "null"}, text: "converted" };`,
    );
  }
  if (!facts.hasReturn) {
    gaps.push({
      kind: "return",
      line: 1,
      detail: "no complete() — end the run with return { status, ref, text }",
    });
  }
  out.push("");

  return { code: out.join("\n"), gaps };
}
