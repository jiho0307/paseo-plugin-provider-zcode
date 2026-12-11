# 8. Background work pill

In force since 2026-12-04. Verified against @getpaseo/plugin 0.21.1 and Paseo 0.21.1.

## Context

Paseo fills its Background work panel from the `background_work` event, which the plugin SDK's
`ProviderEvent` union does not have. Paseo drops plugin events it does not define, and a plugin
connection has no function for stopping background work.

## Decision

The panel stays empty. A client contribution adds a pill in the composer's track row through
`addComposerPillItem`, and the task list reaches it through a dedicated subscription and a
dedicated stop RPC registered by the plugin server.

## Alternatives considered

- A timeline card through `addTimelineRenderer`: it sits in the conversation flow and has to be
  scrolled to.
- An agent panel through `addAgentPanel`: the whole layout would have to be built.

## Revisit when

The SDK lets a provider report its background work and stop it. Tracked in
[Discussion #9885](https://github.com/getpaseo/paseo/discussions/9885). Once supported, move the
list to the built-in panel, remove the pill and the dedicated subscription and RPC, and keep the fix
that deduplicates completion cards. Verified in the Paseo web UI.
