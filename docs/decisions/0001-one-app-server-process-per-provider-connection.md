# 1. One app-server process per provider connection

In force since e921fb9 (2026-12-03). Verified against @getpaseo/plugin 0.19.0 and Paseo 0.19.1.

## Context

Paseo calls `connect()` once per provider connection and opens any number of sessions on it. ZCode
keeps a session's background work and queued input running after its last subscriber leaves.

## Decision

`connect()` starts one ZCode process, and every session of the connection shares it. A session only
creates or resumes a ZCode conversation and subscribes to its frames. `session.close` unsubscribes
and leaves the process running.

Four consequences are relied upon elsewhere:

- `session.launch_wrap` is not advertised. Paseo applies a wrapper when it starts a process for one
  session, which this shape never does.
- `session.can_stop_runtime` is answered from the V4 session state, so that Paseo's idle cleanup
  does not release a runtime that still has unfinished work.
- A transport-level failure ends every session of the connection at once, so the transport must not
  close for a reason that concerns a single line.
- The channel leaves no error of the process unhandled, whether a command cannot start or a frame
  reaches a child that is already gone. An unhandled one ends the plugin process, and with it every
  session the daemon runs through the plugin. A command that cannot start closes the transport
  with its error, as nothing else would end what waits on that process.

## Alternatives considered

- One process per session: it would satisfy Paseo's wrapper contract, but it is not the structure
  the plugin is built on.

## Revisit when

The plugin moves to one process per session.
