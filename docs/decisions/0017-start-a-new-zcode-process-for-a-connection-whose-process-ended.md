# 17. Start a new ZCode process for a connection whose process ended

In force since 2026-12-08. Verified against ZCode 4.1.2-1 (CLI 0.18.3) and Paseo 0.20.0.

## Context

Paseo keeps a provider connection until it reloads the plugin, and the SDK gives a plugin no way
to report that the process behind its connection ended: `ProviderConnection` has `send`,
`onEvent` and `close`, and only `session.closed` and `session.runtime_failed` end a session. One
`app-server` serves a whole connection
([Record 1](0001-one-app-server-process-per-provider-connection.md)), so its end ends every
session. Paseo then reopens a session from its persistence through the same connection, where each
such request reached a closed transport until the plugin was reloaded.

ZCode's own store keeps a session, and `app-server` holds nothing else that Paseo needs, because
the plugin seals and opens every credential
([Record 13](0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md)). A new
process can open what the last one dropped.

## Decision

- A connection whose ZCode process ended starts a new one before it handles the next `session.open`
  or `sessions` request, with the launch and the preparation of the first one. A request that needs
  no process, such as a catalog, is answered without starting one.
- Requests that arrive while a process is starting wait for that one. A start that fails fails the
  requests that waited for it, and the next request starts again.
- What was in flight when the process ended fails with the reason the transport reports. The
  sessions are reported closed with that reason, as before.
- Closing the connection closes a process that started in the meantime.

## Alternatives considered

- Reporting the ended process to Paseo: the SDK has no event for it, and a fork of Paseo is out of
  scope.
- Starting a process as soon as the last one ended: one that nobody uses holds memory until Paseo
  discards the connection, and one that ends at startup would be started in a loop.

## Revisit when

- The SDK lets a plugin report that its connection ended, or Paseo reconnects a provider itself.
