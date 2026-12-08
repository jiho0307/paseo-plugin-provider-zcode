# 10. Restore MCP before V4 subscription

In force since 2026-12-05, applied to every saved session on 2026-12-09. Verified against ZCode
Desktop 4.1.2 and its bundled app-server.

## Context

A cold V4 conversation subscription restores a saved runtime using ZCode's local configuration.
The subscription schema has no MCP or tool exclusion field, and ZCode stores neither with the
session. V4 `createSession` accepts MCP servers but rejects an existing session ID.

## Decision

Before subscribing to a saved session, call the ZCode Protocol V3 `session/resume` API with the
saved ZCode session ID and the
[tool exclusion of the session](0007-hide-the-zcode-cron-tools.md). When there are Paseo MCP
servers, also send the combined configuration rebuilt with
[the same merge as session creation](0005-rebuild-the-zcode-mcp-config.md). Conversation
subscriptions and history replay use V4.

## Revisit when

V4 can activate a saved session with caller-supplied MCP servers and tool exclusions. Remove the
`session/resume` call and pass both through the V4 API.
