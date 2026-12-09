# 4. Queue drain nudges

In force since 2026-12-04, extended on 2026-12-09. Verified against ZCode Desktop 4.2.0 and
bundled app-server 0.18.4.

## Context

ZCode holds input that arrives during a turn in a queue and drains it when the turn ends. Four
states leave the queue undrained while it still holds input:

- After an interrupt, ZCode reports `completedInterrupted` with the queue stopped
  (`autoDrain: false`, `pauseReason: "stopped"`).
- A turn that ZCode starts for a background result (`origin: "backgroundResult"`) does not go
  through v4 `sendText`, so it skips the hook that evaluates the queue at the end of a turn.
- An interrupt also pauses an active goal, and ZCode drains the queue head only while the goal is
  absent or complete. With the goal paused, `setAutoDrain` is accepted but the head stays queued.
- `/goal clear` goes through V3 `session/goal` ([decision 21](0021-clear-goals-through-v3.md)),
  which skips the V4 hook that evaluates the queue after a state change.

The stalls and recoveries were observed on the installed ZCode; the root causes come from the ZCode
V4 source.

## Decision

The plugin sends `setAutoDrain { autoDrain: true }` once per occurrence of the first two states and
after a `/goal clear` that leaves a queued head. While a paused goal holds the queue head, it sends
`sendQueuedNow { queueItemId }` once for that head, which runs it regardless of the goal. Both
commands carry the `baseRevision` of the last frame applied, because ZCode rejects them as
`proto.invalidPayload` without it. A rejected nudge surfaces as a warning notice.

## Alternatives considered

None. The cause is in ZCode, and the plugin does not modify ZCode.

## Revisit when

ZCode evaluates the queue after a background result turn or a V3 goal change, or drains it while a
goal is paused. Then remove the matching case. Measure it on the installed ZCode.
