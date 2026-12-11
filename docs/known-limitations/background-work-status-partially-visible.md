# Background work status is only partially visible

Status: reproduced on 2026-12-04 (ZCode CLI 0.18.3, Paseo 0.19.1).

## Some completions leave no trace in the timeline

When background work reports back while the session is idle, ZCode starts a
turn for the result, and the plugin shows a `Background result` card titled
with ZCode's summary of the work right before the model's reply. Results that
arrive together become one turn, and the card joins their titles with a
middle dot (`·`). ZCode also updates the original tool card, for example a
backgrounded `Bash` call, with the final output.

When a result arrives while a turn is running, ZCode adds it to that turn
instead. It starts no turn and does not update the original tool card, so
Paseo shows no `Background result` card, and the tool card keeps its
`Command running in background ...` output. The model still receives the
result and may mention it in its reply.

ZCode sends no V4 timeline row for these mid-turn results. The composer pill
still updates the running task count from ZCode’s background work state.

Reference: `persistBackgroundTaskNotificationBatch` in ZCode's
`apps/zcode-cli/packages/core/src/runtime/methods/background-notifications.ts`.

## The Background work panel stays empty

Paseo lists an agent's running shells and monitors in its Background work
panel and lets the user stop them there. Built-in providers fill the panel with
`background_work` events, but the Paseo plugin SDK has no such event, so this
plugin shows running ZCode tasks in a separate Background work pill above the
composer. Open the pill to see the task titles and stop cancellable tasks.

Paseo renders the pill and the popover or compact-layout sheet through
`addComposerPillItem`. The plugin renders the task rows and stop buttons inside
that surface. Paseo 0.21.1's public plugin SDK does not expose the built-in
Background work row component for reuse.

Paseo also counts only that background work when it shows an agent as
Waiting. A ZCode agent whose turn has ended therefore shows as finished, not
Waiting, while its ZCode tasks still run.

Revisit when the plugin SDK lets a provider list and stop its background work.
See [8. Background work pill](../decisions/0008-background-work-pill.md).
