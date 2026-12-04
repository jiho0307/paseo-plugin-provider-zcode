# 4. Queue drain nudges

In force since ba55e24 (2026-12-04). Verified against ZCode 4.1.2-1 (CLI 0.18.3).

## Context

ZCode holds input that arrives during a turn in a queue and drains it when the turn ends. Two
states leave the queue undrained while it still holds input:

- After an interrupt, ZCode reports `completedInterrupted` with the queue stopped
  (`autoDrain: false`, `pauseReason: "stopped"`).
- A turn that ZCode starts for a background result (`origin: "backgroundResult"`) does not go
  through v4 `sendText`, so it skips the hook that evaluates the queue at the end of a turn.

The second cause was read from the ZCode V4 reference source. Only the stall and the recovery were
measured on the installed ZCode.

## Decision

The plugin sends `setAutoDrain { autoDrain: true }` once per occurrence of either state. The
command carries the `baseRevision` and `baseLogEpoch` of the last frame applied, because ZCode
rejects it as `proto.invalidPayload` without them.

## Alternatives considered

None. The cause is in ZCode, and the plugin does not modify ZCode.

## Revisit when

ZCode evaluates the queue after a background result turn. Then remove the second case. Measure it
on the installed ZCode.
