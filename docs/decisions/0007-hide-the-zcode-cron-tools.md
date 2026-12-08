# 7. Hide the ZCode Cron tools

In force since 2026-12-04, extended to the whole session on 2026-12-09. Verified against ZCode
4.1.2-1 (CLI 0.18.3) and Paseo 0.20.0.

## Context

ZCode's `CronCreate`, `CronUpdate`, `CronDelete`, and `CronList` tools call `automation/*` reverse
RPCs. Only ZCode Desktop handles them, because it owns the schedule store and runs the scheduler.
In a Paseo session the plugin is the host, so the tools fail.

A tool exclusion on `sendText` alone leaves the tools in the turns ZCode starts by itself, such as
background results and `/goal` turns. Every such turn changes the tool list and invalidates the
prompt cache twice.

## Decision

V3 `session/create` creates every session with a `toolDenylist` of the four tools, and V3
`session/resume` passes it again for every saved session, since ZCode does not store it. V4
`createSession` has no such field, and a later `session/resume` does not change a runtime that
already runs.

`sendText` keeps the same list as `toolDisallowlist`. With it, ZCode 4.1.2 classifies the turn as
restricted from automation changes and waits for MCP servers before the first model request, so
the tool list stays the same from the first request on.

The plugin does not implement `automation/*`. Scheduling in Paseo uses `create_heartbeat` and
`create_schedule` instead.

## Alternatives considered

- A schedule store and scheduler inside the plugin: the plugin SDK has no schedule API, and the
  schedules would be missing from Paseo's schedule list.
- Writing the schedule store that ZCode Desktop uses: only Desktop's scheduler runs those
  schedules, and the plugin would have to modify ZCode's data.

## Revisit when

V4 session creation or activation accepts a tool exclusion, or ZCode offers an explicit MCP startup
policy that makes the turn-level list unnecessary.
