# dsh-client-ui-compaction-micro

DSH Web UI plugin: renders a transcript marker at every `dsh-compaction-micro`
compaction point — *"Micro-compaction — N history items (~M tokens freed)"*,
styled as a system row (faded, 13px) with a `IconSkillOutline16` leading icon
(scaled to 14px, from `@deepseek-ai/dsh-client-ui-primitives`). The seq range is
not shown; consecutive micro compactions are collapsed into one marker that sums
items and freed tokens across the run.

The token figure is NET: the summary's `shadowedTokenCount` is the GROSS price of
the shadowed nodes, and the marker subtracts the price of the replacement message
that carries the folded content. A gross figure reads as savings and is not one —
a fold that re-wraps its own checkpoint frees nothing while reporting its full
price.

## What it does

`dsh-compaction-micro` emits a `compaction/summary` event (with
`shadowedSeqs` / `shadowedTokenCount` / `shadowedRange`, bracketed by a v4
`compaction/start` ... `compaction/end` lifecycle) right before each
replacement commit. The built-in UI compaction marker is hardwired to the
standard provider (`source.kind === "compact"` and a `compactionId`), so the
micro provider's replacements render nothing in the transcript. This plugin
claims exactly the micro-style summaries — `compaction/summary` events whose
data carries the micro shadow-price fields but none of the standard provider's
summary content (`summary` / `provider` / `model` are always present on
standard summaries, so there is no overlap) — and renders its own marker via
the `conversation.chat.node` keyed slot.

No change to `dsh-compaction-micro` is required: implementation and
visualization stay separate.

## Layout

- `src/client.js` — the source of the browser bundle (logic + CSS rules).
- `lib/client.js` — the actual browser bundle (client-modules format),
  **generated** from `src/client.js` by `npm run build` (`scripts/build.mjs`).
- `lib/index.js` — host half (no host-side behavior; makes the row appear in
  the host composition).
- `cordis.patch.yml` — inserts the plugin row into the web profile roster.

Edit `src/client.js` and run `npm run build` to regenerate `lib/client.js`;
the browser loads `lib/client.js`. `npm run check` verifies the two are in
sync (fails when `lib` is stale).

## Wiring

The bundle is registered through the web profile's `dsh.profile.bundles`
list (pnpm workspace symlink) and the `dsh.bundle.patch` manifest field, which
applies `cordis.patch.yml` to insert the plugin row. The browser half is
discovered through the package.json `dsh.client` declaration.
