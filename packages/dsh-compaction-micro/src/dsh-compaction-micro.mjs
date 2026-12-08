// micro-compaction.js
// Cordis plugin: per-request trajectory re-composition.
//
// After every completed agent request (anchored on the `turn/end` event), every
// assistant-turn session since our last content re-installation is re-composed
// into a compact, recall-linked view. Each session (a contiguous run of
// assistant/message and tool/result nodes) is folded by its own replace, so
// user messages and injected frames between sessions stay live:
//   - tool calls      -> `* name "description" (seq N -> result M)`  (name plus
//                        the model-authored `description` from the arguments,
//                        when present; no raw argument blobs). `-> result M` is
//                        the pointer to the result row this fold shadows. A call
//                        whose result carried the structured `isError` flag gets
//                        a `, fail` marker so the model still sees the call was
//                        attempted and did not succeed.
//   - tool results    -> every folded result row keeps a pointer line of its
//                        own, `* tool-result (seq N)`; the body is never
//                        inlined (removing it is what the fold is for — recall
//                        recovers it), and the call row above carries
//                        `-> result M` when the pair lies in the same fold. A
//                        result whose call row is outside the range (its call
//                        was folded in an earlier pass) is still pointed at.
//   - reasoning       -> dropped
//   - assistant text  -> kept verbatim, back-linked with `(seq N)`
//   - user attachments -> media/documents/other blocks in every REAL user message
//                        the agent has already passed (source.kind === "user",
//                        with a subsequent assistant/tool node after it) are folded
//                        into `[image] (seq N)` / `[document] (seq N)` /
//                        `[<type>] (seq N)` links, text kept verbatim. Injected
//                        frames and the last (not-yet-answered) user message stay
//                        live.
// The boundary is OUR nearest replacement (`user/message` with
// `source.kind === "plugin:dsh-compaction-micro"`); everything at or before it is
// already folded and never re-wrapped. User messages, injected frames
// (workspace instructions, skill catalog, system-prompt snapshots, prior
// checkpoints) and earlier compaction replacements are left as live surface
// nodes, so the injecting plugins keep seeing their original messages and never
// re-inject. The replacement is emitted as a plugin-authored user message whose
// content is the folded assistant run.
//
// No truncation, no token budgets, no checkpoint framing: the result is a
// plain re-composed context — nothing but elision plus recall links. The
// durable append-only event log is never mutated, so everything cut is
// recoverable through the `recall` / `search` tools.
//
// A turn that ended abnormally — `error`, `max-tokens` ("Output token limit
// reached"), `aborted`, or `blocked` — or a completed turn whose last assistant
// message is reasoning-only keeps its reasoning live: the turn/end handler
// skips compaction entirely on such ends, so a problematic turn's chain of
// thought always survives for a "Continue" prompt. Reasoning removal is owned
// by the `intermediateFold` flag; there is no separate abnormal-fold path.
//
// ── mid-turn firing (agents/pre-step) ─────────────────────────────────────────
// A long agent turn never fires `turn/end`, so `dsh-compaction-basic` (a lossy
// LLM summarization) could fire first at `agent/pre-step` and destroy the
// model's working reasoning. This plugin now ALSO listens at `agent/pre-step`
// (the same event basic uses) and, when the surface crosses a configurable
// pressure threshold, structurally folds the OLDEST foldable content of the
// current turn into a one-liner checkpoint — always BEFORE basic runs, because
// the host-plane listener registers ahead of the preset-plane basic listener
// (`{ prepend: true }` as belt-and-suspenders) and the fold commits
// synchronously inside the handler, so basic's own pressure measurement on the
// same step observes the post-fold surface.
//
// The fold at pre-step is deliberately SYNCHRONOUS (no `queueMicrotask`
// deferral like the `turn/end` path): at pre-step no `session.append` is
// mid-publish, so direct appends are legal, and deferring to a microtask would
// let basic's handler measure the PRE-fold surface and double-compact. The
// `turn/end` path keeps its microtask deferral because `session/event` fires
// INSIDE `session.append(...)` where reentrant appends are banned.
//
// Trigger (both conditions, Q26):
//   microThreshold = floor(min(W*thresholdRatio, W − maxTokens − headroomTokens)) − chunkTokens
//   W/maxTokens come from the harness (llm.resolveModelInfo + the durable
//   request header), with the SAME thresholdRatio/headroomTokens knob names and
//   defaults as dsh-compaction-basic, so both compactors configure alike and
//   micro always fires exactly one `chunkTokens` budget earlier.
//   skip-guard: `foldableChunks >= 1` AND at least one `chunkTokens` worth of
//   absorbable content before the lock line. Both are derived from lockedChunks.
//
// Chunk accounting vs folding — two separate concerns:
//
//   ACCOUNTING measures how much dialogue has been lived through, so it runs over
//   the WHOLE surface from its first node: every surface node is weighed and
//   sliced into `chunkTokens` chunks from the start. A node weighs its rendered
//   price, except a plugin checkpoint, which weighs the ORIGINAL mass of what it
//   folded (`meta.tokens`) — so a fold swaps content for a checkpoint of equal
//   weight and the grid does not move. The chunk grid is quantized: with
//   `complete = floor(total / chunkTokens)` whole chunks lived through, the LOCK
//   LINE sits on a grid boundary, `lockStart = (complete - lockedChunks) *
//   chunkTokens`, so it moves in steps of exactly one chunk and never lands
//   inside one. The locked window is everything from `lockStart` to the tail:
//   `lockedChunks` whole chunks plus the partial chunk above them
//   (`lockedChunks = 1` by default, i.e. one full chunk plus the remainder,
//   exactly one chunk when the remainder is zero). A pass folds only nodes that
//   END before the lock line, so every fold frees at least one whole chunk and
//   the locked window never drops below `chunkTokens`. Accounting folds nothing
//   and never re-folds a full fold; it only answers "may this pass run" and
//   "where does it stop".
//
//   FOLDING only touches ABSORBABLE content that starts before the lock line:
//   foldable nodes (`assistant/message`, `tool/result`) plus this plugin's own
//   REASONING (intermediateFold) checkpoints, all of them after the nearest FULL
//   fold (phase "turn" or "session"). Full folds, real user messages and injected
//   frames inside that region are never shadowed. An intermediateFold checkpoint
//   is re-foldable under pressure because it is recompiled from its ORIGINAL
//   frames with full-fold semantics. A mid-turn checkpoint is NOT absorbable: its
//   content is already folded to pointers, so re-folding it reproduces the same
//   text and frees nothing (the 2026-12 no-op churn: 23 607 of 24 174 mid-turn
//   folds were byte-identical re-wraps). A mid-turn checkpoint therefore acts as
//   a segment barrier, and each pass folds only the fresh content that
//   accumulated after it. The span is split into contiguous runs at every real
//   user message, every injected frame and every mid-turn checkpoint (one
//   `replace` op can only shadow one contiguous seq range), and every qualifying
//   run is committed in the same pre-step, newest first. A run straddling the lock
//   line is cut on a complete call → result pair (a dangling call at the boundary
//   is backed off one node and waits for its result).
//
// Checkpoint lifecycle (3.8): every replacement is a `micro-checkpoint` — its
// message carries `source.micro` metadata (phase, turn, seq span, tokens,
// folded counts). At the next normal `turn/end` the whole turn's checkpoint
// block plus its remaining live content is consolidated into ONE per-turn
// node, and that node's content follows the SAME fold semantics as every other
// fold (Q29): reasoning dropped, tool call/result folded to pointers,
// everything else kept verbatim — mid-turn checkpoints inside the span are
// already-compiled content and carry over verbatim in surface order. This caps
// checkpoint NODE overhead at O(turns) while keeping the concentrated content
// (user decision): a 15-fold turn ends as one node, not ~30K of one-liners
// (e2c13124 lesson: 47-58 folds → 101K tokens). The context grows gradually
// per turn; basic compaction remains the long-range backstop.
//
// Frame policy (3.9): old copies of injected frames (skill-catalog,
// agent-instructions, goal, runtime-context) are DELETED from the surface,
// keeping only the LATEST version per frame type; real user messages and
// non-dedupe live messages (agent-message relays, tool-jobs, session-reference,
// subagent-settled) always stay. The durable log is unchanged — recall works.
//
// Tool-pairing (3.10): a fold may only be committed where the engine's own
// balance contract holds — the cut before its first shadowed node and the cut
// after its last one must both be cuts the engine accepts (no tool call left
// unanswered across them). The predicates are `toolPairingBalancedBefore` /
// `toolPairingBalancedAfter` of `@deepseek-ai/dsh-compaction`, resolved at
// runtime through the composition loader (no dependency is added). The
// token-driven mid-turn end is snapped onto the nearest such cut, and every
// fold path (mid-turn, turn/end consolidation, per-session, frame policy,
// attachment) is floor-checked in `commitReplacement`/its own branch. Without
// the oracle nothing is folded: an unchecked boundary is the corruption this
// guard exists to prevent (a `tool/result` whose call the same fold removed
// leaves the surface uncuttable — see 3.5, which only guarded a trailing call
// row). Skipping a fold is recoverable; an orphan result is not.
//
// Result detection (3.11): the digest and the dangling-call guard read a tool
// result from its v4 shape — `deriveEventMessage` gives `tool/result` events a
// `role: "tool"` message with the answering `toolCallId` and the failure flag
// `isError` at the message level (the pre-v4 `role: "user"` /
// `content[0].type === "tool-result"` shape never occurs under v4: 2433 of 2433
// real result rows are `role: "tool"`, `content[0].type: "text"`). One helper,
// `toolResultOf`, is the single detector: it feeds the call -> result map (so
// call rows cite `-> result M` and result rows get their own
// `* tool-result (seq N)` line) and the 3.5 back-off. Before this fix the map
// was empty, so the digest cited calls with no result pointer and 3.5 was blind
// to results — the blindness that let a token-driven cut land inside a result
// run (the corruption 3.10 now floors). The detector is digest-side only: the
// 3.10 floor keeps its own authority at commit.
//
// The compiler is vendored (trimmed) from the upstream compaction compiler
// because preset-local plugin files are loaded dependency-free. Bump the `?v=`
// in the referencing row of agent.cordis.yml after editing this file.
//
// ── "saved tokens" is NET, the meter's freed figure is NET ──────────────────
// This plugin emits a `compaction/summary` event with `shadowedTokenCount` =
// Σ `estimateMessage` over the whole replaced span — the gross cost of the
// removed nodes, NOT subtracting the price of the new elide/replacement text.
// Each summary is bracketed by a v4 compaction lifecycle (`compaction/start`
// ... `compaction/end`, with `data.turn` = the OPEN turn of the session at
// commit time — `null` only between turns, a turn number for the mid-turn
// pre-step fold and the frame policy that follows it) so the strict read
// validation accepts it.
// That summary event MUST stay gross: the token-meter's surface fold subtracts
// the replacement itself (`deltaTokens = estimateMessage(replacement) −
// claim.tokens`), so a net summary would double-subtract. The plugin's own
// `saved N` log line, however, is now NET: it computes `netSaved =
// shadowedTokenCount − estimateMessage(replacementMessage)` in both the
// re-compose and attachment-fold branches, so the log no longer overstates
// freed space by the elide text's price and agrees with the meter's net figure.
// The token-meter computes the NET dominant figure: the projection fold
// (`foldSurfaceProjection` in @deepseek-ai/dsh-token-meter/lib/index.js) does
// `deltaTokens = estimateMessage(replacement) − claim.tokens`, and the
// positional fold (`foldSurfaceTokens` in lib/types/surface-fold.js) does
// `tokens(replacement) − Σ removed`. Both properly subtract the replacement
// text, and this plugin's vendored `estimateContent`/`estimateMessage`
// (`CHARS_PER_TOKEN=4`, `BLOCK_OVERHEAD=4`) exactly mirror the meter's, so the
// numbers agree. Net result: the "Messages"/`projectedTokens`/occupancy figures
// the UI uses DO account for the elide text, and the plugin's `saved N` log
// line now does too.
//
// ── live-turn floor (`keepLiveTurns`, default 1) ────────────────────────────
// A replacement is emitted as a `user/message`: `assistant/message` embeds its
// own stream and cannot carry `sourceEventSeqs`, so it cannot be a surface
// replacement. Folding every turn therefore leaves the request with no
// assistant message and no structured tool call, the model sees its own output
// only as user text and stops reproducing its own format. The newest
// `keepLiveTurns` completed turns stay unfolded at `turn/end`; older turns fold
// as before. `keepLiveTurns: 0` restores the previous fold-everything behavior.
//
// ── abnormal / reasoning-only turn behavior ─────────────────────────────────
// Reasoning removal is owned by the `intermediateFold` flag: the intermediate
// fold (when enabled) cleans the turn's reasoning during the run and keeps the
// last (problematic) step live as the tail for a "Continue". On an abnormal
// turn end (`error`, `max-tokens`, `aborted`, `blocked`) or a reasoning-only
// turn there is therefore nothing left to fold — the old `keepLastSession` /
// `runAbnormalFold` path was removed, so a problematic turn's reasoning ALWAYS
// stays live (especially with `intermediateFold` off). The `turn/end` handler
// skips compaction on such ends; normal turns still fold via `runCompaction`.
// The `compactOnAbnormal` config flag is retained only for config-surface
// compatibility and is now inert (no-op).
//
// ── breakdown log + whitespace normalization ────────────────────────────────
// The `re-composed N surface nodes ...` log line carries a per-kind breakdown
// with plain labels (no "folded/removed" synonyms): `(tool calls: K, tool
// results: R, reasoning blocks: X, text lines: L, media links: M)`. The counts
// come from `compileNodes`' returned `stats` (`tools`, `results`,
// `reasoningRemoved`, `text`, `media`) — `tools` counts call rows and `results`
// result rows (3.11), so `K` stays the call count it always was and `R` is the
// new, previously invisible half of the fold. Separately, `joinCompiledEntries`
// runs the output through
// `normalizeWhitespace`, which collapses runs of blank lines to one, trims
// trailing spaces/tabs per line, and drops leading/trailing blank lines —
// intra-line space runs are deliberately untouched so code/indentation in kept
// text is not mangled. This is purely cosmetic for the model (same content,
// tighter formatting, marginally fewer tokens); recall links and `(seq N)` refs
// are preserved.

const name = "dsh-compaction-micro";
// `llm`/`tokenMeter` mirror dsh-compaction-basic's inject list: mid-turn
// pressure needs the harness context window (resolveModelInfo) and the meter's
// measure() on the session surface. Both are host-plane rows in the base
// bundle, so the host-plane micro row resolves them the same way basic does.
const inject = ["sessions", "agents", "llm", "tokenMeter"];

// ── vendored compiler subset ────────────────────────────────────────────────

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Strip carriage returns, ANSI escapes, and control bytes (never truncates). */
function sanitize(text) {
  if (typeof text !== "string") return "";
  let out = text;
  if (out.includes("\r")) out = out.replaceAll("\r", "");
  if (out.includes("\x1b")) out = out.replace(ANSI_RE, "");
  return out.replace(CTRL_RE, "");
}

function seqRef(seq) {
  return `seq ${seq}`;
}

/**
 * Default key argument fields to prefer when a tool call carries no
 * model-authored `description`. These mirror the concrete target the GUI
 * surfaces as the tool's caption (e.g. `Glob "*.ts"`, `Read src/foo.ts`), so
 * the compacted one-liner names the actual pattern / file instead of hiding it
 * behind a bare tool name. `bash` is deliberately absent: it normally carries a
 * `description`, and falling back to the full `command` would be too long.
 *
 * Overridable per-tool through the `toolKeyArgFields` plugin config: set a tool
 * to a new array of field names to replace its defaults, or to `null` / `[]` to
 * drop its key-field fallback entirely (the tool then labels only via a
 * model-authored `description`).
 */
const DEFAULT_TOOL_KEY_ARG_FIELDS = Object.freeze({
  glob: Object.freeze(["pattern", "path"]),
  grep: Object.freeze(["pattern", "path"]),
  read: Object.freeze(["file_path"]),
  write: Object.freeze(["file_path"]),
  edit: Object.freeze(["file_path"]),
  read_image: Object.freeze(["file_path"]),
  str_replace_editor: Object.freeze(["path"])
});

/**
 * Resolve the `toolKeyArgFields` config: a per-tool override map merged over the
 * defaults. Each entry maps a tool name to an ordered array of argument-field
 * names to prefer (first present wins); `null` / `[]` removes that tool's
 * fallback. Returns a frozen merged map.
 * @param config - the raw plugin config.
 * @returns a frozen `{ [toolName]: string[] }` map.
 */
function resolveToolKeyArgFields(config) {
  const user = config && config.toolKeyArgFields;
  if (user === undefined || user === null) return DEFAULT_TOOL_KEY_ARG_FIELDS;
  if (typeof user !== "object" || Array.isArray(user)) {
    throw new Error("MicroCompactionConfig: toolKeyArgFields must be an object mapping tool name -> array of field names");
  }
  const merged = { ...DEFAULT_TOOL_KEY_ARG_FIELDS };
  for (const [tool, fields] of Object.entries(user)) {
    if (fields === null || fields === undefined) {
      delete merged[tool];
      continue;
    }
    if (!Array.isArray(fields) || !fields.every((f) => typeof f === "string")) {
      throw new Error(`MicroCompactionConfig: toolKeyArgFields[${tool}] must be an array of field-name strings`);
    }
    merged[tool] = Object.freeze([...fields]);
  }
  return Object.freeze(merged);
}

/**
 * Build the compact label for a tool-call block from its raw JSON arguments
 * string. Resolves in three steps:
 *   1. When the tool is in `toolKeyArgFields`, prefer its first present key
 *      field (pattern for glob/grep, file path for read/write/edit) — the same
 *      primary the GUI surfaces as the caption.
 *   2. When the tool is NOT in `toolKeyArgFields`, prefer the model-authored
 *      `description` (the UI caption, e.g. `Bash Syntax-check the plugin file`).
 *   3. When neither produced a label, fall back to the first string argument
 *      field (the same system approach the GUI uses for generic tool calls).
 * Returns undefined when the arguments are absent, unparseable, or carry no
 * usable label.
 * @param block - the tool-call block.
 * @param keyArgFields - resolved `{ toolName: fieldNames }` map.
 */
function toolCallLabel(block, keyArgFields) {
  if (block === null || typeof block !== "object") return undefined;
  const raw = block.arguments;
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const fields = keyArgFields[block.name];
  if (fields !== undefined) {
    // Prefer the first present key field (pattern for glob/grep, file path for
    // read/write/edit) — the same primary the GUI surfaces as the caption.
    for (const field of fields) {
      const value = parsed[field];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }
  // Tool not in `toolKeyArgFields`: prefer the model-authored `description`.
  const desc = parsed.description;
  if (typeof desc === "string" && desc.trim().length > 0) return desc.trim();
  // System fallback: the first string argument field (mirrors the GUI's generic
  // tool-call caption, e.g. `py_exec · <first field>`).
  for (const value of Object.values(parsed)) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

// ── vendored token heuristic (from @deepseek-ai/dsh-token-meter estimate.ts) ─
// The token-meter's surface fold subtracts a replacement's `shadowedTokenCount`
// from its running total. That count must be priced by the SAME fixed heuristic
// the fold used when it added each appended message, or the subtraction drifts.
// Vendored here (dependency-free) so the `compaction/summary` we emit before a
// replace prices the shadowed span identically to the meter's own appends.

const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;

/** Heuristic token price of one content block (mirrors token-meter estimateContent). */
function estimateContent(blocks) {
  let tokens = 0;
  for (const block of blocks) {
    switch (block.type) {
      case "text":
      case "reasoning":
        tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
        break;
      case "tool-call":
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN) + Math.ceil(block.arguments.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
        break;
      case "tool-result":
        tokens += estimateContent(block.content) + BLOCK_OVERHEAD;
        break;
      default:
        tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN);
    }
  }
  return tokens;
}

/** Heuristic token price of one model-visible message (mirrors estimateMessage). */
function estimateMessage(message) {
  if (message === null || message === undefined || message.content === undefined) return 0;
  return estimateContent(message.content) + 4;
}

/**
 * The v4 tool-result identity of one node's derived message (3.11): the call it
 * answers plus its failure flag, or null when the node is not a tool result.
 * `deriveEventMessage` projects a `tool/result` event to its `data.message`,
 * which under the v4 format is `role: "tool"` carrying the answering
 * `toolCallId` and the `isError` flag at the message level, with the result
 * text in `content`. The pre-v4 shape this plugin used to test
 * (`role === "user"` with `content[0].type === "tool-result"`) is never
 * produced by the v4 format, which is why the call -> result map stayed empty.
 * This helper is the single detector for both the digest pointers and the 3.5
 * dangling-call back-off.
 * @param message - the derived message (may be null).
 * @returns `{ callId, isError }` or null.
 */
function toolResultOf(message) {
  if (message === null || message === undefined || message.role !== "tool") return null;
  if (typeof message.toolCallId !== "string" || message.toolCallId.length === 0) return null;
  return { callId: message.toolCallId, isError: message.isError === true };
}

/**
 * Compile one ordered surface region into re-composed entry strings.
 * @param nodes - ordered `{ seq, message }` projections (message may be null).
 * @param config - resolved compiler configuration.
 * @returns `{ entries, stats }` where each entry is `{ seq, text, kind }` and
 *   `stats` counts the folded surface by kind: `tools` (tool-call rows),
 *   `results` (tool-result rows), `text` (assistant text rows), `media`
 *   (image/document/other links), and `reasoningRemoved` (reasoning blocks
 *   dropped because `includeReasoning` is off).
 */
function compileNodes(nodes, config) {
  const includeReasoning = config.includeReasoning === true;
  const keyArgFields = config.toolKeyArgFields ?? DEFAULT_TOOL_KEY_ARG_FIELDS;
  const stats = { tools: 0, results: 0, text: 0, media: 0, reasoningRemoved: 0 };

  // map each tool call id -> seq of its result node (3.11 v4 detector), and
  // track which calls failed (the v4 result message carries the structured
  // `isError` flag, set by dsh-llm's createToolResultMessage and for
  // interrupted calls by dsh-session). Failed calls get a `, fail` marker on
  // their compacted row so the model still sees that the call was attempted and
  // did not succeed — the result text itself is only pointed at.
  const resultSeqByCallId = new Map();
  const failedCallIds = new Set();
  for (const node of nodes) {
    const result = toolResultOf(node.message);
    if (result === null) continue;
    resultSeqByCallId.set(result.callId, node.seq);
    if (result.isError) failedCallIds.add(result.callId);
  }

  const entries = [];
  let lastRole;
  let open = false;

  const roleHeader = (role) => {
    if (!open || lastRole !== role) {
      open = true;
      lastRole = role;
      return `[${role}]\n`;
    }
    return "";
  };

  for (const node of nodes) {
    const message = node.message;
    if (message === null || message === undefined || message.content === undefined) continue;
    if (toolResultOf(message) !== null) {
      // Every folded result row keeps a pointer of its own: the call row above
      // carries `-> result M` when the pair lies in the same fold, and this line
      // guarantees the row is recoverable when its call is outside the range (a
      // call already folded in an earlier pass). The body is NOT inlined — that
      // is exactly what the fold removes; recall is the way back to it.
      entries.push({ seq: node.seq, text: `${roleHeader("assistant")}* tool-result (${seqRef(node.seq)})`, kind: "tool" });
      stats.results++;
      continue;
    }
    if (message.role === "assistant") {
      let header = "";
      for (const block of message.content) {
        if (block.type === "text") {
          const text = sanitize(block.text ?? "");
          if (text.trim().length === 0) continue;
          header = roleHeader("assistant");
          entries.push({ seq: node.seq, text: `${header}${text} (${seqRef(node.seq)})`, kind: "text" });
          stats.text++;
          continue;
        }
        if (block.type === "reasoning") {
          if (!includeReasoning) {
            stats.reasoningRemoved++;
            continue;
          }
          const text = sanitize(block.text ?? "");
          if (text.trim().length === 0) continue;
          header = roleHeader("assistant");
          entries.push({ seq: node.seq, text: `${header}${text} (${seqRef(node.seq)})`, kind: "reasoning" });
          continue;
        }
        if (block.type === "tool-call") {
          const nm = block.name ?? "unknown";
          header = roleHeader("assistant");
          const label = toolCallLabel(block, keyArgFields);
          const rendered = label === undefined ? nm : `${nm} "${label}"`;
          const resultSeq = resultSeqByCallId.get(block.id);
          const ref = resultSeq === undefined ? seqRef(node.seq) : `${seqRef(node.seq)} -> result ${resultSeq}`;
          const failed = failedCallIds.has(block.id) ? ", fail" : "";
          entries.push({ seq: node.seq, text: `${header}* ${rendered} (${ref}${failed})`, kind: "tool" });
          stats.tools++;
          continue;
        }
        if (block.type === "image") {
          header = roleHeader("assistant");
          entries.push({ seq: node.seq, text: `${header}[image] (${seqRef(node.seq)})`, kind: "media" });
          stats.media++;
          continue;
        }
        if (block.type === "document") {
          header = roleHeader("assistant");
          entries.push({ seq: node.seq, text: `${header}[document] (${seqRef(node.seq)})`, kind: "media" });
          stats.media++;
          continue;
        }
        header = roleHeader("assistant");
        entries.push({ seq: node.seq, text: `${header}[${String(block.type)}] (${seqRef(node.seq)})`, kind: "media" });
        stats.media++;
      }
      continue;
    }
  }

  return { entries, stats };
}

/**
 * Build the INTERMEDIATE fold content (the instant reasoning removal): remove
 * ONLY the `reasoning` blocks, keep everything else fully visible — assistant
 * text verbatim, each tool call with its FULL arguments, and the tool result
 * text verbatim — as one plain-text user message. Nothing is collapsed to a
 * label/pointer here (the full fold recompiles the original frames later; see
 * consolidateTurn). Media blocks become recall links, mirroring
 * foldUserAttachments.
 * @param nodes - ordered step nodes `{ seq, message }` ([assistant, ...results]).
 * @returns a single text content block, or null when nothing remains.
 */
function compileIntermediate(nodes) {
  const parts = [];
  for (const node of nodes) {
    const message = node.message;
    if (message === null || message === undefined || message.content === undefined) continue;
    for (const block of message.content) {
      if (block === null || block === undefined) continue;
      if (block.type === "reasoning") continue;
      if (block.type === "text") {
        const text = sanitize(block.text ?? "");
        if (text.trim().length === 0) continue;
        parts.push(text);
        continue;
      }
      if (block.type === "tool-call") {
        const name = block.name ?? "unknown";
        const raw = block.arguments;
        const args = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw);
        parts.push(`[tool-call] ${name}${args.length > 0 ? ` ${args}` : ""}`);
        continue;
      }
      if (block.type === "image" || block.type === "document") {
        parts.push(`[${block.type}] (${seqRef(node.seq)})`);
        continue;
      }
      if (block.type === "tool-result") {
        const text = sanitize(block.text ?? block.content ?? "");
        if (text.trim().length === 0) continue;
        parts.push(text);
        continue;
      }
      parts.push(`[${String(block.type)}] (${seqRef(node.seq)})`);
    }
  }
  const text = normalizeWhitespace(parts.join("\n"));
  if (text.length === 0) return null;
  return [{ type: "text", text }];
}

/**
 * Collapse runs of blank lines and trailing whitespace in the joined text.
 * Multiple consecutive blank lines become one, each line's trailing spaces/tabs
 * are trimmed, and leading/trailing blank lines are dropped. Intra-line space
 * runs are deliberately left alone so code/indentation inside kept text is not
 * mangled. Purely cosmetic — the model reads the same content, just tighter.
 */
function normalizeWhitespace(text) {
  const lines = text.split("\n");
  const out = [];
  let blank = false;
  for (const line of lines) {
    const trimmed = line.replace(/[ \t]+$/g, "");
    if (trimmed.trim().length === 0) {
      if (!blank) out.push("");
      blank = true;
    } else {
      out.push(trimmed);
      blank = false;
    }
  }
  while (out.length > 0 && out[0].trim().length === 0) out.shift();
  while (out.length > 0 && out[out.length - 1].trim().length === 0) out.pop();
  return out.join("\n");
}

/** Join entries: consecutive tool rows with a single newline, else blank line. */
function joinCompiledEntries(entries) {
  let out = "";
  let previousKind;
  for (const entry of entries) {
    const kind = entry.kind;
    if (out.length > 0) out += previousKind === "tool" && kind === "tool" ? "\n" : "\n\n";
    out += entry.text;
    previousKind = kind;
  }
  return normalizeWhitespace(out);
}

/** Frame entries as the durable replacement content: plain text, no framing. */
function frameCompiled(entries) {
  return [{ type: "text", text: joinCompiledEntries(entries) }];
}

/**
 * The attachment blocks of a user message: every content block that is not
 * text, reasoning, tool-call, or tool-result (i.e. image, document, and any
 * other media/attachment type). Returns an empty array when there are none.
 * @param message - the user message.
 * @returns the attachment blocks.
 */
function userMessageAttachments(message) {
  if (message === null || message === undefined || message.content === undefined) return [];
  const attachments = [];
  for (const block of message.content) {
    if (block === null || block === undefined) continue;
    if (block.type === "text" || block.type === "reasoning" || block.type === "tool-call" || block.type === "tool-result") continue;
    attachments.push(block);
  }
  return attachments;
}

/**
 * Build the folded content for a user message whose attachments are replaced
 * by recall links. Text blocks are kept verbatim; each attachment block becomes
 * a `[image] (seq N)` / `[document] (seq N)` / `[<type>] (seq N)` link (the same
 * label format the compiler uses), so the original is recoverable via recall.
 * @param message - the original user message.
 * @param seq - the surface seq of the message (for the link).
 * @returns the replacement content blocks.
 */
function foldUserAttachments(message, seq) {
  const blocks = [];
  for (const block of message.content) {
    if (block === null || block === undefined) continue;
    if (block.type === "text") {
      blocks.push(block);
      continue;
    }
    if (block.type === "image") {
      blocks.push({ type: "text", text: `[image] (${seqRef(seq)})` });
      continue;
    }
    if (block.type === "document") {
      blocks.push({ type: "text", text: `[document] (${seqRef(seq)})` });
      continue;
    }
    blocks.push({ type: "text", text: `[${String(block.type)}] (${seqRef(seq)})` });
  }
  return blocks;
}

// ── mid-turn configuration knobs ─────────────────────────────────────────────

const PLUGIN_KIND = "plugin:dsh-compaction-micro";

/**
 * Package the engine's tool-pairing predicates come from (3.10). Resolved at
 * runtime through the composition loader, never a static import: the plugin
 * package does not depend on it and must not gain a dependency for a check.
 */
const SPEC_COMPACTION = "@deepseek-ai/dsh-compaction";

/** Frame kinds whose old copies are deleted from the surface (3.9). */
const DEDUPE_FRAME_KINDS = new Set(["skill-catalog", "agent-instructions", "goal", "runtime-context"]);

/** Phases that advance the fold boundary (everything else is decorative). */
const BOUNDARY_PHASES = new Set(["mid-turn", "session", "turn", "reasoning"]);

/** Positive integer config field (throws on invalid values at install time). */
function requirePositiveInt(value, fallback, label) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`MicroCompactionConfig: ${label} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Non-negative integer config field. */
function requireNonNegativeInt(value, fallback, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`MicroCompactionConfig: ${label} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Finite numeric ratio config field. */
function requireRatio(value, fallback, label) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`MicroCompactionConfig: ${label} must be a positive finite number, got ${JSON.stringify(value)}`);
  }
  return value;
}

// ── plugin logic ────────────────────────────────────────────────────────────

/** Deep-freeze helper for the replacement message (mirrors freezeMessage). */
function deepFreeze(value, seen) {
  if (value === null || typeof value !== "object") return value;
  const set = seen ?? new Set();
  if (set.has(value)) return value;
  set.add(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], set);
  }
  return Object.freeze(value);
}

/** Fresh stable message id (Node ≥19 exposes globalThis.crypto). */
function newMessageId() {
  try {
    if (typeof globalThis !== "undefined" && globalThis.crypto !== undefined && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    /* fall through */
  }
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function apply(ctx, config = {}) {
  const log = (level, message) => {
    try {
      if (ctx.logger !== undefined && typeof ctx.logger[level] === "function") {
        ctx.logger[level](message);
        return;
      }
    } catch {
      /* fall through to console */
    }
    console.error(`dsh-compaction-micro ${message}`);
  };

  // Resolve the configurable fields once per plugin install. The mid-turn knobs
  // share their names/defaults with dsh-compaction-basic (thresholdRatio,
  // headroomTokens); chunkTokens/lockedChunks are micro-specific.
  const resolvedConfig = {
    includeReasoning: config.includeReasoning === true,
    // Per-step intermediate fold at `agent/pre-step` (default OFF): when the
    // last completed step carried reasoning + tool calls, fold the whole step
    // pair [assistant, results] into one user message that removes ONLY the
    // reasoning blocks (call with full arguments + result text stay fully
    // visible). Opt-in via `intermediateFold: true` in the plugin row's
    // `config`. Synced with `includeReasoning`: when the user asked to KEEP
    // reasoning, the intermediate fold never fires (see the runIntermediateFold
    // guard).
    intermediateFold: config.intermediateFold === true,
    toolKeyArgFields: resolveToolKeyArgFields(config),
    // Retained only for config-surface compatibility; now inert. Reasoning
    // removal is owned by the `intermediateFold` flag, and a problematic
    // (abnormal / reasoning-only) turn's reasoning ALWAYS stays live — the
    // turn/end handler skips compaction on such ends.
    compactOnAbnormal: config.compactOnAbnormal === true,
    chunkTokens: requirePositiveInt(config.chunkTokens, 16384, "chunkTokens"),
    lockedChunks: requirePositiveInt(config.lockedChunks, 1, "lockedChunks"),
    // Number of most recent completed turns kept unfolded at `turn/end`
    // (default 1). A fold is emitted as a user message — `assistant/message`
    // cannot carry `sourceEventSeqs`, so it cannot be a replacement — therefore
    // folding every turn leaves the model with no live assistant turn and no
    // structured tool call to continue from. Keeping the newest turn live costs
    // one turn of tokens and preserves both.
    keepLiveTurns: requireNonNegativeInt(config.keepLiveTurns, 1, "keepLiveTurns"),
    thresholdRatio: requireRatio(config.thresholdRatio, 0.8, "thresholdRatio"),
    headroomTokens: requireNonNegativeInt(config.headroomTokens, 65536, "headroomTokens")
  };

  const chunkTokens = resolvedConfig.chunkTokens;
  const lockedChunks = resolvedConfig.lockedChunks;
  const keepLiveTurns = resolvedConfig.keepLiveTurns;

  /** The `source.micro` metadata of a plugin replacement, or null. */
  const checkpointMetaOf = (event) => {
    if (event === undefined || event === null || event.type !== "user/message") return null;
    const source = event.data && event.data.source;
    if (source === null || source === undefined || source.kind !== PLUGIN_KIND) return null;
    return source.micro ?? null;
  };

  /** The visible text of a plugin node's message, or null when empty. */
  const checkpointTextOf = (message) => {
    if (message === null || message === undefined || message.content === undefined) return null;
    const texts = message.content.filter((b) => b !== null && b.type === "text" && typeof b.text === "string");
    const joined = texts.map((b) => b.text).join("\n").trim();
    return joined.length > 0 ? joined : null;
  };

  /** The turn a surface node belongs to, or undefined when it carries none. */
  const turnOfNode = (event) => {
    if (event === undefined || event === null) return undefined;
    const meta = checkpointMetaOf(event);
    if (meta !== null && Number.isSafeInteger(meta.turn)) return meta.turn;
    const data = event.data;
    if (data !== null && data !== undefined && Number.isSafeInteger(data.turn)) return data.turn;
    return undefined;
  };

  /**
   * The turns kept unfolded at `turn/end`: the newest `keepLiveTurns` completed
   * turns of the surface. Everything older folds as usual.
   */
  const liveTurnSet = (session) => {
    const live = new Set();
    if (keepLiveTurns === 0) return live;
    const nodes = Array.from(session.surface.nodes);
    for (let i = nodes.length - 1; i >= 0 && live.size < keepLiveTurns; i--) {
      const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
      const turn = turnOfNode(event);
      if (turn !== undefined) live.add(turn);
    }
    return live;
  };

  /** True when any node of the run belongs to a turn kept live. */
  const runIsLive = (run, liveTurns) => {
    if (liveTurns.size === 0) return false;
    for (const node of run) if (liveTurns.has(turnOfNode(node.event))) return true;
    return false;
  };

  /** True for the nodes this plugin's own folds produced (any phase). */
  const isPluginNode = (event) => {
    if (event === undefined || event === null || event.type !== "user/message") return false;
    const source = event.data && event.data.source;
    return source !== null && source !== undefined && source.kind === PLUGIN_KIND;
  };

  /** True for plugin nodes that advance the fold boundary (not frame-deleted notes / attachment folds). */
  const isBoundaryNode = (event) => {
    if (!isPluginNode(event)) return false;
    const meta = checkpointMetaOf(event);
    return meta === null || BOUNDARY_PHASES.has(meta.phase);
  };

  /** True for foldable content nodes of a turn (assistant runs and tool results). */
  const isFoldableNode = (event) => {
    return event !== undefined && event !== null && (event.type === "assistant/message" || event.type === "tool/result");
  };

  /**
   * Project + price one surface node; non-projecting nodes price 0 (mirrors the
   * meter's fold). Returns `{ seq, event, message, price }` or null.
   */
  const projectNode = (session, seq) => {
    const event = session.eventAt ? session.eventAt(seq) : undefined;
    if (event === undefined || event === null) return null;
    const message = session.deriveEventMessage(event);
    return { seq, event, message, price: estimateMessage(message) };
  };

  /**
   * True when the LAST assistant message of the given turn carries only
   * `reasoning` blocks (no text, no tool calls, no media). Compacting such a
   * turn would drop the model's chain of thought and leave nothing useful, so
   * the plugin must not fold it.
   */
  const lastAssistantOnlyReasoning = (session, turn) => {
    const log = session.log;
    if (log === undefined || log === null) return false;
    let lastAssistant = null;
    for (const event of log) {
      if (event === undefined || event === null || event.type !== "assistant/message") continue;
      const data = event.data;
      if (data === undefined || data === null || data.turn !== turn) continue;
      lastAssistant = event;
    }
    if (lastAssistant === null) return false;
    const message = session.deriveEventMessage(lastAssistant);
    if (message === null || message === undefined || message.content === undefined) return false;
    const blocks = message.content;
    if (blocks.length === 0) return false;
    return blocks.every((block) => block !== null && block !== undefined && block.type === "reasoning");
  };

  /**
   * The index of the boundary node: the nearest (from the end) plugin node that
   * advances the fold boundary. Everything at or before it is already folded.
   * @param nodes - ordered surface seqs.
   * @param session - the session.
   * @returns the node index, or -1 when there is no boundary.
   */
  const boundaryIndex = (nodes, session) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
      if (isBoundaryNode(event)) return i;
    }
    return -1;
  };

  /** Node-position cost of the last tool result inside a node set (3.11: v4 detector). */
  const resultIndexByCallId = (stream) => {
    // stream entries: { idx, seq, event, message, price }; message may be null.
    const map = new Map();
    for (let i = 0; i < stream.length; i++) {
      const result = toolResultOf(stream[i].message);
      if (result !== null) map.set(result.callId, i);
    }
    return map;
  };

  /**
   * True when the assistant message carries a tool-call whose result is not
   * inside `stream[0..endIdx]` (its result sits later or is still pending).
   */
  const hasDanglingCall = (message, endIdx, resultIndexByCall) => {
    if (message === null || message === undefined || message.role !== "assistant" || message.content === undefined) return false;
    for (const block of message.content) {
      if (block === null || block === undefined || block.type !== "tool-call" || typeof block.id !== "string") continue;
      const resultIdx = resultIndexByCall.get(block.id);
      if (resultIdx === undefined || resultIdx > endIdx) return true;
    }
    return false;
  };

  /**
   * The pending compaction work for one session, found in a single forward pass
   * over the live tail (everything after our nearest replacement):
   *
   *   1. Walk the surface from the head backward to find OUR nearest content
   *      re-installation — the `user/message` replacement this plugin committed
   *      (`source.kind === "plugin:dsh-compaction-micro"`).
   *      Everything at or before it is already folded; everything after it is
   *      still live.
   *   2. From that boundary forward, split the live tail into consecutive
   *      assistant/tool sessions (split by user messages, which stay live), and
   *      collect every REAL user message the agent has already passed — a
   *      `user/message` with `source.kind === "user"` (not an injected frame),
   *      carrying attachments, and with a subsequent assistant/tool node after
   *      it (so the agent has answered it). The last, not-yet-answered user
   *      message is naturally excluded.
   *
   * @returns `{ sessions, attachmentUsers }` where `sessions` is the list of
   *   assistant/tool spans to fold (each ≥2 nodes) and `attachmentUsers` is the
   *   list of seqs of passed real user messages carrying attachments.
   */
  const pendingWork = (session) => {
    const nodes = Array.from(session.surface.nodes);
    if (nodes.length === 0) return { sessions: [], attachmentUsers: [] };

    // Pass 1: find our nearest boundary (index into `nodes`).
    const boundaryIdx = boundaryIndex(nodes, session);

    // Pass 2: one forward walk from the boundary — split sessions and collect
    // real user messages with attachments. Mid-turn/session checkpoints are
    // user/message nodes and split sessions exactly like real user messages.
    const sessions = [];
    const attachmentCandidates = [];
    let current = [];
    for (let i = boundaryIdx + 1; i < nodes.length; i++) {
      const seq = nodes[i];
      const event = session.eventAt ? session.eventAt(seq) : undefined;
      if (event === undefined || event === null) continue;
      if (event.type === "assistant/message" || event.type === "tool/result") {
        current.push(seq);
        continue;
      }
      if (current.length >= 2) sessions.push(current);
      current = [];
      if (event.type === "user/message") {
        const source = event.data && event.data.source;
        // Only real user messages (source.kind === "user"), never injected frames.
        if (source !== null && source !== undefined && source.kind === "user") {
          const message = session.deriveEventMessage(event);
          if (message !== null && message !== undefined && message.role === "user" && userMessageAttachments(message).length > 0) {
            attachmentCandidates.push(seq);
          }
        }
      }
    }
    if (current.length >= 2) sessions.push(current);

    // Keep only the candidates the agent has already passed: those with a
    // subsequent assistant/tool node after them. The last user message (no
    // response yet) is excluded.
    const attachmentUsers = attachmentCandidates.filter((seq) => {
      const idx = nodes.indexOf(seq);
      for (let i = idx + 1; i < nodes.length; i++) {
        const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
        if (event !== undefined && event !== null && (event.type === "assistant/message" || event.type === "tool/result")) {
          return true;
        }
      }
      return false;
    });

    return { sessions, attachmentUsers };
  };

  /**
   * True when every assistant message in the given span carries only
   * `reasoning` blocks (no text, no tool calls, no media). Folding such a
   * span would drop the model's chain of thought and leave nothing useful,
   * so it is skipped.
   */
  const spanOnlyReasoning = (session, span) => {
    let hasAssistant = false;
    for (const seq of span) {
      const event = session.eventAt ? session.eventAt(seq) : undefined;
      if (event === undefined || event === null || event.type !== "assistant/message") continue;
      hasAssistant = true;
      const message = session.deriveEventMessage(event);
      if (message === null || message === undefined || message.content === undefined) continue;
      const blocks = message.content;
      if (blocks.length === 0) continue;
      if (!blocks.every((block) => block !== null && block !== undefined && block.type === "reasoning")) return false;
    }
    return hasAssistant;
  };

  /**
   * The turn a compaction lifecycle committed right now belongs to: the open
   * turn derived from real session state — the last `turn/start` without a
   * matching `turn/end` — or null when no turn is open. The v4 log invariant
   * requires `compaction/start` and its paired `compaction/end` to name exactly
   * the open turn, so a fold made INSIDE a turn (the mid-turn pre-step path and
   * the frame policy that runs right after it) must not write the standalone
   * `turn: null`, which is correct only between turns.
   * @param session - the session.
   * @returns the open turn number, or null when no turn is open.
   */
  const openTurnOf = (session) => {
    let events;
    try {
      events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : session.log;
    } catch {
      return null;
    }
    if (events === undefined || events === null || typeof events[Symbol.iterator] !== "function") return null;
    let open = null;
    for (const event of events) {
      if (event === undefined || event === null) continue;
      if (event.type === "turn/start") open = event.data === undefined || event.data === null ? null : event.data.turn;
      else if (event.type === "turn/end") open = null;
    }
    return Number.isSafeInteger(open) ? open : null;
  };

  // ── tool-pairing oracle (3.10) ──────────────────────────────────────────────
  // The engine that cuts surfaces (`@deepseek-ai/dsh-compaction-basic`) only
  // cuts where no tool call is unanswered and refuses a surface where a
  // `tool/result` has no live `tool-call` ("corrupt surface"): it asks
  // `toolPairingBalancedBefore` / `toolPairingBalancedAfter` from
  // `@deepseek-ai/dsh-compaction`. A fold must use THAT notion, not a private
  // one. The helpers live in a package this plugin does not depend on, so they
  // are resolved at runtime through the composition loader (ctx.loader.import
  // resolves against ctx.baseUrl, the profile directory) — no static import,
  // no new dependency. Until the module is in hand the plugin does not fold at
  // all: an unchecked boundary is exactly the corruption this guard exists to
  // prevent, and the next trigger retries.
  let pairingHelpers = null;
  let pairingLoad = null;
  let pairingWarned = false;
  const pairing = () => {
    if (pairingHelpers !== null) return pairingHelpers;
    if (pairingLoad === null) {
      try {
        const loader = ctx.loader;
        if (loader === undefined || loader === null || typeof loader.import !== "function") {
          pairingLoad = Promise.resolve(undefined);
        } else {
          pairingLoad = Promise.resolve(loader.import(SPEC_COMPACTION)).then(
            (mod) => {
              if (mod !== null && mod !== undefined && typeof mod.toolPairingBalancedAfter === "function" && typeof mod.toolPairingBalancedBefore === "function") {
                pairingHelpers = mod;
                log("info", `tool-pairing oracle: ${SPEC_COMPACTION} helpers loaded (folds are boundary-checked)`);
              }
              return pairingHelpers;
            },
            (error) => {
              pairingLoad = null;
              log("warn", `tool-pairing oracle: ${SPEC_COMPACTION} unavailable (${error instanceof Error ? error.message : String(error)}); folds stay disabled`);
              return null;
            }
          );
        }
      } catch (error) {
        pairingLoad = null;
        log("warn", `tool-pairing oracle: ${SPEC_COMPACTION} unavailable (${error instanceof Error ? error.message : String(error)}); folds stay disabled`);
      }
    }
    return pairingHelpers;
  };

  /**
   * Ask the engine whether a cut is tool-pairing balanced. `undefined` means
   * the oracle cannot answer (not loaded, seq off the surface, or the surface
   * is already pairing-corrupt) — callers treat that as "do not fold", never
   * as "balanced".
   * @param fn - the engine predicate (`toolPairingBalancedBefore`/`After`).
   * @param session - the session.
   * @param seq - surface seq whose leading/trailing cut is checked.
   * @returns true/false from the engine, or undefined when it cannot answer.
   */
  const cutBalanced = (fn, session, seq) => {
    try {
      const answer = fn(session, seq);
      return answer === true ? true : answer === false ? false : undefined;
    } catch {
      return undefined;
    }
  };

  const oracleMissing = () => {
    if (!pairingWarned) {
      pairingWarned = true;
      log("warn", "tool-pairing oracle unavailable: skipping compaction folds (a fold boundary cannot be checked)");
    }
    return false;
  };

  /**
   * Both cuts of a span must be pairing balanced (3.10): the cut before its
   * first node and the cut after its last one. Only then is every tool
   * call/result pair wholly inside or wholly outside the span, so the fold can
   * leave neither an orphan result nor a permanently unanswered call — the two
   * shapes that stop the engine from cutting the surface ever again.
   * @param session - the session.
   * @param start - first shadowed surface seq.
   * @param end - last shadowed surface seq.
   * @param label - log label of the fold being guarded.
   * @returns true when the span may be committed.
   */
  const pairingSafeSpan = (session, start, end, label) => {
    const helpers = pairing();
    if (helpers === null) return oracleMissing();
    const before = cutBalanced(helpers.toolPairingBalancedBefore, session, start);
    if (before !== true) {
      log("warn", `${label}: refusing fold seqs ${start}-${end}: the cut before seq ${start} is not pairing balanced (${before === undefined ? "unverifiable" : "a tool call or result crosses it"})`);
      return false;
    }
    const after = cutBalanced(helpers.toolPairingBalancedAfter, session, end);
    if (after !== true) {
      log("warn", `${label}: refusing fold seqs ${start}-${end}: the cut after seq ${end} is not pairing balanced (${after === undefined ? "unverifiable" : "a tool call or result crosses it"})`);
      return false;
    }
    return true;
  };

  /**
   * Move a token-driven fold end onto the engine's nearest pairing-balanced
   * cut (3.10). Forward first (keep the fold as large as intended: the extra
   * nodes are the tail of a step whose head is already inside the range),
   * backward second (fold less), nothing when neither is acceptable — never a
   * boundary that splits a pair. Both directions respect `forwardCap`: the fold
   * may not reach further into the locked window than its partial chunk, so at
   * least one whole chunk always stays unfolded.
   * @param session - the session.
   * @param stream - the foldable run in surface order (`{ seq, price, weight }`).
   * @param endIdx - the token-driven end index into `stream`.
   * @param forwardCap - max dialogue mass the fold end may move past `endIdx`.
   * @returns `{ endIdx, moved, extraTokens }`, or null when no safe end exists.
   */
  const snapEndToBalancedCut = (session, stream, endIdx, forwardCap) => {
    const helpers = pairing();
    if (helpers === null) {
      oracleMissing();
      return null;
    }
    const after = (index) => cutBalanced(helpers.toolPairingBalancedAfter, session, stream[index].seq);
    const startCut = cutBalanced(helpers.toolPairingBalancedBefore, session, stream[0].seq);
    if (startCut !== true) {
      log("warn", `mid-turn: refusing to fold from seq ${stream[0].seq}: the cut before it is not pairing balanced (${startCut === undefined ? "unverifiable" : "a tool call or result crosses it"})`);
      return null;
    }
    if (after(endIdx) === true) return { endIdx, moved: false, extraTokens: 0 };

    let extraTokens = 0;
    for (let index = endIdx + 1; index < stream.length; index++) {
      extraTokens += stream[index].weight ?? stream[index].price ?? 0;
      if (extraTokens > forwardCap) break;
      if (after(index) === true) {
        return { endIdx: index, moved: true, extraTokens, from: stream[endIdx].seq, to: stream[index].seq };
      }
    }
    for (let index = endIdx - 1; index >= 0; index--) {
      if (after(index) !== true) continue;
      const keptTokens = stream.slice(0, index + 1).reduce((acc, node) => acc + (node.weight ?? node.price ?? 0), 0);
      if (keptTokens < chunkTokens) return null;
      return { endIdx: index, moved: true, extraTokens: 0, from: stream[endIdx].seq, to: stream[index].seq, shrunk: true };
    }
    log("warn", `mid-turn: no pairing-balanced fold end at or before seq ${stream[endIdx].seq} within ${forwardCap} tokens ahead; fold skipped this pass`);
    return null;
  };

  /**
   * Commit ONE replacement over a contiguous surface range with the compaction
   * lifecycle (start..summary..end), mirroring the existing turn/end machinery.
   * The lifecycle owner turn is the OPEN turn of the session at commit time
   * (`null` only for a fold committed between turns). The replacement message
   * is a plugin checkpoint (`source.micro` carries `meta` for the per-turn
   * consolidation, 3.8).
   * @param session - the session.
   * @param shadowed - ordered projected nodes `{ seq, event, message, price }`.
   * @param blocks - replacement content blocks.
   * @param meta - `source.micro` metadata (phase/turn/span/tokens/tools).
   * @param label - log label for the per-op breakdown.
   * @param foldMode - trajectory fold kind: `"intermediateFold"` for the per-step
   *   reasoning-removal fold, `"full"` (default) for every other fold. Mirrored
   *   on the `compaction/summary` event so the trajectory object can tell them apart.
   * @returns the replacement seq, or null when nothing was committed.
   */
  const commitReplacement = (session, shadowed, blocks, meta, label, foldMode = "full") => {
    if (shadowed.length === 0) return null;
    const shadowedSeqs = shadowed.map((n) => n.seq);
    const start = shadowedSeqs[0];
    const end = shadowedSeqs[shadowedSeqs.length - 1];
    const shadowedTokenCount = shadowed.reduce((acc, n) => acc + (n.price || 0), 0);
    if (shadowedTokenCount === 0 && blocks.length === 0) return null;

    // Tool-pairing floor (3.10): every fold path funnels through here, so this
    // is where the engine's balance contract is enforced — the cut before the
    // first shadowed node and the cut after the last one must both be
    // pairing balanced. A span that fails is not committed at all: leaving the
    // content live is always recoverable, an orphan result is not.
    if (!pairingSafeSpan(session, start, end, label)) return null;

    const source = meta === undefined || meta === null ? { kind: PLUGIN_KIND } : { kind: PLUGIN_KIND, micro: deepFreeze({ ...meta }) };
    const replacementMessage = deepFreeze({
      id: newMessageId(),
      role: "user",
      content: deepFreeze(blocks),
      source
    });

    // No-op floor: a fold that frees nothing and shadows nothing but this
    // plugin's own checkpoints would append four events and a transcript marker
    // while leaving the surface byte-identical. Refuse it — the content stays
    // live and the next pass folds only what actually accumulated. A fold that
    // shadows any real node (frame deletion, turn/end consolidation) still
    // commits: it changes what the model sees even when the merge saves nothing.
    const netSaved = shadowedTokenCount - estimateMessage(replacementMessage);
    if (netSaved <= 0 && !shadowed.some((n) => !isPluginNode(n.event))) return null;

    const compactionId = newMessageId();
    const lifecycle = { compactionId, turn: openTurnOf(session) };
    const startEvent = session.append("compaction/start", lifecycle);
    const summaryEvent = session.append("compaction/summary", {
      compactionId,
      foldMode,
      shadowedRange: { start, end },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount
    });

    const replacement = session.append("user/message", replacementMessage, {
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs]
    });
    session.append("compaction/end", lifecycle);

    // The reasoning actually cut from the span (the whole point of the fold when
    // includeReasoning is off). The log is ours — show it plainly regardless of
    // the meter's gross/net contract, so the real savings are visible at a glance.
    let reasoningRemoved = 0;
    for (const node of shadowed) {
      const message = node.message;
      if (message === null || message === undefined || message.content === undefined) continue;
      for (const block of message.content) {
        if (block !== null && block !== undefined && block.type === "reasoning") {
          reasoningRemoved += Math.ceil((block.text ?? "").length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
        }
      }
    }
    const sessionId = typeof session.id === "string" ? session.id : "";
    // The reasoning-only fold (intermediate) removes ONLY reasoning — tool calls
    // and results are carried over verbatim. Its net saving is reasoningRemoved
    // PLUS the overhead saved by merging N messages into one (each message −4,
    // each reasoning block −4, etc.), so `saved` is normally a little LARGER than
    // the reasoning token count. Show the honest breakdown: reasoning removed and
    // the merge overhead saving, so the relationship is clear. The full fold
    // really folds the tools too, so it keeps the true gross plus the full
    // breakdown: reasoning, tool calls and tool results folded.
    const reasoningOnly = foldMode === "intermediateFold";
    let toolCalls = 0;
    let toolResults = 0;
    if (!reasoningOnly) {
      for (const node of shadowed) {
        const message = node.message;
        if (message === null || message === undefined || message.content === undefined) continue;
        for (const block of message.content) {
          if (block !== null && block !== undefined && block.type === "tool-call") toolCalls++;
        }
        if (toolResultOf(message) !== null) toolResults++;
      }
    }
    if (reasoningOnly) {
      const mergeSavings = netSaved - reasoningRemoved;
      log("info", `${label} [session ${sessionId}]: re-composed ${shadowedSeqs.length} surface nodes (seqs ${start}-${end}) into seq ${replacement.seq}; saved ${netSaved} net tokens (reasoning ${reasoningRemoved}, merge savings ${mergeSavings})`);
      return replacement.seq;
    }
    log("info", `${label} [session ${sessionId}]: re-composed ${shadowedSeqs.length} surface nodes (seqs ${start}-${end}) into seq ${replacement.seq}; saved ${netSaved} net tokens (gross ${shadowedTokenCount}, reasoning ${reasoningRemoved}, tool calls ${toolCalls}, tool results ${toolResults})`);
    return replacement.seq;
  };

  /**
   * The durable fold boundary for the mid-turn pressure fold: the nearest (from
   * the end) node that is a FULL fold — phase "turn" or "session", or a legacy
   * checkpoint without metadata. Mid-turn and reasoning checkpoints are NOT
   * boundaries here: they are absorbable, so a pressure fold can re-fold what an
   * earlier micro pass already folded instead of stopping in front of it. This
   * is the same boundary rule `consolidateTurn` applies at turn/end.
   */
  const durableBoundaryIndex = (nodes, session) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
      if (!isPluginNode(event)) continue;
      const meta = checkpointMetaOf(event);
      if (meta === null) return i;
      if (meta.phase === "turn" || meta.phase === "session") return i;
    }
    return -1;
  };

  /**
   * True for a checkpoint the pressure fold may absorb into a new one. Only the
   * reasoning (intermediateFold) checkpoint qualifies: it is recompiled from its
   * original frames, so absorbing it still frees tokens. A mid-turn checkpoint is
   * already folded to pointers — absorbing it reproduces its own text verbatim
   * and frees nothing, so it stays a barrier and the pass folds only the fresh
   * content behind it.
   */
  const isAbsorbableCheckpoint = (event) => {
    if (!isPluginNode(event)) return false;
    const meta = checkpointMetaOf(event);
    if (meta === null) return false;
    return meta.phase === "reasoning";
  };

  /**
   * Every contiguous run of absorbable content after the durable boundary, in
   * surface order: foldable nodes (`assistant/message`, `tool/result`) and
   * absorbable checkpoints, split at every other node — real user messages and
   * injected frames stay live and must not be shadowed. One `replace` op can
   * only shadow one contiguous seq range, so a frame inside the span yields
   * several runs instead of truncating the window at it.
   * @returns `[{ run, tokens }]` in surface order.
   */
  const foldSegments = (session) => {
    const nodes = Array.from(session.surface.nodes);
    if (nodes.length === 0) return [];
    const boundaryIdx = durableBoundaryIndex(nodes, session);
    const segments = [];
    let run = [];
    let tokens = 0;
    for (let i = boundaryIdx + 1; i < nodes.length; i++) {
      const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
      if (!isFoldableNode(event) && !isAbsorbableCheckpoint(event)) {
        if (run.length > 0) segments.push({ run, tokens });
        run = [];
        tokens = 0;
        continue;
      }
      const node = projectNode(session, nodes[i]);
      if (node === null) continue;
      run.push(node);
      tokens += node.price || 0;
    }
    if (run.length > 0) segments.push({ run, tokens });
    return segments;
  };

  /**
   * Accounting weight of one surface node: the dialogue mass it stands for. A
   * plugin checkpoint weighs the ORIGINAL mass of everything it folded
   * (`meta.tokens`), so replacing content with a checkpoint leaves the running
   * sum unchanged and the chunk grid stays where it was. Every other node weighs
   * its rendered price. Summing these yields a monotone "dialogue lived through"
   * counter that only grows as new content arrives.
   */
  const accountingWeight = (session, seq) => {
    const node = projectNode(session, seq);
    if (node === null) return 0;
    const meta = checkpointMetaOf(node.event);
    if (meta !== null && Number.isSafeInteger(meta.tokens) && meta.tokens > 0) return meta.tokens;
    return node.price || 0;
  };

  /**
   * Chunk accounting runs over the WHOLE dialogue surface from its first node:
   * every surface node is weighed and sliced into `chunkTokens` chunks from the
   * start. The grid is quantized, so the lock line always sits on a chunk
   * boundary: `complete = floor(total / chunkTokens)` whole chunks have been
   * lived through, `foldableChunks = complete - lockedChunks` of them may be
   * folded, and the lock line is their end, `lockStart = foldableChunks *
   * chunkTokens`. The locked window is `lockedChunks` whole chunks plus the
   * partial chunk above them. This is pure arithmetic — it folds nothing and
   * never re-folds a full fold. Folding itself only touches absorbable content
   * that ENDS before the lock line, so a pass frees at least one whole chunk and
   * the locked window never drops below `chunkTokens`; full folds and user
   * messages inside that region stay untouched.
   * @returns `{ ranges, totalTokens, foldableChunks }`, or null when nothing
   *   absorbable lies outside the locked window.
   */
  const selectFoldRanges = (session, segments) => {
    const nodes = Array.from(session.surface.nodes);
    const startOf = new Map();
    const weightOf = new Map();
    let totalTokens = 0;
    for (const seq of nodes) {
      const weight = accountingWeight(session, seq);
      startOf.set(seq, totalTokens);
      weightOf.set(seq, weight);
      totalTokens += weight;
    }
    const foldableChunks = Math.floor(totalTokens / chunkTokens) - lockedChunks;
    if (foldableChunks <= 0) return null;
    const lockStart = foldableChunks * chunkTokens;
    const lockedWindow = totalTokens - lockStart;

    const ranges = [];
    for (const segment of segments) {
      const full = segment.run.map((node, idx) => ({ idx, seq: node.seq, event: node.event, message: node.message, price: node.price, weight: weightOf.get(node.seq) ?? node.price ?? 0 }));
      let cutEnd = -1;
      for (let idx = 0; idx < full.length; idx++) {
        const start = startOf.get(full[idx].seq) ?? totalTokens;
        if (start >= lockStart || start + full[idx].weight > lockStart) break;
        cutEnd = idx;
      }
      if (cutEnd < 0) continue;
      if (cutEnd === full.length - 1) {
        ranges.push(full);
        continue;
      }
      // The lock line falls inside this run: cut it at a pairing-safe boundary.
      let endIdx = cutEnd;
      const resultIndexByCall = resultIndexByCallId(full);
      while (endIdx >= 0 && hasDanglingCall(full[endIdx].message, endIdx, resultIndexByCall)) endIdx--;
      if (endIdx < 0) continue;
      const snap = snapEndToBalancedCut(session, full, endIdx, Math.max(0, lockedWindow - chunkTokens));
      if (snap === null || snap.endIdx < 0) continue;
      if (snap.moved) {
        log("info", `mid-turn: pairing snap moved the fold end from seq ${snap.from} to seq ${snap.to} (+${snap.extraTokens} tokens${snap.shrunk ? ", shrunk" : ""}) so no tool call/result pair is split`);
        endIdx = snap.endIdx;
        if (endIdx < 0) continue;
      }
      ranges.push(full.slice(0, endIdx + 1));
    }
    if (ranges.length === 0) return null;
    let foldableTokens = 0;
    for (const range of ranges) for (const node of range) foldableTokens += node.weight;
    if (foldableTokens < chunkTokens) {
      log("info", `mid-turn: only ${foldableTokens} tokens of dialogue lie before the lock line (min ${chunkTokens}); fold skipped this pass`);
      return null;
    }
    return { ranges, totalTokens, foldableChunks };
  };

  /**
   * Compile one fold range into checkpoint entries with full-fold semantics:
   * assistant text verbatim under `[assistant]` headers, calls/results folded to
   * pointers, reasoning dropped. Already-compiled checkpoints interleave in
   * surface order — an intermediateFold checkpoint is RECOMPILED from its ORIGINAL
   * frames (`mode` + `shadowedSeqs`, D5), every other checkpoint carries over
   * verbatim. Sub-runs are compiled separately because a checkpoint never splits
   * a call -> result pair.
   */
  const compileRangeEntries = (session, run) => {
    const entries = [];
    const foldRun = [];
    let tools = 0;
    const flushFold = () => {
      if (foldRun.length === 0) return;
      const { entries: compiled, stats } = compileNodes(foldRun, resolvedConfig);
      tools += stats.tools;
      for (const entry of compiled) entries.push(entry);
      foldRun.length = 0;
    };
    for (const node of run) {
      if (!isPluginNode(node.event)) {
        foldRun.push(node);
        continue;
      }
      flushFold();
      const meta = checkpointMetaOf(node.event);
      if (meta !== null && meta.mode === "intermediateFold" && Array.isArray(meta.shadowedSeqs) && meta.shadowedSeqs.length > 0) {
        // Recompile the ORIGINAL frames with full-fold semantics: call args ->
        // short label, result -> seq pointer, reasoning dropped. The durable log
        // keeps the shadowed seqs addressable.
        const originals = [];
        for (const seq of meta.shadowedSeqs) {
          const projected = projectNode(session, seq);
          if (projected !== null) originals.push(projected);
        }
        if (originals.length > 0) {
          // The checkpoint's own meta.tools is summed by rangeStatsOf below.
          const { entries: compiled } = compileNodes(originals.map((n) => ({ seq: n.seq, message: n.message })), resolvedConfig);
          for (const entry of compiled) entries.push(entry);
        }
        continue;
      }
      const text = checkpointTextOf(node.message);
      if (text !== null) entries.push({ seq: node.seq, text, kind: "text" });
    }
    flushFold();
    return { entries, tools };
  };

  /** Token/tool accounting of one fold range (`compiledTools` from compileRangeEntries). */
  const rangeStatsOf = (run, compiledTools) => {
    let tokens = 0;
    let tools = compiledTools;
    for (const node of run) {
      const meta = checkpointMetaOf(node.event);
      if (meta !== null) {
        if (Number.isSafeInteger(meta.tokens)) tokens += meta.tokens;
        if (Number.isSafeInteger(meta.tools)) tools += meta.tools;
      } else {
        tokens += node.price || 0;
      }
    }
    return { tokens, tools };
  };

  /**
   * The intermediate fold (instant reasoning removal): at `agent/pre-step`,
   * BEFORE the pressure fold, climb from the END of the surface and fold
   * EVERYTHING up to the last assistant text answer (the anchor). The anchor
   * and everything at or after it stay fully live — its reasoning is the
   * "latest" the model continues from, so it must stay on the surface. Every
   * step OLDER than the anchor is folded into ONE user message that removes
   * ONLY the reasoning blocks (visible text / tool-call arguments / result text
   * stay, see compileIntermediate), including text-bearing steps, failed steps
   * and reasoning-only blocks. The span is pairing-balanced (whole call/result
   * pairs), so the engine guard accepts it.
   *
   * The anchor needs TEXT ONLY: reasoning next to it is optional. An assistant
   * text answer marks a settled state — the model restates what it has proven
   * and moves on — so everything reasoned before it is spent. Requiring
   * reasoning in the same message stalled tool-heavy turns for dozens of steps:
   * a step that answers with prose but no reasoning left `anchorIdx === -1` and
   * no fold ran at all until a later message carried both.
   *
   * Guards (leave the surface live when any fails):
   *  - `intermediateFold` config is on and `includeReasoning` is off (reasoning
   *    must not be cut when the user asked to keep it);
   *  - there is at least one assistant step with a non-empty text answer (the
   *    anchor) and at least one foldable step older than it.
   * The checkpoint advances the fold boundary (phase `"reasoning"`) and is
   * recompiled from its ORIGINAL frames at the turn/end full fold.
   */
  const runIntermediateFold = async (agent, turn) => {
    try {
      const session = agent.session;
      if (session === undefined || session.surface === undefined || typeof session.eventAt !== "function") return;
      if (!resolvedConfig.intermediateFold || resolvedConfig.includeReasoning) return;

      const nodes = Array.from(session.surface.nodes);
      if (nodes.length === 0) return;

      // The fold boundary: the nearest (from the end) plugin node that advances
      // the fold. Everything at or before it is already folded, so the anchor
      // and the fold region live strictly AFTER it — we never climb above the
      // previous micro-compaction (intermediate or full) back to the surface
      // start.
      const boundaryIdx = boundaryIndex(nodes, session);

      // Anchor: the LAST assistant step (after the boundary) that carries a
      // non-empty text answer. Reasoning next to it is optional — a text answer
      // alone settles the state the model moves forward from, so every older
      // step's reasoning is spent. It and everything newer stay live; everything
      // older is folded.
      let anchorIdx = -1;
      for (let i = nodes.length - 1; i > boundaryIdx; i--) {
        const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
        if (event === undefined || event === null || event.type !== "assistant/message") continue;
        const msg = session.deriveEventMessage(event);
        if (msg === null || msg === undefined || msg.content === undefined) continue;
        let hasText = false;
        for (const block of msg.content) {
          if (block === null || block === undefined) continue;
          if (block.type === "text" && (block.text ?? "").trim().length > 0) hasText = true;
        }
        if (hasText) {
          anchorIdx = i;
          break;
        }
      }
      if (anchorIdx === -1) return;

      // Fold region: everything after the boundary and strictly BEFORE the
      // anchor — text-bearing steps, failed steps and reasoning-only blocks
      // alike (the climb-from-the-end rule folds all of it, keeping only the
      // anchor + newer live).
      //
      // The region is split into contiguous foldable RUNS at every non-foldable
      // node (a real user message, an agent-message frame, a plugin note). The
      // split is not a choice: the engine's `replace` op takes a contiguous seq
      // range (`replacementRange` in dsh-session splices `start..end`
      // inclusive), so one checkpoint physically cannot span a break.
      //
      // All runs are collected FIRST and committed in this same pre-step. One
      // run per pre-step was a defect: each committed checkpoint immediately
      // became the nearest boundary and blocked every later run until the next
      // step, so a single backlog surfaced as several micro-compaction messages
      // minutes apart. Collecting first also means `boundaryIndex`/`anchorIdx`
      // are computed once against the pre-fold surface — exactly what we want,
      // since the runs are disjoint by construction and a committed checkpoint
      // must not shrink the region still to be drained.
      const startIdx = boundaryIdx + 1;
      if (startIdx >= anchorIdx) return;

      const segments = [];
      let run = [];
      for (let i = startIdx; i < anchorIdx; i++) {
        const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
        if (!isFoldableNode(event)) {
          if (run.length > 0) {
            segments.push(run);
            run = [];
          }
          continue;
        }
        const node = projectNode(session, nodes[i]);
        if (node !== null) run.push(node);
      }
      if (run.length > 0) segments.push(run);
      if (segments.length === 0) return;

      for (const shadowed of segments) {
        const blocks = compileIntermediate(shadowed);
        // Nothing to emit for this run: there is no content to lose by letting
        // the boundary advance past it, so keep draining the later runs.
        if (blocks === null || blocks.length === 0) continue;

        let toolCalls = 0;
        for (const node of shadowed) {
          if (node.message === null || node.message === undefined || node.message.content === undefined) continue;
          for (const block of node.message.content) {
            if (block !== null && block !== undefined && block.type === "tool-call") toolCalls++;
          }
        }

        // The checkpoint's turn is the turn of the FOLDED CONTENT, not the current
        // pre-step turn. When an artificial break (server restart) leaves the
        // previous turn unconsolidated, the fold region can cross into that turn's
        // content; labeling it with the current turn would mis-attribute the folded
        // steps to the wrong turn and the turn/end consolidation would route them
        // to the wrong per-turn node. Deriving the turn from each run's own events
        // keeps every checkpoint honest about which turn it actually folded.
        let shadowedTurn = Number.isSafeInteger(turn) ? turn : 0;
        for (const n of shadowed) {
          if (n.event && n.event.data && Number.isSafeInteger(n.event.data.turn)) {
            shadowedTurn = n.event.data.turn;
            break;
          }
        }

        const meta = {
          phase: "reasoning",
          mode: "intermediateFold",
          turn: shadowedTurn,
          span: [shadowed[0].seq, shadowed[shadowed.length - 1].seq],
          tokens: shadowed.reduce((acc, n) => acc + (n.price || 0), 0),
          tools: toolCalls,
          shadowedSeqs: shadowed.map((n) => n.seq)
        };
        const committed = commitReplacement(session, shadowed, blocks, meta, `micro (intermediate, pre-step, turn ${turn})`, "intermediateFold");
        // A refused run (pairing-unsafe cut) stops the drain: committing a later
        // run would move the boundary PAST this one, and everything below the
        // boundary is never revisited — the refused run's reasoning would stay
        // live until the turn/end full fold. Stopping keeps it retryable on the
        // next pre-step.
        if (committed === null) break;
      }
    } catch (error) {
      log("warn", `intermediate fold failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * Mid-turn pressure fold at `agent/pre-step` (before basic). Fires when BOTH
   * conditions hold (Q26): the meter's total is at or above microThreshold
   * (the GOVERNING trigger, one `chunkTokens` below basic's threshold when both
   * use the same thresholdRatio/headroomTokens), and there is at least one
   * complete foldable chunk older than the locked window (skip-guard). The fold
   * is one batched replacement over ALL foldable chunks (3.7).
   */
  const runMidTurn = async (agent, turn, signal) => {
    try {
      const session = agent.session;
      if (session === undefined || session.surface === undefined || typeof session.eventAt !== "function") return;

      const meter = ctx.tokenMeter;
      const llm = ctx.llm;
      if (meter === undefined || llm === undefined) {
        // Harness services unavailable: mid-turn firing stays off, the turn/end
        // path keeps working (it needs no W/maxTokens).
        log("warn", "mid-turn firing disabled: harness tokenMeter/llm services not available");
        return;
      }

      // W (context window) and maxTokens come from the harness, mirroring
      // basic's pressure math (resolveModelInfo + durable request header).
      const header = typeof session.requestHeader === "function" ? session.requestHeader() : undefined;
      const headerConfig = header && header.config;
      if (!headerConfig || typeof headerConfig.provider !== "string" || headerConfig.provider.length === 0 || typeof headerConfig.model !== "string" || headerConfig.model.length === 0) return;
      const info = await llm.resolveModelInfo(headerConfig.provider, headerConfig.model, signal);
      if (signal !== undefined && signal.aborted) return;
      const windowTokens = info && info.context ? info.context.contextWindow : undefined;
      if (!Number.isInteger(windowTokens) || windowTokens <= 0) {
        log("info", `no context window for ${headerConfig.provider}/${headerConfig.model}; skipping mid-turn`);
        return;
      }
      const headerMax = Number.isSafeInteger(headerConfig.maxTokens) && headerConfig.maxTokens > 0 ? headerConfig.maxTokens : 0;
      const defaultMax = Number.isSafeInteger(info.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : 0;
      const maxTokens = headerMax || defaultMax;
      const pressure = windowTokens - maxTokens - resolvedConfig.headroomTokens;
      if (pressure <= 0) return;
      const microThreshold = Math.floor(Math.min(windowTokens * resolvedConfig.thresholdRatio, pressure)) - chunkTokens;

      const measurement = meter.measure(session);
      const totalTokens = measurement.totalTokens;
      if (totalTokens < microThreshold) return;

      const segments = foldSegments(session);
      if (segments.length === 0) {
        log("info", `mid-turn: nothing absorbable after the durable boundary; total ${totalTokens} >= ${microThreshold}`);
        return;
      }
      const selection = selectFoldRanges(session, segments);
      if (selection === null) {
        const absorbable = segments.reduce((sum, segment) => sum + segment.tokens, 0);
        log("info", `mid-turn: skip-guard holds — absorbable ${absorbable} tokens sit inside the locked window (>= ${lockedChunks * chunkTokens}); total ${totalTokens} >= ${microThreshold}`);
        return;
      }

      // Commit NEWEST range first: each replacement shadows only its own seqs,
      // so the older ranges' seqs stay valid for the commits that follow.
      let folded = 0;
      for (let k = selection.ranges.length - 1; k >= 0; k--) {
        const run = selection.ranges[k];
        const { entries, tools: compiledTools } = compileRangeEntries(session, run);
        if (entries.length === 0) continue;
        const blocks = frameCompiled(entries);
        if (blocks.length === 0 || blocks[0].text.length === 0) continue;
        const { tokens, tools } = rangeStatsOf(run, compiledTools);
        const meta = {
          phase: "mid-turn",
          turn,
          span: [run[0].seq, run[run.length - 1].seq],
          tokens,
          tools
        };
        if (commitReplacement(session, run, blocks, meta, `micro (mid-turn, pre-step, turn ${turn})`) !== null) folded++;
      }
      if (folded === 0) {
        log("warn", `mid-turn: ${selection.ranges.length} range(s) selected but none committed (pairing guard or empty content); total ${totalTokens} >= ${microThreshold}`);
        return;
      }
      deleteStaleFrames(session);
      log("info", `micro threshold state: total ${totalTokens} >= ${microThreshold} (${(100 * totalTokens / windowTokens).toFixed(1)}% of ${windowTokens}), folded ${folded}/${selection.ranges.length} range(s), foldable chunks ${selection.foldableChunks}`);
    } catch (error) {
      log("warn", `mid-turn fold failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * Per-turn consolidation (3.8): at a normal turn/end, fold the whole turn's
   * checkpoint block plus its remaining live content into ONE per-turn node,
   * capping checkpoint NODE overhead at O(turns). The node's content follows
   * the SAME fold semantics as every other fold (Q29): reasoning dropped, tool
   * call/result folded to pointers, everything else kept verbatim — the format
   * the compacting machinery produced before this session's changes (a plain
   * assistant text step stays as-is; no map card, no special final-answer
   * handling). Runs only when the turn's foldable span is contiguous from the
   * last per-turn node (no user message / frame in between); otherwise the
   * caller falls back to per-session folds.
   * @returns true when the consolidation committed.
   */
  const consolidateTurn = (session, turn) => {
    const nodes = Array.from(session.surface.nodes);
    if (nodes.length === 0) return false;
    const liveTurns = liveTurnSet(session);

    // The consolidation boundary is the LAST full-compaction node — phase
    // "turn" or "session" (both are produced by a full fold that already dropped
    // reasoning). This is exactly the record the intermediate fold stops at when
    // climbing from the end of the trajectory (boundaryIndex accepts both), so
    // once a segment is fully compacted the next turn's intermediate fold never
    // reaches below it. Mid-turn and reasoning checkpoints are NOT boundaries:
    // they still hold reasoning to be recompiled, so they fold into the current
    // segment. When no full compaction exists yet (fresh session), the boundary
    // is the start of the dialog (boundaryIdx stays -1).
    let boundaryIdx = -1;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
      if (!isPluginNode(event)) continue;
      const meta = checkpointMetaOf(event);
      if (meta !== null && (meta.phase === "turn" || meta.phase === "session")) {
        boundaryIdx = i;
        break;
      }
      if (meta === null) {
        // Legacy checkpoint (pre-metadata): treat as a per-session boundary.
        boundaryIdx = i;
        break;
      }
    }

    // Build the fold segments after the boundary: each contiguous run of
    // foldable nodes / checkpoints, split by real user messages (turn starts and
    // steers). Real user messages stay live; every segment between them folds
    // into its own per-turn node. Decorative plugin notes and injected frames
    // are skipped as prefix — they stay live and must not start a segment.
    const segments = [];
    let seg = [];
    let started = false;
    for (let i = boundaryIdx + 1; i < nodes.length; i++) {
      const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
      if (isFoldableNode(event) || isBoundaryNode(event)) {
        started = true;
        const node = projectNode(session, nodes[i]);
        if (node !== null) seg.push(node);
        continue;
      }
      if (event !== undefined && event !== null && event.type === "user/message") {
        const source = event.data && event.data.source;
        if (source !== null && source !== undefined && source.kind === "user") {
          if (seg.length > 0) segments.push(seg);
          seg = [];
          started = false;
          continue;
        }
      }
      if (started) {
        if (seg.length > 0) segments.push(seg);
        seg = [];
        started = false;
      }
      // leading non-foldable prefix (system prompt, frames, user question,
      // decorative plugin notes): stays live below the replaced range.
    }
    if (seg.length > 0) segments.push(seg);

    // Fold each segment into its own per-turn node, NEWEST FIRST: each
    // commitReplacement replaces a contiguous range with one node, so folding
    // the newest segment keeps the older segments' seqs valid (their ranges are
    // untouched). Folding oldest-first would invalidate the snapshot mid-loop.
    let committed = false;
    for (let k = segments.length - 1; k >= 0; k--) {
      const run = segments[k];
      if (run.length === 0) continue;
      const hasFoldable = run.some((n) => isFoldableNode(n.event));
      const hasIntermediate = run.some((n) => {
        const meta = checkpointMetaOf(n.event);
        return meta !== null && meta.mode === "intermediateFold" && Array.isArray(meta.shadowedSeqs) && meta.shadowedSeqs.length > 0;
      });
      if (!hasFoldable && !hasIntermediate) continue;
      if (runIsLive(run, liveTurns)) continue;

      // Content follows full-fold semantics through the shared range compiler:
      // intermediate checkpoints are recompiled from their original frames,
      // every other checkpoint carries over verbatim in surface order.
      const { entries, tools: compiledTools } = compileRangeEntries(session, run);
      if (entries.length === 0) continue;
      const blocks = frameCompiled(entries);
      if (blocks.length === 0 || blocks[0].text.length === 0) continue;

      const { tokens, tools } = rangeStatsOf(run, compiledTools);
      // The segment's turn: prefer the turn carried by its content (assistant
      // messages or intermediate checkpoint metas), falling back to the passed
      // turn. Correct even when consolidating accumulated content from earlier
      // turns in one pass.
      let segTurn = Number.isSafeInteger(turn) ? turn : 0;
      for (const node of run) {
        const meta = checkpointMetaOf(node.event);
        if (meta !== null && Number.isSafeInteger(meta.turn)) { segTurn = meta.turn; break; }
        if (node.event && node.event.data && Number.isSafeInteger(node.event.data.turn)) { segTurn = node.event.data.turn; break; }
      }
      const meta = {
        phase: "turn",
        turn: segTurn,
        span: [run[0].seq, run[run.length - 1].seq],
        tokens,
        tools
      };
      commitReplacement(session, run, blocks, meta, "micro (turn/end consolidation)");
      committed = true;
    }
    return committed;
  };

  /**
   * Frame policy (3.9): delete old copies of the dedupe-able injected frames
   * (skill-catalog, agent-instructions, goal, runtime-context), keeping only
   * the LATEST version per frame type. Real user messages and non-dedupe live
   * messages (agent-message relays, tool-jobs, session-reference,
   * subagent-settled) always stay. The durable log keeps the originals
   * (recall works).
   */
  const deleteStaleFrames = (session) => {
    try {
      const nodes = Array.from(session.surface.nodes);
      // group by frame kind, in surface order
      const byKind = new Map();
      for (let i = 0; i < nodes.length; i++) {
        const event = session.eventAt ? session.eventAt(nodes[i]) : undefined;
        if (event === undefined || event === null || event.type !== "user/message") continue;
        const source = event.data && event.data.source;
        if (source === null || source === undefined || !DEDUPE_FRAME_KINDS.has(source.kind)) continue;
        // never touch the latest copy per kind
        let list = byKind.get(source.kind);
        if (list === undefined) {
          list = [];
          byKind.set(source.kind, list);
        }
        list.push({ idx: i, seq: nodes[i], event });
      }
      for (const [kind, list] of byKind) {
        if (list.length < 2) continue;
        const latest = list[list.length - 1];
        for (const stale of list.slice(0, -1)) {
          const message = session.deriveEventMessage(stale.event);
          const node = { seq: stale.seq, event: stale.event, message, price: estimateMessage(message) };
          const blocks = [{ type: "text", text: `[compaction: older ${kind} frame (${seqRef(stale.seq)}) removed; latest kept (${seqRef(latest.seq)})]` }];
          const meta = { phase: "frame-deleted", kind, span: [stale.seq, stale.seq] };
          const replacementSeq = commitReplacement(session, [node], blocks, meta, `micro (frame policy, ${kind})`);
          if (replacementSeq !== null) {
            log("info", `deleted stale ${kind} frame seq ${stale.seq} (latest seq ${latest.seq}) -> seq ${replacementSeq}`);
          }
        }
      }
    } catch (error) {
      log("warn", `frame deletion failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const runCompaction = (agent, opts = {}) => {
    try {
      const session = agent.session;
      if (session === undefined || session.surface === undefined || typeof session.eventAt !== "function") {
        log("warn", `Failed to run, session object keys: ${Object.keys(session)}`);
        return;
      }

      const { sessions, attachmentUsers } = pendingWork(session);

      // Early return only when there is truly nothing to do. With the instant
      // (intermediate) fold, every tool step becomes ONE checkpoint node, so a
      // session run never reaches 2 nodes (each step = checkpoint + the final
      // 1-node assistant tail). `consolidateTurn` below still needs to run to
      // recompile those checkpoints from their originals (D5); without this
      // relaxation it would never fire and each step would stay a separate
      // checkpoint forever. Only INTERMEDIATE checkpoints trigger it — an old
      // turn/session checkpoint alone must not fold a lone text-only answer
      // (that would be a behavior regression).
      let hasIntermediate = false;
      if (sessions.length === 0 && attachmentUsers.length === 0) {
        for (const seq of session.surface.nodes) {
          const meta = checkpointMetaOf(session.eventAt ? session.eventAt(seq) : undefined);
          if (meta !== null && meta.mode === "intermediateFold" && Array.isArray(meta.shadowedSeqs) && meta.shadowedSeqs.length > 0) {
            hasIntermediate = true;
            break;
          }
        }
        if (!hasIntermediate) return;
      }

      // Normal turn end: try the per-turn consolidation (3.8) first. It only
      // runs when the turn's foldable span is contiguous from the last per-turn
      // summary; otherwise fall back to the per-session folds below.
      let replaced = 0;
      if (consolidateTurn(session, opts.turn)) replaced = 1;

      if (replaced === 0) {
        const liveTurns = liveTurnSet(session);
        for (const span of sessions) {
          if (spanOnlyReasoning(session, span)) {
            log("info", `session (seqs ${span[0]}-${span[span.length - 1]}) is reasoning-only; no compaction`);
            continue;
          }
          if (runIsLive(span.map((seq) => ({ seq, event: session.eventAt ? session.eventAt(seq) : undefined })), liveTurns)) continue;

          // project each surface node to a message; skip non-projecting nodes.
          const shadowed = [];
          for (const seq of span) {
            const node = projectNode(session, seq);
            if (node !== null) shadowed.push(node);
          }
          if (shadowed.length === 0) continue;

          const nodes = shadowed.map((n) => ({ seq: n.seq, message: n.message }));
          const { entries, stats } = compileNodes(nodes, resolvedConfig);
          if (entries.length === 0) continue;
          const blocks = frameCompiled(entries);

          const start = shadowed[0].seq;
          const end = shadowed[shadowed.length - 1].seq;
          const turnOfSpan = Number.isSafeInteger(opts.turn) ? opts.turn : (shadowed[0].event.data && shadowed[0].event.data.turn);
          const meta = {
            phase: "session",
            turn: Number.isSafeInteger(turnOfSpan) ? turnOfSpan : 0,
            span: [start, end],
            tokens: shadowed.reduce((acc, n) => {
              const inner = checkpointMetaOf(n.event);
              if (inner !== null && Number.isSafeInteger(inner.tokens) && inner.tokens > 0) return acc + inner.tokens;
              return acc + (n.price || 0);
            }, 0),
            tools: stats.tools
          };
          const replacementSeq = commitReplacement(session, shadowed, blocks, meta, `micro (turn/end, session seqs ${start}-${end})`);
          if (replacementSeq !== null) {
            replaced++;
          }
        }
      }

      // Fold attachments in every real user message the agent has already passed
      // into recall links, keeping the text.
      for (const attachmentUser of attachmentUsers) {
        const event = session.eventAt ? session.eventAt(attachmentUser) : undefined;
        if (event === undefined || event === null) continue;
        const message = session.deriveEventMessage(event);
        if (message === null || message === undefined || message.content === undefined) continue;
        const attachments = userMessageAttachments(message);
        if (attachments.length === 0) continue;

        const node = { seq: attachmentUser, event, message, price: estimateMessage(message) };
        const blocks = deepFreeze(foldUserAttachments(message, attachmentUser));
        // Tool-pairing floor (3.10): same contract as commitReplacement, which
        // this path bypasses because it writes its own lifecycle.
        if (!pairingSafeSpan(session, attachmentUser, attachmentUser, "micro (attachment fold)")) continue;
        const replacementMessage = deepFreeze({
          id: newMessageId(),
          role: "user",
          content: blocks,
          source: { kind: PLUGIN_KIND }
        });

        const compactionId = newMessageId();
        const lifecycle = { compactionId, turn: openTurnOf(session) };
        const startEvent = session.append("compaction/start", lifecycle);
        const summaryEvent = session.append("compaction/summary", {
          compactionId,
          shadowedRange: { start: attachmentUser, end: attachmentUser },
          shadowedSeqs: [attachmentUser],
          shadowedTokenCount: node.price
        });

        const replacement = session.append("user/message", replacementMessage, {
          surfaceOp: { op: "replace", startSeq: attachmentUser, endSeq: attachmentUser },
          sourceEventSeqs: [startEvent.seq, summaryEvent.seq, attachmentUser]
        });
        session.append("compaction/end", lifecycle);

        const netSaved = node.price - estimateMessage(replacementMessage);
        log("info", `folded ${attachments.length} attachment(s) in user message seq ${attachmentUser} into seq ${replacement.seq}; saved ${netSaved} tokens`);
        replaced++;
      }

      // Frame policy: delete stale injected frame copies if any.
      deleteStaleFrames(session);

      // The replacements are persisted by the engine's own write-behind
      // (SessionWriteBehind drains the buffer on its 200ms deadline and on
      // session dispose). We deliberately do NOT call ctx.sessions.flush here:
      // an explicit flush during an abnormal turn end (interrupted/aborted)
      // forces a durable write while the tool-delta stream is still open, which
      // can reorder buffered deltas after the turn's closing events and corrupt
      // the seq sequence. Letting the engine flush at its own quiescent point
      // keeps the seq order intact.
    } catch (error) {
      log("warn", `compaction failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Start resolving the pairing oracle NOW (3.10). `apply` runs when the plugin
  // mounts — long before the first fold — so the first trigger already holds the
  // helpers instead of skipping one fold while the import settles; a fold
  // attempted before they arrive is refused (fail-closed), never unchecked.
  pairing();

  // ── mid-turn trigger: agent/pre-step, BEFORE basic ─────────────────────────
  // The host-plane listener registers before the preset-plane basic listener,
  // and `{ prepend: true }` pins the order as belt-and-suspenders (3.1). The
  // fold commits synchronously inside this handler (no microtask — none of
  // `session.append` is open at pre-step, and deferring would let basic's
  // pressure measurement see the PRE-fold surface and double-compact). The
  // waterfall waits for this listener before calling the next one, so basic
  // always measures the post-fold surface on the same step.
  ctx.on("agent/pre-step", async ({ agent, turn, step, signal }, next) => {
    try {
      await runIntermediateFold(agent, turn);
      await runMidTurn(agent, turn, signal);
    } catch (error) {
      log("warn", `mid-turn pre-step handler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return next();
  }, { prepend: true });

  // ── trigger: compact once per completed request ───────────────────────────
  // Anchor on `turn/end` (a `session/event`), which the agent loop appends in
  // the turn's `finally` AFTER every assistant message is committed, so the
  // surface is complete. Every assistant/tool session since our last
  // replacement is folded; user messages and injected frames stay live.
  //
  // When the turn ended abnormally — `error` (request failed), `max-tokens`
  // ("Output token limit reached": reply cut off), `aborted` (cancelled
  // mid-turn), `blocked` (rejected before any step ran) — or when the last
  // assistant message of a completed turn is reasoning only, compaction is
  // SKIPPED entirely: reasoning removal is owned by the `intermediateFold`
  // flag, and a problematic turn's reasoning ALWAYS stays live (especially
  // with `intermediateFold` off) so the interrupted reply / chain of thought
  // survives for a "Continue" prompt. The old `keepLastSession` /
  // `runAbnormalFold` paths were removed; `compactOnAbnormal` is now inert.
  ctx.on("session/event", (session, event) => {
    try {
      if (event.type !== "turn/end") return;
      const reason = event.data && event.data.reason;
      const kind = reason && reason.kind;
      const turn = event.data && event.data.turn;
      const abnormal = kind === "error" || kind === "max-tokens" || kind === "aborted" || kind === "blocked";
      const reasoningOnly = lastAssistantOnlyReasoning(session, turn);
      const agent = ctx.agents.get(session.id);
      if (agent === undefined) return;
      // `session/event` fires synchronously INSIDE `session.append("turn/end", …)`,
      // while that append is still being published. `runCompaction` itself calls
      // `session.append`, which is forbidden while another append is open
      // ("session append cannot reenter while another append is being published").
      // Defer the compaction to a microtask so the `turn/end` publication closes
      // first; the surface is already complete by then.
      queueMicrotask(() => {
        try {
          if (abnormal || reasoningOnly) {
            // Reasoning stays live on a problematic turn end — nothing to fold.
            log("info", `turn ${turn} ended ${abnormal ? `with ${kind}` : "reasoning-only"}: keeping reasoning live, skipping compaction`);
          } else {
            runCompaction(agent, { turn });
          }
        } catch {
          /* never break the driver */
        }
      });
    } catch {
      /* never break the driver */
    }
  });
}

export { apply, inject, name };