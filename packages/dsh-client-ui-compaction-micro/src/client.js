// Compaction-micro UI marker — client half (source of the generated
// lib/client.js bundle).
//
// Renders a transcript marker at every dsh-compaction-micro compaction point:
// "Micro-compaction — N history items (~M tokens freed)". The fact is read from
// the plugin's `compaction/summary` events (shadowedSeqs / shadowedTokenCount)
// and from the replacement messages that follow them: the summary carries the
// GROSS price of the shadowed nodes, the replacement carries what the fold costs
// to keep, and the marker shows the difference — the tokens actually freed. A
// gross figure reads as savings and is not one: a fold that re-wraps its own
// checkpoint frees nothing while reporting its full price.
//
// Consecutive micro compactions are collapsed into ONE marker: a run continues
// while the stream between summaries carries only the plugin's own events —
// its replacement messages (user/message with source.kind ===
// "plugin:dsh-compaction-micro") and its v4 lifecycle bracket
// (compaction/start ... compaction/end) — the transcript-adjacent case
// (several spans folded in one turn/end). Any real content (user/assistant/tool
// events, injected frames, standard-provider summaries) breaks the run and
// starts a new marker. The merged marker sums items and freed tokens across the
// run; the seq range is deliberately not shown.
//
// Why a separate definition instead of reusing the built-in compaction marker:
// the built-in `compactionDefinition` (dsh-client-ui-chat) is hardwired to the
// standard provider's contract — it requires the checkpoint's `source.kind` to
// be the standard compact kind and the `compaction/summary` event to carry a
// `compactionId`. dsh-compaction-micro writes
// `source.kind === "plugin:dsh-compaction-micro"` and (since the v4 lifecycle
// fix) also brackets its summaries with a `compactionId`, so its replacements
// (replacement-surface events, model-only) are claimed by no chat definition
// and currently render nothing in the transcript. This plugin claims exactly
// the micro-style summary events — `compaction/summary` whose data carries the
// micro shadow-price fields but none of the standard provider's summary
// content (`summary`/`provider`/`model` are always present on standard
// summaries, so there is no overlap) — and renders its own marker via the
// `conversation.chat.node` keyed slot. No change to dsh-compaction-micro is
// required: visualization lives entirely here.
//
// The same v4 lifecycle makes the built-in marker claim every micro fold: it
// matches `compaction/start|summary|end` by `compactionId`, and a fold that
// lands no standard checkpoint leaves it rendering a permanent progress row —
// "compact / Completed" — beside this marker. That row is suppressed below.
//
// lib/client.js is GENERATED from this file by `npm run build`
// (scripts/build.mjs): the body below is wrapped in the client-modules bundle
// format (window.__ModuleLoader__.load({ id, factory })) with `react` and
// `@deepseek-ai/dsh-client-ui-primitives` required from the platform seed, and
// the CSS below is injected once at materialization. Do not edit lib/client.js
// by hand — edit this file and run `npm run build`.

import { IconSkillOutlineMedium } from "@deepseek-ai/dsh-client-ui-primitives";

// CSS for the marker, injected once at materialization. Uses the same
// data-plugin-css guard the official client bundles use so re-materialization
// (HMR / reload) does not duplicate the <style> tag.
const css = [
  ".cmc-row{display:flex;align-items:center;min-width:0;contain:size layout;height:calc(24px + var(--dsh-content-font-delta,0px))}",
  ".cmc-leading{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-secondary);flex:none;place-items:center;margin-right:6px;display:inline-grid}",
  ".cmc-leading svg{width:calc(14px + var(--dsh-content-font-delta,0px));height:calc(14px + var(--dsh-content-font-delta,0px))}",
  ".cmc-title{flex:none;color:var(--dsw-alias-label-secondary);font-weight:400;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap}",
  ".cmc-sep{flex:none;width:2px;height:2px;border-radius:1px;background:var(--dsw-alias-label-caption);margin:0 8px}",
  ".cmc-summary{min-width:0;color:var(--dsw-alias-label-tertiary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
].join("");

const NS = "compaction-micro";

const en = {
  "compaction.title": "Micro-compaction",
  "compaction.completed": "{items} history items (~{tokens} tokens freed)",
  "compaction.unavailable": "Compaction summary unavailable"
};

const ru = {
  "compaction.title": "Микро-сжатие",
  "compaction.completed": "сжато {items} элементов (~{tokens} токенов)",
  "compaction.unavailable": "Сводка сжатия недоступна"
};

// ── replacement price ───────────────────────────────────────────────────────
// The marker reports tokens FREED, so it needs the price of each replacement
// message. This mirrors the plugin's vendored heuristic (estimateContent /
// estimateMessage in dsh-compaction-micro): 4 chars per token, 4 tokens of
// per-block overhead, 4 per message.
const CHARS_PER_TOKEN = 4;
const BLOCK_OVERHEAD = 4;

const estimateContent = (content) => {
  let tokens = 0;
  for (const block of content ?? []) {
    if (block === null || block === undefined) continue;
    if (block.type === "text") {
      tokens += Math.ceil((block.text ?? "").length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
      continue;
    }
    tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN);
  }
  return tokens;
};

const estimateMessage = (message) => estimateContent(message.content) + BLOCK_OVERHEAD;

// ── consecutive-run merge state ─────────────────────────────────────────────
// The match function is shared across sessions (one ConversationEventRegistry)
// and session events carry no session id, so the run state lives at module
// level. The seq-monotonicity guard resets it on session switch or window
// rebuild: seqs strictly increase within one session's stream, so a
// non-increasing event means a different session and must not continue the
// previous run. (Chunk events without a surface seq are ignored by the guard.)
let lastEventSeq = -1;
let lastMicroKind = "other"; // "summary" | "replacement" | "other"
let currentRunId = null;

/**
 * Match one micro-compaction event and group consecutive ones into a single run.
 * A `compaction/summary` carrying the micro shadow-price fields is claimed — the
 * standard provider always emits its summary content (`summary`/`provider`/
 * `model`), so those belong to the built-in marker and are never claimed here.
 * The plugin's own replacement message is claimed too, so the marker can price
 * what the fold kept and report freed tokens instead of gross. A summary
 * continues the current run (role "update", same id) when the previous
 * micro-relevant event was another summary, a replacement message, or one of the
 * plugin's lifecycle markers (`compaction/start` / `compaction/end`, which
 * bracket every micro summary and are treated as transparent); anything else
 * (real content, injected frames, a different session) starts a new run (role
 * "start", id "micro-<seq>").
 * @param event - a session event.
 * @returns a match record, or null when the event is not claimed by this marker.
 */
const microSummaryMatch = (event) => {
  if (Number.isSafeInteger(event.seq)) {
    if (event.seq <= lastEventSeq) {
      lastMicroKind = "other";
      currentRunId = null;
    }
    lastEventSeq = event.seq;
  }
  if (event.type === "user/message") {
    // For user/message events the event data IS the message (dsh-session
    // projectMessage: `case "user/message": return event.data`), so the
    // plugin source sits at data.source, not data.message.source.
    const source = event.data && event.data.source;
    if (source === null || source === undefined || source.kind !== "plugin:dsh-compaction-micro") {
      lastMicroKind = "other";
      return null;
    }
    lastMicroKind = "replacement";
    // The replacement joins the run so the marker can subtract its price from
    // the gross shadowed price and show what the fold actually freed. A
    // replacement with no open run (its summary lies before the visible window)
    // is skipped.
    return currentRunId === null ? null : { id: currentRunId, role: "update" };
  }
  if (event.type === "compaction/start" || event.type === "compaction/end") {
    // The micro plugin brackets every compaction with a v4 lifecycle
    // (compaction/start ... compaction/end, turn: null), so between two
    // consecutive summaries the stream carries the plugin's own lifecycle
    // markers. They are invisible metadata, not transcript content — leave
    // the run state untouched so the run keeps collapsing. A standard
    // provider compaction still breaks the run at its own summary (which
    // always carries summary/provider/model and is never claimed here).
    return null;
  }
  if (event.type !== "compaction/summary") {
    lastMicroKind = "other";
    return null;
  }
  const data = event.data;
  if (data === null || typeof data !== "object") {
    lastMicroKind = "other";
    return null;
  }
  // The micro plugin brackets its summaries with a v4 compaction lifecycle
  // (compactionId), so a compactionId no longer distinguishes micro from
  // standard summaries. The standard provider always emits its summary
  // content (`summary` blocks, `provider`, `model`); the micro plugin emits
  // only the shadow-price fields, so their presence is the discriminator.
  if (data.summary !== undefined || data.provider !== undefined || data.model !== undefined) {
    lastMicroKind = "other";
    return null;
  }
  if ((lastMicroKind === "summary" || lastMicroKind === "replacement") && currentRunId !== null) {
    lastMicroKind = "summary";
    return { id: currentRunId, role: "update" };
  }
  currentRunId = "micro-" + event.seq;
  lastMicroKind = "summary";
  return { id: currentRunId, role: "start" };
};

/**
 * Build the chat-view node for one micro compaction marker (one run of
 * consecutive summaries and their replacements). Items are summed across every
 * summary in the run; tokens are the NET figure — the gross shadowed price minus
 * the price of the replacements that carry the folded content. The seq range is
 * deliberately not shown.
 * @param context - the assembled business Context (its matches are the run's summaries and replacements).
 * @returns a chat-target node, or null when there is no summary to render.
 */
const microCompactionNode = (context) => {
  const summaries = context.matches.filter((match) => match.event.type === "compaction/summary");
  if (summaries.length === 0) return null;
  const replacements = context.matches.filter((match) => match.event.type === "user/message");
  let shadowedItemCount = 0;
  let freedTokenCount = 0;
  let valid = true;
  for (const match of summaries) {
    const data = match.event.data;
    if (Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0)) {
      shadowedItemCount += data.shadowedSeqs.length;
    } else {
      valid = false;
    }
    if (Number.isSafeInteger(data.shadowedTokenCount) && data.shadowedTokenCount >= 0) {
      freedTokenCount += data.shadowedTokenCount;
    } else {
      valid = false;
    }
  }
  for (const match of replacements) {
    const message = match.event.data;
    if (message !== null && typeof message === "object") freedTokenCount -= estimateMessage(message);
  }
  if (freedTokenCount < 0) freedTokenCount = 0;
  if (!valid) {
    shadowedItemCount = null;
    freedTokenCount = null;
  }
  const first = summaries[0];
  return {
    key: context.key,
    kind: "micro-compaction",
    id: context.id,
    target: "chat",
    anchorSeq: first.event.seq,
    location: context.start?.location ?? context.matches[0]?.location ?? { kind: "unresolved" },
    visibility: "visible",
    data: {
      seq: first.event.seq,
      time: first.event.time,
      shadowedItemCount,
      freedTokenCount
    }
  };
};

const microCompactionDefinition = {
  kind: "micro-compaction",
  target: "chat",
  match: microSummaryMatch,
  start: () => ({}),
  update: (state, match) => ({ summary: match }),
  buildViewNode: microCompactionNode
};

// ── built-in progress-row suppression ───────────────────────────────────────
// The built-in chat compaction Definition (kind "compaction") claims every
// compaction lifecycle by its `compactionId` and renders a progress row until a
// standard checkpoint lands. A micro fold brackets its summary with that
// lifecycle — the v4 log format requires it — but lands a plugin checkpoint the
// built-in never recognizes, so the progress row stays forever.
//
// The Definition registry owns one Definition per kind and hands its disposer to
// the registering plugin, so there is no unregister or override hook. The
// built-in Definition is therefore wrapped in place: its `buildViewNode` returns
// null for a Context whose only evidence is a micro summary with no standard
// checkpoint, and delegates every other Context unchanged. A frozen Definition
// keeps upstream rendering (the duplicate row returns, nothing breaks).
const COMPACT_CHECKPOINT_KIND = "compact-checkpoint";

const isMicroSummaryEvent = (event) => {
  if (event === null || typeof event !== "object") return false;
  if (event.type !== "compaction/summary") return false;
  const data = event.data;
  if (data === null || typeof data !== "object") return false;
  return data.shadowedSeqs !== undefined
    && data.summary === undefined
    && data.provider === undefined
    && data.model === undefined;
};

const isStandardCheckpointEvent = (event) => {
  if (event === null || typeof event !== "object") return false;
  if (event.type !== "user/message") return false;
  const data = event.data;
  if (data === null || typeof data !== "object") return false;
  const source = data.source;
  return source !== null && typeof source === "object" && source.kind === COMPACT_CHECKPOINT_KIND;
};

const wrappedDefinitions = new WeakSet();

/**
 * Wrap the built-in chat compaction Definition so a micro fold renders this
 * plugin's marker alone. Idempotent per Definition object; re-run on every
 * registry change so a reloaded chat bundle is wrapped again.
 * @param events - the uiConversation Definition registry.
 */
const suppressMicroProgressRows = (events) => {
  for (const definition of events.entries()) {
    if (definition.kind !== "compaction" || definition.target !== "chat") continue;
    if (wrappedDefinitions.has(definition)) continue;
    const build = definition.buildViewNode;
    if (typeof build !== "function") continue;
    wrappedDefinitions.add(definition);
    const wrapped = function (context) {
      const matches = context !== null && typeof context === "object" && Array.isArray(context.matches)
        ? context.matches
        : [];
      if (!matches.some((match) => isStandardCheckpointEvent(match.event))
        && matches.some((match) => isMicroSummaryEvent(match.event))) return null;
      return build.call(this, context);
    };
    try {
      definition.buildViewNode = wrapped;
    } catch {
      // Frozen Definition: leave upstream rendering in place.
    }
  }
};

/**
 * Renderer for the `conversation.chat.node` keyed slot. Reads the marker facts
 * off the routed node and shows a compact one-line row.
 * @param props - `{ node, t }` where `node` is the chat view node (data carries
 *   the summary projection) and `t` is the NS-bound translator.
 */
const MarkerView = ({ node, t }) => {
  const data = node.data;
  const summary = data.shadowedItemCount !== null && data.freedTokenCount !== null
    ? t("compaction.completed", { items: data.shadowedItemCount, tokens: data.freedTokenCount })
    : t("compaction.unavailable");
  return React.createElement("div", { className: "cmc-row" },
    React.createElement("span", { className: "cmc-leading", "aria-hidden": true },
      React.createElement(IconSkillOutlineMedium, {})
    ),
    React.createElement("span", { className: "cmc-title" }, t("compaction.title")),
    React.createElement("span", { className: "cmc-sep", "aria-hidden": true }),
    React.createElement("span", { className: "cmc-summary" }, summary)
  );
};

export const inject = ["slots", "uiConversation", "locale"];

export function apply(ctx) {
  const { slots, uiConversation, locale } = ctx;
  ctx.effect(() => locale.register(NS, { en, ru }), "compaction-micro: dictionaries");
  uiConversation.events.register(microCompactionDefinition);
  ctx.effect(() => {
    const events = uiConversation.events;
    suppressMicroProgressRows(events);
    return events.subscribe(() => suppressMicroProgressRows(events));
  }, "compaction-micro: built-in compaction row suppression");
  slots.inject("conversation.chat.node", () => slots.register(
    { name: "conversation.chat.node", key: "micro-compaction", locale: NS },
    MarkerView
  ));
}
