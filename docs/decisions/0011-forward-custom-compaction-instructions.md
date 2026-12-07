# 11. Forward custom compaction instructions

In force since 2026-12-05. Verified against ZCode Desktop 4.1.2, bundled app-server
0.18.3, and Paseo 0.19.1.

## Context

The V4 `compact` command supports queue admission and model selection. The V3
`session/compact` API accepts summary instructions and can admit requests during
an active V4 turn. V4 `compact` has no instructions field.

V4 `sendText` submits resolved text. The bundled app-server skips slash-command
parsing for this input, so `sendText` with `/compact <instructions>` starts a
regular model turn.

## Decision

Send plain `/compact` through V4. For `/compact <instructions>`, reject the request
while another prompt submission is in flight or the V4 state has yet to advance
past an accepted V4 prompt's admission revision. Then check the latest V4
session state for active or pending work before calling V3 `session/compact`.
The existing V4 subscription carries compaction progress and completion. The
legacy RPC cannot atomically check V4 state.

## Revisit when

V4 `compact` accepts summary instructions. Route both forms through the V4 command
so compaction with instructions can also use V4 queue admission.
