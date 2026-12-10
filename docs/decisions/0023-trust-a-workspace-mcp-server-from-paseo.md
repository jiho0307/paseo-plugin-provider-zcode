# 23. Trust a workspace MCP server from Paseo

In force since 2026-12-10. Verified against ZCode 4.2.0-1 (CLI 0.18.4) and Paseo 0.20.3.

## Context

ZCode connects a server that a project config declares only after its declaration was trusted for
that folder, and records that trust only through `workspace/mcp/trust`, which compares the digest
of the declaration it reported. A session runtime loads its MCP servers when it starts: a warm
`session/resume` returns the runtime as it is, and `reloadWorkspaceMcpTrust`, which ZCode calls for
a running session after a grant, recomputes which tools it may call and connects nothing.

## Decision

- A session with workspace servers that are not trusted shows one `session.permission` request for
  all of them once it is open. It names the files that declare the servers and shows what ZCode
  would run. The notice of [Record 5](0005-rebuild-the-zcode-mcp-config.md) keeps naming them.
- Trust asks ZCode to trust each declaration with the digest the session read when it opened. A
  server ZCode refuses is reported with the reason of ZCode. Deny changes nothing, and the request
  returns whenever the session opens while a server is untrusted. ZCode stores what it granted;
  the plugin writes no trust record.
- ZCode attaches the servers only to a session started afterwards, so the session is ended with
  `session.closed`, as in [Record 18](0018-end-an-idle-session-for-paseo-to-open-again.md), and
  Paseo opens it again on the next message. `session/lifecycle/stop` releases a stored session and
  asks nothing about its work, so a session with work in it, which every new agent is, is ended
  once that is over and five seconds passed without a frame. One that ZCode has not stored is
  discarded first, so that the handle Paseo holds names nothing when Paseo is told it ended. ZCode
  keeps a session it stored without a user message, such as from `/compact`, and that one is
  stopped as well.

## Alternatives considered

- Restarting the runtime in place with `session/lifecycle/restart` and subscribing again: every
  subscription of the session would have to be rebuilt, for what Paseo already does when it opens
  a session again.
- A slash command: it runs only in an idle session, and Paseo would show nothing of what is about
  to be trusted.
- A client contribution with a button of its own: Paseo draws a permission request with actions.

## Revisit when

ZCode connects a newly trusted server to a running session, or Paseo lets a plugin reopen one.
