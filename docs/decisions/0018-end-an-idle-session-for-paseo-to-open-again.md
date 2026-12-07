# 18. End an idle session for Paseo to open again

In force since 2026-12-08. Verified against ZCode 4.1.2-1 (CLI 0.18.3) and Paseo 0.20.0.

## Context

ZCode keeps a session in memory while anything subscribes to it, and runs the MCP servers of that
session for as long. It reclaims a session only when nobody subscribes to it and nothing runs in
it, ten minutes later. Paseo keeps a provider session until its idle cleanup closes it after an
hour, so an agent that was merely open held the MCP servers of its session for over an hour.

A session that ZCode has stored opens again on demand
([Record 10](0010-restore-mcp-before-v4-subscription.md)). One without input is not stored yet, and
is gone once reclaimed.

## Decision

- Fifteen minutes after a session with a user message and nothing to do, which is what
  `session.can_stop_runtime` asks about, has seen its last frame or input from Paseo, it is ended
  with `session.closed` without an error and its subscription ends. The question Paseo asks every
  minute about stopping counts for none, or no idle session would ever be ended.
- Paseo opens the session again from its persistence on the next message, as after a plugin reload
  ([Record 17](0017-start-a-new-zcode-process-for-a-connection-whose-process-ended.md)).
- No session is ended where Paseo could not open it again: on a connection without
  `session.persistence`, or one Paseo asked not to persist. A subagent session is not ended on its
  own either: Paseo restores it through its parent alone, and the next frame of the parent would
  open a second session for the same subagent. It ends with its parent.

Known cost: the idle cleanup of Paseo does not collect a session that its provider closed, so such
an agent stays listed as idle until it is closed by hand, and the next message replays its history.

## Alternatives considered

- Another time trades memory held against messages that pay for opening the session again.
- Keeping the session and subscribing again before its next input: every input must then wake the
  session, without sending its timeline and subagent tracks a second time.
- Telling Paseo that the session is dormant rather than ended: the SDK has no such event.

## Revisit when

- Paseo collects a session that its provider closed, the SDK lets a plugin report a dormant one, or
  users need an idle time of their own.
