# 7. Hide the ZCode Cron tools

In force since 0e661cb (2026-12-04). Verified against ZCode 4.1.2-1 (CLI 0.18.3) and Paseo 0.19.1.

## Context

ZCode's `CronCreate`, `CronUpdate`, `CronDelete`, and `CronList` tools call `automation/*` reverse
RPCs. Only ZCode Desktop handles them, because it owns the schedule store and runs the scheduler.
In a Paseo session the plugin is the host, so the tools fail.

## Decision

The `sendText` command that starts an ordinary turn carries a `toolDisallowlist` with the four
tools. The plugin does not implement `automation/*`. Scheduling in Paseo uses `create_heartbeat`
and `create_schedule` instead.

## Alternatives considered

- A schedule store and scheduler inside the plugin: the plugin SDK has no schedule API, a runtime
  would have to be restarted after idle cleanup, and the schedules would be missing from Paseo's
  schedule list. Runs and permission requests would also be invisible while no agent is
  subscribed; this was inferred from the code, not reproduced.
- Writing the schedule store that ZCode Desktop uses: only Desktop's scheduler runs those
  schedules, and the plugin would have to modify ZCode's data.

## Revisit when

`sendGoalCommand` gains a tool exclusion field. The exception for `/goal` turns in
[ZCode's Cron tools are unavailable](../known-limitations/zcode-cron-tools-unsupported.md) is
reconsidered then.
