# 8. Background work pill

In force since 36c5d99 (2026-12-04). Verified against @getpaseo/plugin 0.19.0 and Paseo 0.19.1.

## Context

Paseo fills its Background work panel from the `background_work` event, which the plugin SDK's
`ProviderEvent` union does not have. Paseo drops plugin events it does not define, and a plugin
connection has no function for stopping background work.

## Decision

The panel stays empty. A client contribution adds a pill in the composer's track row through
`addComposerPill`, and the task list reaches it through a dedicated subscription and a dedicated
stop RPC registered by the plugin server.

## Alternatives considered

- A timeline card through `addTimelineRenderer`: it sits in the conversation flow and has to be
  scrolled to.
- An agent panel through `addAgentPanel`: the whole layout would have to be built.

## Revisit when

The SDK lets a provider report its background work and stop it.
[Discussion #9885](https://github.com/getpaseo/paseo/discussions/9885) asks for exactly that and
had no answer on 2026-12-04. Then move the list to the built-in panel, remove the pill and the
dedicated subscription and RPC, and keep the fix that deduplicates completion cards. This was
verified in the web UI only, not in the Desktop app.
