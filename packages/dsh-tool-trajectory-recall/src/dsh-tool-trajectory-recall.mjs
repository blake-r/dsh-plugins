// dsh-tool-trajectory-recall.mjs
// Cordis plugin: model-facing same-session recall tools (`recall` restore +
// `search` grep) over the durable session log.
//
// This is the recall/search half of the upstream compaction plugin, split out
// into its own dependency-free plugin so the bundle can be decomposed. The tool
// cores (`recall.js`, `search.js`) and the compiler helpers they need
// (`estimateEntryTokens`, `sanitize`, `projectToolResultText`,
// `isCheckpointSource`) are vendored from upstream, adapted to the current
// session API: the removed `session.events` array is replaced by the public
// `session.eventAt(seq)` accessor and the contiguous `session.log` (see the
// `sessionEventAt`/`sessionLog` helpers below). The upstream `tool-recall` row
// is disabled in the web profile patch; this plugin is the sole source of
// `recall` / `search`.
//
// Two complementary entry points over the append-only event log:
//   - `recall` — restore the exact original content of earlier events by a
//     typed reference: `type: "seq"` for `(seq N)` / `(seqs A-B)` markers,
//     `type: "result"` for the `result N` pointer on a tool-call one-liner,
//     `type: "checkpoint"` for a `[checkpoint N]` elision line. A spilled
//     sibling (`plugin:spill`) is recalled by its seq; `type: "result"` also
//     resolves through the tool/result's callId to its sibling. Optional
//     line-based `limit`/`offset` page a single recalled event.
//   - `search` — keyword/regex search over the log. Returns one block per
//     matching event, freshest first: a `[seq N: <label>] - K match(es)` header
//     followed by up to three `<line>: <snippet>` lines, where the snippet is
//     the text around the match (`before…match…after`, up to ~120 characters,
//     `…` marking a cut edge) and `<line>` is its 1-based line number in that
//     event. Snippets are spread over distinct lines where possible; when more
//     remain, the block ends with `…(+N more snippets)`. No hit caps and no
//     token budgets. The agent can then call `recall` with any `(seq N)`
//     pointer to restore that hit in full.
//   - `/recall` — the same search as a human-facing slash command; its result
//     is appended to the session as a user message (spilled to a `plugin:spill`
//     sibling when the index is large, per the "full inline or sibling" rule).
//
// A restored Session keeps only its surface bodies verbatim: every shadowed
// body is a stub carrying `data.elided` and `data.elidedFrom` (the session whose
// artifact holds the original). Both tools read those bodies back through
// `sessionPersistence.readEventSeqs` before rendering, so recall and search see
// the stored originals, including the ones a fork inherited from its parent.
//
// Neither call does a model round-trip and neither paraphrases: the log is
// append-only, so the output is always the original content. No tool output is
// ever truncated: recall returns every requested seq in full (or a paged window
// it explicitly marks as partial), and search returns every matching event with
// up to three excerpts of it, marking how many further snippets it left out.
//
// ── schema format: RAW JSON Schema, NOT the dsh-tools DSL ───────────────────
// This plugin registers its `recall`/`search` tools via `ctx.tools.register()`
// directly (NOT `defineTool`). `register()` takes `parameters` and
// `output.schema` as ready raw JSON Schema and validates `output.schema`
// through `assertSupportedJsonSchema`/`checkSchemaNode`
// (dsh-tools/lib/index.js), which accepts a top-level `required` array but
// REJECTS per-property `required: true` on non-object nodes (`required` is
// only allowed on `type:"object"`). So the correct shape is
// `parameters: { type:"object", properties:{...}, required:[...] }` and
// `output.schema: { type:"object", additionalProperties:false, properties:{...},
// required:[...] }`. The DSL shape (per-property `required: true`, no wrapper)
// is only for `defineTool`'s spec compiler — using it with raw `register()`
// throws `JsonSchemaError` at plugin apply, which fails the whole
// `cordis:include` insert list.
//
// Bump the `?v=` in the referencing row of cordis.patch.yml after editing.
//
// ── system-prompt hint ───────────────────────────────────────────────────────
// Besides registering the tools, this plugin injects a short `recall-hint`
// section into the assembled system prompt (via the `system-prompt/assemble`
// waterfall). It tells the model
// that content elided/truncated by compaction (tool calls, results, skills,
// checkpoints) is restorable in full through `recall`/`search`, so the model
// reaches for those tools instead of guessing — and that a tool result folded
// by micro-compaction is read back through its `-> result M` pointer instead of
// re-running the command. The hint lives in the prompt
// (re-assembled every turn), not in the session log, so micro-compaction never
// folds it. Requires injecting `["systemPrompt"]` in addition to `["tools"]`.
//
// ── plugin:spill sibling contract ───────────────────────────────────────────
// dsh-spill-policy commits oversized tool outputs as `plugin:spill` sibling
// records (ignorable plugin records that never enter the surface) and replaces
// the model-facing result with a hint citing the sibling's seq. This plugin
// special-cases that record type so recall/search can restore and page it:
//   - type: `plugin:spill` (the shared record-type string).
//   - data shape: `{ toolName: string, callId: string, content: string }`.
//   - seq semantics: the record's own seq is the recall target; a hint cites
//     it so `recall type="seq"` reaches the full content.
// Keep the two packages in lockstep on this contract (type string + shape +
// seq semantics). If they drift, recall silently degrades to the generic JSON
// fallback for the record.

const name = "dsh-tool-trajectory-recall";
const inject = ["tools", "systemPrompt", "commands", "sessionPersistence"];

// ── minimal HarnessError (vendored shape from @deepseek-ai/dsh-llm) ────────
class HarnessError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.code = code;
    this.name = new.target.name;
  }
}

// ── vendored compiler subset ────────────────────────────────────────────────

const TOKEN_RE = /[a-zA-Z]+|[0-9]+|[^\sa-zA-Z0-9]|\s+/g;
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Split text into fixed-density tokens (VCC `_tokenize`). */
function tokenize(text) {
  return text.match(TOKEN_RE) ?? [];
}

/** Count the non-whitespace tokens of a text under {@link tokenize}. */
function countTokens(text) {
  let count = 0;
  for (const token of tokenize(text)) if (token.trim().length > 0) count += 1;
  return count;
}

/** Size one emitted entry the way every budget in this module is enforced. */
function estimateEntryTokens(text) {
  return Math.max(countTokens(text), Math.ceil(text.length / 4));
}

/** Strip carriage returns, ANSI escapes, and control bytes. */
function sanitize(text) {
  if (typeof text !== "string") return "";
  let out = text;
  if (out.includes("\r")) out = out.replaceAll("\r", "");
  if (out.includes("\x1b")) out = out.replace(ANSI_RE, "");
  return out.replace(CTRL_RE, "");
}

/** Project nested tool-result blocks into one plain-text string. */
function projectToolResultText(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block.type === "text") {
      const text = sanitize(block.text ?? "");
      if (text.length > 0) parts.push(text);
    } else if (block.type === "image") parts.push("[image]");
    else if (block.type === "document") parts.push("[document]");
    else parts.push(`[${String(block.type)}]`);
  }
  return parts.join("\n");
}

/** Whether a message source identifies a landed compaction checkpoint node. */
function isCheckpointSource(source) {
  return source !== undefined && source.kind === "plugin" && source.plugin === "compact";
}

// ── session event access (current session API) ────────────────────────────────
// The session object no longer exposes the removed `session.events` array.
// Events are read through the public `eventAt(seq)` accessor and the full
// contiguous log through `session.log` (`seq = log.length` contiguity
// contract). These helpers keep the vendored cores working against the current
// API while falling back gracefully on older session shapes.

/** The session's contiguous event log, or an empty array when unavailable. */
function sessionLog(session) {
  return session.log ?? [];
}

/** Read one event by seq from the current session API (eventAt, else log). */
function sessionEventAt(session, seq) {
  if (typeof session.eventAt === "function") return session.eventAt(seq);
  return sessionLog(session)[seq];
}

// ── elided-body hydration ───────────────────────────────────────────────────
// A restored Session keeps only its surface bodies verbatim; every shadowed
// body is a stub carrying `data.elided`. The durable artifact still holds the
// original, so recall and search read those bodies back through the persistence
// service instead of rendering the stub.

/** Seqs read back per persistence call, bounding one hydration's peak memory. */
const HYDRATE_CHUNK = 2000;

/** Whether one event carries a pruned body that must be read back from storage. */
function isElidedEvent(event) {
  const data = event?.data;
  return data !== null && typeof data === "object" && data.elided === true;
}

/** The stored identity of a Session, or undefined when it has none. */
function sessionIdentity(session) {
  const id = session?.id ?? session?.header?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** Read stored originals for the given seqs, chunked; an unreadable artifact yields no entries. */
async function readStoredEvents(ctx, session, seqs) {
  const out = new Map();
  if (seqs.length === 0) return out;
  const persistence = ctx.get("sessionPersistence");
  if (persistence === undefined || typeof persistence.readEventSeqs !== "function") return out;
  const ownId = sessionIdentity(session);
  // A stub names the session whose artifact holds its original: its own, or the
  // parent a fork inherited it from.
  const groups = new Map();
  for (const seq of seqs) {
    const source = sessionEventAt(session, seq)?.data?.elidedFrom;
    const id = typeof source === "string" && source.length > 0 ? source : ownId;
    if (id === undefined) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(seq);
  }
  for (const [id, list] of groups) {
    for (let index = 0; index < list.length; index += HYDRATE_CHUNK) {
      let stored;
      try {
        stored = await persistence.readEventSeqs(id, list.slice(index, index + HYDRATE_CHUNK));
      } catch {
        continue;
      }
      for (const [seq, event] of stored) out.set(seq, event);
    }
  }
  return out;
}

/** Stored originals for those of the given seqs whose in-memory body is a stub. */
async function hydrateSeqs(ctx, session, seqs) {
  const elided = [];
  for (const seq of seqs) if (isElidedEvent(sessionEventAt(session, seq))) elided.push(seq);
  return readStoredEvents(ctx, session, elided);
}

// ── plugin:spill sibling projection ──────────────────────────────────────────
// A `plugin:spill` record is an ignorable plugin record (not a surface event),
// so `deriveEventMessage` returns null for it and the generic fallback would
// render it as one line of escaped JSON — useless for line-based paging. This
// projection decodes the record's `content` back to its real newlines so
// recall/search can window and match it line-wise.

/** The shared `plugin:spill` record type written by dsh-spill-policy. */
const SPILL_RECORD_TYPE = "plugin:spill";

/** Whether an event is a `plugin:spill` sibling record. */
function isSpillRecord(event) {
  return event !== undefined && event !== null && event.type === SPILL_RECORD_TYPE;
}

/** The decoded plain-text body of a spill record, or undefined when not one. */
function spillRecordBody(event) {
  if (!isSpillRecord(event)) return undefined;
  const data = event.data;
  if (data === null || typeof data !== "object" || typeof data.content !== "string") return undefined;
  return sanitize(data.content);
}

/** The tool name of a spill record, or undefined. */
function spillRecordToolName(event) {
  if (!isSpillRecord(event)) return undefined;
  const data = event.data;
  if (data === null || typeof data !== "object" || typeof data.toolName !== "string") return undefined;
  return data.toolName.length > 0 ? data.toolName : undefined;
}

/** The callId of a spill record, or undefined. */
function spillRecordCallId(event) {
  if (!isSpillRecord(event)) return undefined;
  const data = event.data;
  if (data === null || typeof data !== "object" || typeof data.callId !== "string") return undefined;
  return data.callId.length > 0 ? data.callId : undefined;
}

// ── vendored recall core ────────────────────────────────────────────────────

/** Widest single range accepted from one selection, bounding expansion work. */
const MAX_RECALL_SPAN = 1000;

/** Parse one seq selection string into ordered inclusive ranges. */
function parseSeqSpec(input) {
  const selections = [];
  const errors = [];
  const raw = String(input ?? "").trim();
  if (raw.length === 0) return { selections, errors: ["missing seq selection"] };
  for (const part of raw.split(",")) {
    let token = part.trim();
    if (token.length === 0) continue;
    token = token.replace(/^\((.*)\)$/u, "$1").trim();
    const match = /^(?:seqs?\s+)?(\d+)(?:\s*-\s*(\d+))?$/iu.exec(token);
    if (match === null) {
      errors.push(`invalid seq selection "${part}"`);
      continue;
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (end < start) {
      errors.push(`invalid seq range "${part}" (end before start)`);
      continue;
    }
    if (end - start + 1 > MAX_RECALL_SPAN) {
      errors.push(`seq range "${part}" is wider than the ${MAX_RECALL_SPAN}-seq limit`);
      continue;
    }
    selections.push({ start, end });
  }
  return { selections, errors };
}

/** Project one derived message into plain text, keeping everything. */
function projectMessageText(message) {
  const parts = [];
  for (const block of message.content) {
    switch (block.type) {
      case "text":
        if (block.text !== undefined && block.text.length > 0) parts.push(sanitize(block.text));
        break;
      case "reasoning":
        if (block.text !== undefined && block.text.length > 0) parts.push(`[reasoning]\n${sanitize(block.text)}`);
        break;
      case "tool-call":
        parts.push(`[tool-call ${block.name ?? "unknown"}]\n${sanitize(block.arguments ?? "")}`);
        break;
      case "tool-result":
        parts.push(`[tool-result]\n${projectToolResultText(block.content ?? [])}`);
        break;
      case "image":
        parts.push("[image]");
        break;
      case "document":
        parts.push("[document]");
        break;
      default:
        parts.push(`[${String(block.type)}]`);
    }
  }
  return parts.join("\n");
}

/** Expand ordered selections into a deduplicated ordered seq list. */
function expandSelections(selections) {
  const seqs = [];
  const seen = new Set();
  for (const { start, end } of selections) {
    for (let seq = start; seq <= end; seq += 1) {
      if (seen.has(seq)) continue;
      seen.add(seq);
      seqs.push(seq);
    }
  }
  return seqs;
}

/** Collect the durable seqs of every landed compaction checkpoint node. */
function findCheckpointSeqs(session) {
  const seqs = [];
  for (const event of sessionLog(session)) {
    if (event.type === "user/message" && isCheckpointSource(event.data?.source)) seqs.push(event.seq);
  }
  return seqs;
}

/** The seq of the `plugin:spill` sibling whose callId matches, or undefined. */
function findSpillSeqByCallId(session, callId) {
  if (callId === undefined || callId === "") return undefined;
  for (const event of sessionLog(session)) {
    if (isSpillRecord(event) && spillRecordCallId(event) === callId) return event.seq;
  }
  return undefined;
}

/** Resolve one typed recall reference into inclusive seq ranges. */
function resolveRecallReference(session, type, id) {
  const raw = String(id ?? "").trim();
  if (type === "seq") return parseSeqSpec(raw);
  if (type === "result") {
    const token = raw.replace(/^\((.*)\)$/u, "$1").trim().replace(/^result\s+/iu, "");
    const match = /^(\d+)$/u.exec(token);
    if (match === null) return { selections: [], errors: [`invalid result reference "${id}" (expected a seq like "3" or "result 3")`] };
    const seq = Number(match[1]);
    const event = sessionEventAt(session, seq);
    if (event === undefined || event.seq !== seq) return { selections: [], errors: [`result seq ${seq} not found in this session`] };
    if (event.type !== "tool/result") return { selections: [], errors: [`seq ${seq} is not a tool result (it is ${event.type})`] };
    // A tool/result whose content was spilled resolves through its callId to
    // the `plugin:spill` sibling that holds the full output. When a sibling
    // exists, recall that instead of the (hint-only) result.
    const callId = event.data?.message?.toolCallId;
    const siblingSeq = findSpillSeqByCallId(session, callId);
    if (siblingSeq !== undefined) return { selections: [{ start: siblingSeq, end: siblingSeq }], errors: [] };
    return { selections: [{ start: seq, end: seq }], errors: [] };
  }
  if (type === "checkpoint") {
    const token = raw.replace(/^\((.*)\)$/u, "$1").trim();
    const bySeq = /^seqs?\s+(\d+)$/iu.exec(token);
    if (bySeq !== null) {
      const seq = Number(bySeq[1]);
      const event = sessionEventAt(session, seq);
      if (event === undefined || event.seq !== seq) return { selections: [], errors: [`checkpoint seq ${seq} not found in this session`] };
      if (!isCheckpointSource(event.data?.source)) return { selections: [], errors: [`seq ${seq} is not a checkpoint node`] };
      return { selections: [{ start: seq, end: seq }], errors: [] };
    }
    const ordinal = token.replace(/^checkpoint\s+/iu, "");
    const match = /^(\d+)$/u.exec(ordinal);
    if (match === null) return { selections: [], errors: [`invalid checkpoint reference "${id}" (expected an ordinal like "1" or "checkpoint 1", or a "seq N" pointer)`] };
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index) || index < 1) return { selections: [], errors: [`invalid checkpoint ordinal "${id}"`] };
    const checkpointSeqs = findCheckpointSeqs(session);
    const seq = checkpointSeqs[index - 1];
    if (seq === undefined) return { selections: [], errors: [`checkpoint ${index} not found (this session has ${checkpointSeqs.length} checkpoint(s))`] };
    return { selections: [{ start: seq, end: seq }], errors: [] };
  }
  return { selections: [], errors: [`invalid recall type "${String(type)}" (expected "seq", "result", or "checkpoint")`] };
}

/**
 * Window one recalled event's body with line-based `offset`/`limit` (both
 * 1-based inclusive semantics mirroring the read tool). Returns
 * `{ text, truncated }` where `truncated` is true when the body was cut and
 * the caller must show a continuation marker. A single requested event may be
 * paged; when several seqs are requested the window applies per event.
 */
function windowBody(body, offset, limit) {
  if ((offset === undefined || offset === null) && (limit === undefined || limit === null)) {
    return { text: body, truncated: false };
  }
  const lines = body.split("\n");
  const from = Number.isInteger(offset) && offset > 0 ? offset : 1;
  const hasLimit = Number.isInteger(limit) && limit > 0;
  const to = hasLimit ? from + limit - 1 : lines.length;
  const cut = hasLimit ? Math.max(0, lines.length - to) : 0;
  const windowed = lines.slice(from - 1, to);
  const truncated = hasLimit && to < lines.length;
  let text = windowed.join("\n");
  if (truncated) text += `\n[... ${cut} more line${cut === 1 ? "" : "s"} not shown; use recall with a larger limit or a later offset]`;
  return { text, truncated };
}

/** Recall the full original content of the requested seqs from one session. */
function recallSession(session, selections, config, overrides) {
  const requested = expandSelections(selections);
  const entries = [];
  const seqs = [];
  let missing = 0;
  for (let index = 0; index < requested.length; index += 1) {
    const seq = requested[index];
    const event = overrides?.get(seq) ?? sessionEventAt(session, seq);
    if (event === undefined || event.seq !== seq) {
      missing += 1;
      entries.push({ seq, text: `[seq ${seq}: not found in this session]` });
      continue;
    }
    // A spill sibling is projected through its decoded content (real newlines),
    // so line-based paging works on it; everything else uses the message/JSON
    // fallback as before.
    const spillBody = spillRecordBody(event);
    let body;
    if (spillBody !== undefined) {
      body = `[seq ${seq}: plugin:spill ${spillRecordToolName(event) ?? "tool"}]\n${spillBody}`;
    } else {
      const message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(event) : null;
      body = message !== null
        ? `[seq ${seq}: ${message.role}]\n${projectMessageText(message)}`
        : `[seq ${seq}: ${event.type}]\n${JSON.stringify(event.data)}`;
    }
    const windowed = windowBody(body, config.offset, config.limit);
    entries.push({ seq, text: windowed.text, truncated: windowed.truncated });
    seqs.push(seq);
  }
  const truncated = entries.some((entry) => entry.truncated);
  return {
    text: entries.map((entry) => entry.text).join("\n\n"),
    entries,
    seqs,
    recalled: seqs.length,
    missing,
    skipped: 0,
    truncated,
    tokens: entries.reduce((total, entry) => total + estimateEntryTokens(entry.text), 0)
  };
}

// ── vendored search core ────────────────────────────────────────────────────
/** A search pattern that cannot be compiled into a regular expression. */
class InvalidSearchPatternError extends Error {
  constructor(source, reason) {
    super(`invalid search pattern ${JSON.stringify(String(source))}: ${reason}`);
    this.source = String(source);
  }
}

/** Compile one search pattern: case-insensitive, Unicode-aware regex. */
function compileSearchPattern(source) {
  const trimmed = String(source ?? "").trim();
  if (trimmed.length === 0) throw new InvalidSearchPatternError(source, "pattern is empty");
  try {
    return new RegExp(trimmed, "iu");
  } catch (error) {
    throw new InvalidSearchPatternError(source, error instanceof Error ? error.message : String(error));
  }
}

/** One index label for a matching event: tool name for tool rows, role otherwise. */
function searchEventLabel(session, events, seq, event, message) {
  // A spill sibling is labeled by its own tool name (its message is null).
  const spillTool = spillRecordToolName(event);
  if (spillTool !== undefined) return spillTool;
  const blocks = message !== null && Array.isArray(message.content) ? message.content : [];
  const toolCallBlock = blocks.find((block) => block.type === "tool-call");
  if (event.type === "tool/call" || toolCallBlock !== undefined) {
    const name = toolCallBlock !== undefined ? toolCallBlock.name : event.data?.name;
    return name !== undefined && name !== "" ? String(name) : "tool-call";
  }
  const toolResultBlock = blocks.find((block) => block.type === "tool-result");
  if (event.type === "tool/result" || toolResultBlock !== undefined) {
    let callId = toolResultBlock !== undefined && toolResultBlock.toolCallId !== undefined
      ? toolResultBlock.toolCallId
      : event.data?.message?.source?.callId ?? event.data?.callId;
    if (callId !== undefined && callId !== "") {
      for (let earlier = 0; earlier < seq; earlier += 1) {
        const earlierEvent = events[earlier];
        if (earlierEvent === undefined || earlierEvent.seq !== earlier) continue;
        const earlierMessage = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(earlierEvent) : null;
        if (earlierMessage === null || !Array.isArray(earlierMessage.content)) continue;
        const matching = earlierMessage.content.find((block) => block.type === "tool-call" && (block.toolCallId ?? block.id) === callId);
        if (matching !== undefined) return matching.name !== undefined && matching.name !== "" ? String(matching.name) : "tool-call";
      }
    }
    return "tool-result";
  }
  if (message !== null && message.role !== undefined && message.role !== "") return String(message.role);
  return String(event.type);
}

/** Widest one search snippet in characters: context before + match + context after. */
const SNIPPET_MAX_CHARS = 120;

/**
 * Most snippets listed per matching event. The rest are not lost — the event is
 * restored in full with `recall`, and the listing marks how many were left out.
 */
const SNIPPET_MAX_PER_HIT = 3;

/** Collapse runs of blanks so one excerpt stays on one output line. */
function collapseBlanks(text) {
  return text.replace(/[ \t\f\v]+/gu, " ").trim();
}

/**
 * One `before…match…after` excerpt of `line` around the match at `index`, cut to
 * {@link SNIPPET_MAX_CHARS} characters with an ellipsis on every cut edge.
 * Returns the excerpt plus the index just past its window, so a caller can skip
 * later matches that are already visible inside it.
 */
function matchSnippet(line, index, length) {
  const width = Math.max(length, 1);
  if (width >= SNIPPET_MAX_CHARS) {
    const cut = collapseBlanks(line.slice(index, index + SNIPPET_MAX_CHARS));
    return { text: `${index > 0 ? "…" : ""}${cut}…`, end: index + width };
  }
  const room = SNIPPET_MAX_CHARS - width;
  let start = Math.max(0, index - Math.floor(room / 2));
  let end = Math.min(line.length, start + width + room);
  start = Math.max(0, end - width - room);
  const body = collapseBlanks(line.slice(start, end));
  return { text: `${start > 0 ? "…" : ""}${body}${end < line.length ? "…" : ""}`, end };
}

/** Every distinct excerpt on one line: one per match not already covered by an earlier window. */
function lineSnippets(line, matchAllPattern) {
  const snippets = [];
  let coveredUntil = -1;
  for (const match of line.matchAll(matchAllPattern)) {
    const index = match.index ?? 0;
    if (index < coveredUntil) continue;
    const snippet = matchSnippet(line, index, match[0].length);
    snippets.push(snippet.text);
    coveredUntil = snippet.end;
  }
  return snippets;
}

/**
 * Count the pattern occurrences in one event body and excerpt every matching
 * line, so each hit carries both its total occurrence count and the context of
 * every distinct fragment. Snippets are grouped per line: one line can hold
 * several non-overlapping fragments.
 */
function bodyMatches(body, matchAllPattern) {
  let count = 0;
  const perLine = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    let matchedHere = false;
    for (const _match of lines[i].matchAll(matchAllPattern)) {
      count += 1;
      matchedHere = true;
    }
    if (!matchedHere) continue;
    perLine.push({ line: i + 1, snippets: lineSnippets(lines[i], matchAllPattern) });
  }
  return { count, perLine };
}

/**
 * Up to {@link SNIPPET_MAX_PER_HIT} rendered snippets: first one from each
 * matching line in document order, then the remaining fragments of those lines
 * when the event has fewer matching lines than slots. Spreading over lines keeps
 * a minified one-line event from spending the whole allowance on its first
 * line, while the second pass still shows several fragments of a single long
 * line. Returns the rendered lines plus how many snippets were left out.
 */
function selectSnippets(perLine) {
  const total = perLine.reduce((sum, entry) => sum + entry.snippets.length, 0);
  const picked = [];
  for (const entry of perLine) {
    if (picked.length >= SNIPPET_MAX_PER_HIT) break;
    picked.push(` ${entry.line}: ${entry.snippets[0]}`);
  }
  if (picked.length < SNIPPET_MAX_PER_HIT) {
    for (const entry of perLine) {
      for (const snippet of entry.snippets.slice(1)) {
        if (picked.length >= SNIPPET_MAX_PER_HIT) break;
        picked.push(` ${entry.line}: ${snippet}`);
      }
      if (picked.length >= SNIPPET_MAX_PER_HIT) break;
    }
  }
  return { snippets: picked, omitted: total - picked.length };
}

/** Match one event body against the compiled pattern; undefined when it does not match. */
function matchEventBody(session, events, seq, event, matchAllPattern) {
  // A spill sibling is matched against its decoded content so a needle buried
  // in a spilled blob is found (and the model never saw it inline).
  const spillBody = spillRecordBody(event);
  let body;
  let label;
  if (spillBody !== undefined) {
    body = spillBody;
    label = spillRecordToolName(event) ?? "plugin:spill";
  } else {
    const message = typeof session.deriveEventMessage === "function" ? session.deriveEventMessage(event) : null;
    body = message !== null
      ? projectMessageText(message)
      : `[${event.type}]\n${JSON.stringify(event.data ?? null)}`;
    label = searchEventLabel(session, events, seq, event, message);
  }
  const { count, perLine } = bodyMatches(body, matchAllPattern);
  if (count === 0) return undefined;
  return { label, count, perLine };
}

/**
 * Search one session's log for matching events, freshest first, as an index.
 *
 * Bodies still held in memory are matched directly; bodies pruned to stubs are
 * read back from the durable artifact in chunks and matched there, so a search
 * covers the whole log without materializing it.
 */
async function searchSession(ctx, session, patternSource, config) {
  const pattern = compileSearchPattern(patternSource);
  const matchAllPattern = new RegExp(pattern.source, `${pattern.flags}g`);
  const events = sessionLog(session);
  const hits = [];
  let totalMatches = 0;
  let totalOccurrences = 0;
  let omitted = 0;
  const record = (seq, event) => {
    const matched = matchEventBody(session, events, seq, event, matchAllPattern);
    if (matched === undefined) return;
    totalMatches += 1;
    totalOccurrences += matched.count;
    const selected = selectSnippets(matched.perLine);
    omitted += selected.omitted;
    const block = [`[seq ${seq}: ${matched.label}] - ${matched.count} match${matched.count === 1 ? "" : "es"}`, ...selected.snippets];
    // The marker alone states the cut: three snippets are listed above it, so
    // "how many of how many" would repeat what the reader can already count.
    if (selected.omitted > 0) block.push(` …(+${selected.omitted} more snippet${selected.omitted === 1 ? "" : "s"})`);
    hits.push({ seq, kind: matched.label, text: block.join("\n") });
  };
  const elidedSeqs = [];
  for (let seq = events.length - 1; seq >= 0; seq -= 1) {
    const event = events[seq];
    if (event === undefined || event.seq !== seq) continue;
    if (isElidedEvent(event)) {
      elidedSeqs.push(seq);
      continue;
    }
    record(seq, event);
  }
  const stored = await readStoredEvents(ctx, session, elidedSeqs);
  for (const [seq, event] of stored) record(seq, event);
  hits.sort((left, right) => right.seq - left.seq);
  const lines = [
    `[search "${pattern.source}": ${totalMatches} matching event(s), ${totalOccurrences} match${totalOccurrences === 1 ? "" : "es"}]`,
    ...hits.map((hit) => hit.text)
  ];
  if (hits.length > 0) lines.push("[use recall with a (seq N) pointer to restore any hit's full original content]");
  // A hit is a header line plus its indented snippet lines, so hits are joined
  // with a single newline: the indent already separates one hit from the next,
  // and a blank line between them would only double the listing's height.
  const text = lines.join("\n");
  return {
    pattern: pattern.source,
    totalMatches,
    totalOccurrences,
    hits,
    omitted,
    truncated: false,
    tokens: hits.reduce((total, hit) => total + estimateEntryTokens(hit.text), 0),
    text
  };
}

// ── tool definitions (dependency-free) ──────────────────────────────────────

const RECALL_DESCRIPTION = "Restore the exact original content of earlier events in THIS conversation by a typed reference. type=\"seq\" with a seq selection id (\"3-7,15\", \"seq 12\", \"seqs 3-7\" — the checkpoint marker forms) restores those events; type=\"result\" with the \"result N\" pointer from a tool-call one-liner (\"result 3\" or \"3\") restores that tool result (resolving through to the full spilled content when the result was spilled); type=\"checkpoint\" with an ordinal (\"1\" = oldest, as in a \"[checkpoint N]\" elision line) or a \"seq N\" pointer restores that full checkpoint. The durable log is append-only, so recalled content is always the original tokens. Optional line-based paging: pass limit (lines per event) and/or offset (1-based first line) to window a large event; a windowed recall is marked as partial, so page again with a larger limit or later offset to read the rest. To find events by keyword or regex instead, use the search tool.";

const SEARCH_DESCRIPTION = "Search THIS conversation's durable event log by keyword or regular expression (case-insensitive, Unicode-aware). Every event ever recorded is searchable, including content elided or truncated by compaction checkpoints and full outputs spilled into the log — the log is append-only and untouched. Returns one block per matching event, freshest first: a `[seq N: <label>] - K match(es)` header followed by up to three indented `<line>: <snippet>` lines, where the snippet is the text around the match (up to ~120 characters, with … marking a cut edge) and `<line>` is its 1-based line number in that event, so you can page straight to it with recall's offset. Snippets are taken from distinct lines where possible; a block with more matches than that ends with `…(+N more snippets)`. There are no hit caps or token budgets. Then call recall with a (seq N) pointer to restore any hit's full exact original content. Escape regex special characters(e.g. use \\\\( for a literal parenthesis).";

const RECALL_OUTPUT = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      text: { type: "string" },
      recalled: { type: "integer" },
      missing: { type: "integer" },
      skipped: { type: "integer" },
      truncated: { type: "boolean" },
      tokens: { type: "integer" }
    },
    required: ["text", "recalled", "missing", "skipped", "truncated", "tokens"]
  },
  render: (_args, value) => [{ type: "text", text: value.text }]
};

const SEARCH_OUTPUT = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      text: { type: "string" },
      pattern: { type: "string" },
      totalMatches: { type: "integer" },
      totalOccurrences: { type: "integer" },
      omitted: { type: "integer" },
      truncated: { type: "boolean" },
      tokens: { type: "integer" }
    },
    required: ["text", "pattern", "totalMatches", "totalOccurrences", "omitted", "truncated", "tokens"]
  },
  render: (_args, value) => [{ type: "text", text: value.text }]
};

/** Resolve the tool plugin configuration: no limits remain; accept any config silently. */
function resolveConfig(config = {}) {
  return {};
}

/** Shared execution of one typed recall request against the calling agent. */
async function executeRecall(ctx, exec, type, id, offset, limit) {
  const agent = exec.agent;
  if (agent === undefined) throw new HarnessError("recall requires a calling agent with a session", "RECALL_AGENT_REQUIRED");
  const { selections, errors } = resolveRecallReference(agent.session, type, id);
  if (errors.length > 0) throw new HarnessError(`invalid ${type} recall: ${errors.join("; ")}`, "RECALL_INVALID_SELECTION");
  const overrides = await hydrateSeqs(ctx, agent.session, expandSelections(selections));
  const recalled = recallSession(agent.session, selections, { offset, limit }, overrides);
  return {
    text: recalled.text,
    recalled: recalled.recalled,
    missing: recalled.missing,
    skipped: recalled.skipped,
    truncated: recalled.truncated,
    tokens: recalled.tokens
  };
}

/** Build the typed `recall` tool definition against one resolved config. */
function defineRecallTool(ctx, resolved) {
  return {
    name: "recall",
    description: RECALL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["seq", "result", "checkpoint"],
          description: 'Reference type: "seq" for events by sequence number, "result" for a tool result by its `result N` pointer, "checkpoint" for a whole checkpoint by ordinal or seq.'
        },
        id: {
          type: "string",
          description: 'Type-dependent reference: "3-7,15" / "seq 12" for seq; "result 3" or "3" for result; "1" / "checkpoint 1" or "seq 12345" for checkpoint.'
        },
        offset: {
          type: "integer",
          description: "Optional 1-based first line to return for each recalled event (line-based paging)."
        },
        limit: {
          type: "integer",
          description: "Optional maximum number of lines to return for each recalled event; a windowed recall is marked partial, so page again to read the rest."
        }
      },
      required: ["type", "id"]
    },
    output: RECALL_OUTPUT,
    execute: (args, exec) => executeRecall(ctx, exec, args.type, args.id, args.offset, args.limit),
    presentCall: (args) => ({
      card: "generic",
      title: "Recall events",
      kind: "read",
      rawInput: `${args.type} ${args.id}`
    })
  };
}

/** Build the `search` (grep) tool definition against one resolved config. */
function defineSearchTool(ctx, resolved) {
  return {
    name: "search",
    description: SEARCH_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Keyword or regular expression to search for (case-insensitive). Escape regex special characters."
        }
      },
      required: ["pattern"]
    },
    output: SEARCH_OUTPUT,
    async execute(args, exec) {
      const agent = exec.agent;
      if (agent === undefined) throw new HarnessError("search requires a calling agent with a session", "RECALL_AGENT_REQUIRED");
      let result;
      try {
        result = await searchSession(ctx, agent.session, args.pattern, resolved);
      } catch (error) {
        if (error instanceof InvalidSearchPatternError) throw new HarnessError(error.message, "SEARCH_INVALID_PATTERN", { cause: error });
        throw error;
      }
      return {
        text: result.text,
        pattern: result.pattern,
        totalMatches: result.totalMatches,
        totalOccurrences: result.totalOccurrences,
        omitted: result.omitted,
        truncated: result.truncated,
        tokens: result.tokens
      };
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Search history",
      kind: "read",
      rawInput: args.pattern
    })
  };
}

/**
 * Register the recall tools (`recall` restore + `search` grep).
 * @param ctx - context carrying the tools service.
 * @param config - accepted silently and ignored (no limits remain).
 * @returns the installed registrations' combined disposer.
 */
/** Text of the system-prompt hint about restoring compacted content. */
const RECALL_HINT_TEXT =
  "Folded `seq`/`result`/`checkpoint` content may be restored in full using tools `recall` by id or `search` by keyword — `search` returns an untruncated (seq N) index with a few snippets per match; don't guess. Large spilled outputs are recalled by seq; page them with recall's limit/offset. When a tool call you already made has been folded (its row reads `* name \"...\" (seq N -> result M)`), read that result back with `recall type=\"result\" id=\"M\"` instead of running the command again.";

/** Execute one grep-based `/recall` request against the calling agent's session. */
async function executeRecallCommand(ctx, invocation, appendPluginRecord) {
  const pattern = String(invocation.rawInput ?? "").trim();
  if (pattern.length === 0) return { kind: "error", text: "Usage: /recall <keyword|regex>" };
  let result;
  try {
    result = await searchSession(ctx, invocation.agent.session, pattern, {});
  } catch (error) {
    if (error instanceof InvalidSearchPatternError) return { kind: "error", text: error.message };
    throw error;
  }
  if (result.totalMatches === 0) return { kind: "error", text: `No matching events for "${pattern}".` };
  const opts = { surfaceOp: "append", sourceEventSeqs: result.hits.map((hit) => hit.seq) };
  let text = result.text;
  if (estimateEntryTokens(result.text) > 1000) {
    // Spill the large index to a plugin:spill sibling instead of a file
    // artifact: the sibling lives in the durable log (survives compaction and
    // fork/resume) and is recalled by seq, so the spill-store file dependency
    // is gone. On any failure the full index stays inline (never lose data).
    try {
      const session = invocation.agent.session;
      if (typeof appendPluginRecord !== "function" || session === undefined || session === null) {
        throw new Error("dsh-session appendPluginRecord unavailable");
      }
      const seq = await invocation.agent.runMaintenance(() => appendPluginRecord(session, "plugin:spill", {
        toolName: "command-recall",
        callId: String(invocation.commandId ?? ""),
        content: result.text
      }));
      text = `(Full formatted result stored at seq ${seq}; recall it with recall type="seq" id="${seq}")`;
    } catch (error) {
      // Spill unavailable: keep the full index text inline (never lose data).
      text = result.text;
    }
  }
  try {
    await invocation.agent.runMaintenance(() => {
      return invocation.agent.session.append("user/message", {
        id: crypto.randomUUID(),
        role: "user",
        content: [{ type: "text", text }],
        source: { kind: "plugin:recall", form: "recall" }
      }, opts);
    });
  } catch (error) {
    return { kind: "error", text: error instanceof Error ? error.message : String(error) };
  }
  return { kind: "success", text: `Found ${result.totalMatches} matching event(s) (~${result.tokens} tokens).` };
}

function apply(ctx, config) {
  const resolved = resolveConfig(config);
  // Resolve @deepseek-ai/dsh-session's appendPluginRecord lazily through the
  // composition loader so this package stays dependency-free (the same pattern
  // dsh-compaction-micro uses for its tool-pairing oracle). Used by /recall to
  // spill a large index to a plugin:spill sibling instead of a file artifact.
  let appendPluginRecordPromise;
  const resolveAppendPluginRecord = () => {
    if (appendPluginRecordPromise === undefined) {
      appendPluginRecordPromise = Promise.resolve().then(async () => {
        const loader = ctx.loader;
        if (loader === undefined || loader === null || typeof loader.import !== "function") return undefined;
        const mod = await loader.import("@deepseek-ai/dsh-session");
        return mod !== null && mod !== void 0 && typeof mod.appendPluginRecord === "function" ? mod.appendPluginRecord : undefined;
      }).catch(() => undefined);
    }
    return appendPluginRecordPromise;
  };
  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(defineRecallTool(ctx, resolved)),
      ctx.tools.register(defineSearchTool(ctx, resolved)),
      ctx.commands.register({
        name: "recall",
        description: "Search earlier conversation history by keyword or regex",
        handler: async (invocation) => {
          const appendPluginRecord = await resolveAppendPluginRecord();
          return executeRecallCommand(ctx, invocation, appendPluginRecord);
        }
      })
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  });
  // Inject a short hint into the assembled system prompt so the model knows
  // compacted content is restorable via recall/search (see header comment).
  ctx.on("system-prompt/assemble", async (assembly, _context, next) => {
    if (Array.isArray(assembly.sections)) {
      // `order` must be finite: the session store snapshots events with strict
      // JSON rules since 0.3.0, and an undefined order makes the whole
      // system/message event unserializable. 10300 keeps the hint last.
      assembly.sections.push({ name: "recall-hint", text: RECALL_HINT_TEXT, order: 10300 });
    }
    return next();
  });
}
export { apply, inject, name };