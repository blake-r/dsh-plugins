/**
 * dsh-client-ui-wider-chat
 *
 * Host plugin: widens the conversation output column to full width and keeps
 * the composer card aligned with it.
 *
 * Mechanism (client >= 0.3.0-rc):
 *   `.wSkVaW_body` (= `[data-conversation-content]`) derives every width from
 *   two inputs:
 *     --dsh-chat-content-width-resolved   registered <length>, inherits:false,
 *                                         default clamp(680px, column * .64, 880px)
 *     --dsh-chat-content-width            = resolved; drives the message column
 *                                         max-width and the composer card width
 *   The client publishes its own width as `--dsh-conversation-column-width`
 *   (inline px on the same element), so a length derived from it adapts to any
 *   window size without JS.
 *
 * Overrides on `[data-conversation-content]` with `!important`:
 *   resolved      -> max(748px, column - margin*2)
 *   content width -> same value
 *   composer card -> same value (or config.composerWidth when set)
 *
 * The end-inset padding of `.wSkVaW_scrollBody` is computed from `resolved`, so
 * overriding `resolved` also removes the empty right band that otherwise
 * squeezes the column to ~68% of the pane.
 *
 * The `max(748px, ...)` floor keeps older clients usable: without
 * `--dsh-conversation-column-width` (registered initial-value 0) the expression
 * degrades to the previous 748px minimum instead of collapsing.
 *
 * Legacy fallback for pre-0.3 clients keeps the percentage rule on the
 * `[data-phase]` root.
 *
 * Config:
 *   margin         gutter in px on each side of the column (default 32)
 *   composerWidth  fixed composer card width in px (default null = match column)
 *
 * The style is injected into the served index.html head via the
 * `webserver/index-inject` event (kind: 'style').
 */
export const name = 'dsh-client-ui-wider-chat';

const DEFAULT_MARGIN = 32;

export function apply(ctx, config = {}) {
  const margin = Number.isFinite(config.margin) && config.margin >= 0 ? config.margin : DEFAULT_MARGIN;
  const composerWidth = Number.isFinite(config.composerWidth) && config.composerWidth > 0 ? `${config.composerWidth}px` : null;
  const width = `max(748px,calc(var(--dsh-conversation-column-width) - ${margin * 2}px))`;
  const text = [
    '[data-phase]{--dsh-chat-content-width:max(748px,calc(100% - 64px))!important}',
    `[data-conversation-content]{--dsh-chat-content-width-resolved:${width}!important;`,
    `--dsh-chat-content-width:${width}!important;`,
    `--dsh-composer-card-max-width:${composerWidth ?? width}!important}`,
  ].join('');
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'style', text });
  });
}
