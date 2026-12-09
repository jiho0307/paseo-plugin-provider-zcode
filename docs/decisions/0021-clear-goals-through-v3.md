# 21. Clear goals through V3

In force since 2026-12-09. Verified against ZCode Desktop 4.2.0, bundled app-server
0.18.4, and Paseo 0.20.2.

## Context

ZCode V4 has `sendGoalCommand`, `pauseGoal`, and `resumeGoal`, but no command that
deletes a goal. Its own submission parser classifies `/goal clear` as unsupported.
The V3 `session/goal` API accepts `action: "clear"`. Its server-side turn check inspects only
legacy V3 turns (`activeAbortController`), not V4 turns, and it needs the V3 session record that
`session/create` or `session/resume` leaves active. After clearing, ZCode emits `TargetChanged`,
which reaches the V4 subscription as a `goal: null` state patch.

## Decision

Send `/goal clear` to V3 `session/goal` only when the latest V4 state has a goal and no V4 turn or
verification is active, rejecting without calling ZCode otherwise. Fail explicitly when ZCode
answers with anything other than `"Goal cleared."`. The V4 subscription carries the cleared goal,
so the plugin does not change its projection itself. The legacy RPC bypasses V4 revision checks and
queue admission.

## Revisit when

V4 gains a command that deletes a goal. Route `/goal clear` through it with the
other goal commands.
