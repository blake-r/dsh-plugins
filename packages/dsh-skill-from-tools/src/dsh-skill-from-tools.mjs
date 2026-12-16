// dsh-skill-from-tools — every non-`skill` tool stays directly invocable in the
// LLM request's `tools` array, and ALSO becomes a skill that holds the tool's
// full details as an on-demand detail layer.
//
// TOOLS ZONE (registry definitions): each tool keeps a SHORT form — the first
// sentence of its description — and a MINIMAL JSON Schema. The schema stays a
// real object (the LLM tool-call layer consumes `parameters` as JSON Schema, so
// a compact string would break argument generation). Every annotation is
// stripped recursively — `description`, `title`, `examples`, `default`,
// `$comment`, `enumDescriptions` — while all structure is kept: `type`,
// `required`, `enum`/`const` VALUES, `items`, `properties`, `$ref`,
// `oneOf`/`anyOf`.
//
// WHERE THE SHORTENING HAPPENS (dsh 0.3.0-rc.2): model-facing schemas are
// projected from the tool REGISTRY, not from the assembly waterfall. Since
// 0.3.0-rc.2 `system-prompt/assemble` receives only `{sections, contexts,
// variables}` and re-attaches provider-owned `tools` to its result, so mutating
// `assembly.tools` there is a no-op — that is what silently disabled this plugin
// after the rc.2 upgrade. The registry definition objects stay live:
// `ToolsService` registers a system-prompt tool provider that maps
// `toolStep.declarations` through `projectToolSchema(definition, false)`, which
// reads `description` and passes `parameters` BY REFERENCE on every assemble.
//
// TIMING: projection runs BEFORE the assemble waterfall, and preset-plane tools
// register after this host plugin loads, so neither a load-time pass nor the
// waterfall can shorten a session's first request. The shortener therefore wraps
// `getAll()` on the prototype of the live tools service (`Object.getPrototypeOf(
// ctx.tools)`, no package import): every caller — including the agent loop's
// `ToolStep.capture()` that feeds the projection — receives definitions already
// shortened in place. The wrap is installed once per prototype and removed when
// this plugin unloads.
//
// IDENTITY IS PRESERVED: shortening mutates the definition objects instead of
// returning copies, because execution accepts a step's calls only for the exact
// definitions its `ToolStep` captured (`ToolStep.declares()` compares by
// reference); copies would fail every call as UNKNOWN_TOOL.
//
// FULL TEXT IS CACHED FIRST: originals are keyed by TOOL NAME (not object
// identity, because merged candidates are fresh objects) in state shared through
// globalThis, so per-tool skill content keeps the complete detail layer while the
// registry carries only the short form.
//
// SKILLS: one skill per tool (except `skill` itself). The catalog `description`
// is a bare comment naming the tool, with no schema, so the catalog stays tiny.
// The skill content carries the FULL description, the `tool:<name>` prose
// guidance from the assembly, and the VERBATIM JSON Schema under an explicit
// "Arguments (JSON Schema):" label.
//
// CRITICAL: skill ids MUST match `^[a-z0-9]+(?:-[a-z0-9]+)*$`. Registering with
// a raw tool name (`todo_write`, `ask_user_question`) throws "invalid skill
// name", and an exception inside the assemble waterfall aborts the whole
// waterfall, leaving NO skills registered at all. Every id is therefore a slug of
// the tool name (`todo_write` → `todo-write`, `mcp__browser__click` →
// mcp-browser-click).
//
// STABILITY: an id derives from the TOOL NAME ONLY — never from an index in a
// tools array, which changes between assembles.
//
// COLLISIONS: two tool names can slug to one id (`mcp__a__b` vs `mcp-a-b`). A
// pre-pass detects that and appends a short hash of the full name to EVERY
// colliding id.
//
// SCOPE: this plugin ONLY moves tool details out of the LLM context into skills.
// It does NOT strip the `tool:<name>` prose sections out of the system prompt —
// that is dsh-assembly-tools-prompt-strip's job (kept as-is; sections still flow
// through the waterfall).
//
// REALM / SCOPE: this plugin is a HOST plugin (mounted in the profile's bundle
// list), so its listeners sit on the unscoped host context and fire for EVERY
// agent in EVERY dialog. Skills are registered through the AGENT's own scoped
// context (`context.agent.ctx`) so each lands in that agent's scope layer and is
// unregistered when the agent is disposed; the "already registered" set is keyed
// per agent for the same reason.
//
// IMPORTANT: reach the skills service on the agent's scoped context via
// agentCtx.get("skills"), NOT agentCtx.skills — the property form throws "cannot
// get property skills without inject" because that scoped context declares no
// skills injection.
const name = "dsh-skill-from-tools";
const inject = ["skills", "systemPrompt", "tools"];
const EXCLUDED = new Set(["skill"]);
const STATE_KEY = Symbol.for("dsh-skill-from-tools.state");

function sharedState() {
  let shared = globalThis[STATE_KEY];
  if (shared === undefined) {
    shared = { originals: new Map(), patched: new WeakSet() };
    globalThis[STATE_KEY] = shared;
  }
  return shared;
}

function slugify(text) {
  const slug = text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "tool";
}

function shortHash(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").slice(0, 6);
}

function skillIds(toolNames) {
  const slugs = new Map();
  const counts = new Map();
  for (const toolName of toolNames) {
    const slug = slugify(toolName);
    slugs.set(toolName, slug);
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  const ids = new Map();
  for (const toolName of toolNames) {
    const slug = slugs.get(toolName);
    ids.set(toolName, counts.get(slug) > 1 ? `${slug}-${shortHash(toolName)}` : slug);
  }
  return ids;
}

function normalizeDescription(text) {
  return typeof text === "string" ? text.replaceAll(/\s+/g, " ").trim() : "";
}

function firstSentence(text) {
  const t = normalizeDescription(text);
  if (t.length === 0) return "";
  const m = t.match(/^.*?[.!?](?:\s|$)/);
  return m ? m[0].trim() : t;
}

function stripSchema(node) {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(stripSchema);
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (
      key === "description" ||
      key === "title" ||
      key === "examples" ||
      key === "default" ||
      key === "$comment" ||
      key === "enumDescriptions"
    ) {
      continue;
    }
    out[key] = typeof value === "object" && value !== null ? stripSchema(value) : value;
  }
  return out;
}

function schemaDump(parameters) {
  if (parameters === undefined || parameters === null || typeof parameters !== "object") return "";
  return JSON.stringify(parameters);
}

function toolBlock(toolName, fullDesc, schemaText, proseText) {
  return [
    `## \`${toolName}\` tool`,
    `Full details for the \`${toolName}\` tool; invoke it directly as a tool_call.`,
    fullDesc,
    proseText,
    schemaText ? `Arguments (JSON Schema): ${schemaText}` : ""
  ]
    .filter(Boolean)
    .join("\n")
    .trim();
}

function apply(ctx) {
  const shared = sharedState();
  const originals = shared.originals;
  const registeredByAgent = new WeakMap();
  const hostRegistered = new Set();

  function shorten(definition) {
    if (definition === null || typeof definition !== "object") return;
    const toolName = definition.name;
    if (typeof toolName !== "string" || EXCLUDED.has(toolName)) return;
    let entry = originals.get(toolName);
    if (entry === undefined) {
      entry = { fullDescription: "", fullSchema: "", shortDescription: "", shortParameters: undefined };
      entry.fullDescription = normalizeDescription(definition.description);
      entry.fullSchema = schemaDump(definition.parameters);
      entry.shortDescription = firstSentence(entry.fullDescription);
      originals.set(toolName, entry);
    }
    if (definition.description !== entry.shortDescription) definition.description = entry.shortDescription;
    const parameters = definition.parameters;
    if (parameters === undefined || parameters === null || typeof parameters !== "object") return;
    if (entry.shortParameters === undefined) entry.shortParameters = stripSchema(parameters);
    if (definition.parameters !== entry.shortParameters) definition.parameters = entry.shortParameters;
  }

  function shortenAll(definitions) {
    if (!Array.isArray(definitions)) return;
    for (const definition of definitions) shorten(definition);
  }

  function installShortener() {
    let proto;
    try {
      proto = Object.getPrototypeOf(ctx.tools);
    } catch {
      return false;
    }
    if (proto === null || typeof proto?.getAll !== "function") return false;
    if (shared.patched.has(proto)) return true;
    const originalGetAll = proto.getAll;
    proto.getAll = function (...args) {
      const definitions = originalGetAll.apply(this, args);
      try {
        shortenAll(definitions);
      } catch {}
      return definitions;
    };
    shared.patched.add(proto);
    ctx.effect(() => () => {
      proto.getAll = originalGetAll;
      shared.patched.delete(proto);
    });
    return true;
  }

  installShortener();

  function shortenVisible() {
    try {
      shortenAll(ctx.tools.getAll());
    } catch {}
  }

  shortenVisible();
  ctx.on("tools/change", shortenVisible);

  ctx.on("system-prompt/assemble", async (assembly, context, next) => {
    const proseByTool = new Map();
    if (Array.isArray(assembly?.sections)) {
      for (const section of assembly.sections) {
        const sectionName = section?.name;
        if (typeof sectionName !== "string" || !sectionName.startsWith("tool:")) continue;
        if (typeof section.text !== "string") continue;
        proseByTool.set(sectionName.slice("tool:".length), section.text);
      }
    }
    let definitions = Array.isArray(context?.toolStep?.declarations)
      ? context.toolStep.declarations
      : [];
    if (definitions.length === 0) {
      try {
        definitions = ctx.tools.getAll(context?.scope);
      } catch {
        definitions = [];
      }
    }
    const all = definitions.filter(
      (definition) =>
        definition !== null &&
        typeof definition === "object" &&
        typeof definition.name === "string" &&
        !EXCLUDED.has(definition.name)
    );
    shortenAll(all);
    const agent = context?.agent;
    const agentCtx = agent?.ctx;
    let registered = hostRegistered;
    if (agentCtx !== undefined) {
      registered = registeredByAgent.get(agent);
      if (registered === undefined) {
        registered = new Set();
        registeredByAgent.set(agent, registered);
      }
    }
    const ids = skillIds(all.map((definition) => definition.name));
    for (const definition of all) {
      const skillName = ids.get(definition.name);
      if (registered.has(skillName)) continue;
      const entry = originals.get(definition.name);
      const fullDesc = entry?.fullDescription ?? normalizeDescription(definition.description);
      const verbatimSchema = entry?.fullSchema ?? schemaDump(definition.parameters);
      const content = toolBlock(definition.name, fullDesc, verbatimSchema, proseByTool.get(definition.name));
      if (content.length === 0) continue;
      const skill = {
        name: skillName,
        description: `Tool details for \`${definition.name}\`.`,
        whenToUse: `When full details or guidance for the "${definition.name}" tool are needed.`,
        content,
        invocation: { modelInvocable: true, userInvocable: false },
        source: `${name}:${definition.name}`
      };
      if (agentCtx !== undefined) agentCtx.get("skills").register(skill);
      else ctx.skills.register(skill);
      registered.add(skillName);
    }
    return next();
  });
}

export { apply, inject, name };
