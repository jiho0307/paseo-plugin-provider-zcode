# 10. Restore MCP before V4 subscription

In force since 2026-12-05. Verified against ZCode Desktop 4.1.2 and its bundled
app-server.

## Context

A cold V4 conversation subscription restores a saved runtime using ZCode's local configuration.
The subscription schema has no MCP field. V4 `createSession` accepts MCP servers but rejects an
existing session ID.

## Decision

When reopening a saved session with Paseo MCP servers, rebuild the combined configuration using
[the same merge as session creation](0005-rebuild-the-zcode-mcp-config.md). Send it to the
ZCode Protocol V3 `session/resume` API with the saved ZCode session ID before subscribing.
Conversation subscriptions and history replay use V4.

If there are no Paseo MCP servers to attach, use the V4 subscription's own restore path.

## Revisit when

V4 can activate a saved session with caller-supplied MCP servers. Remove the `session/resume`
call and pass the merged MCP configuration through the V4 API.
