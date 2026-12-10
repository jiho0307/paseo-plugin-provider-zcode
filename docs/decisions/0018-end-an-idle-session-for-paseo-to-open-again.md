# 18. End an idle session for Paseo to open again

In force since 2026-12-08. Verified against ZCode 4.1.2-1 (CLI 0.18.3) and Paseo 0.20.0.

## Context

ZCode keeps a session and its MCP servers running while anything subscribes to it, and reclaims it
ten minutes after nobody subscribes and nothing runs in it. Paseo closes an idle provider session
after an hour, so an agent that was merely open held its MCP servers for over an hour.

A session that ZCode has stored opens again on demand
([Record 10](0010-restore-mcp-before-v4-subscription.md)). One without input is not stored yet, and
is gone once reclaimed.

## Decision

- A session is ended and unsubscribed, with `session.closed` and no error, once ZCode has stored
  it, has nothing to do (what `session.can_stop_runtime` asks about), and has seen no frame from
  ZCode and no input from Paseo for fifteen minutes. ZCode stores a session as it accepts an input
  of it, also one that shows no user message, such as `/compact`. `/compact <instructions>` goes
  through V3 `session/compact`, which answers before ZCode stores the session, so a new session
  that has received nothing else is not ended here. The `session.can_stop_runtime` request
  that Paseo sends every minute does not count as input, or no idle session would ever be ended.
- On the next message Paseo opens it again from its persistence, as after its ZCode process ended
  ([Record 17](0017-start-a-new-zcode-process-for-a-connection-whose-process-ended.md)).
- No session is ended that Paseo could not open again: one Paseo asked not to persist, or one on
  a connection without `session.persistence`. A subagent ends only with its parent: Paseo restores
  it through the parent alone, and the next frame of the parent would open a second one for it.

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
