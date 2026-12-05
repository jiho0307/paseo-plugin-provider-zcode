# MCP config edits during a session do not apply

Status: reproduced on 2026-12-03 (ZCode CLI 0.18.3).

ZCode watches its MCP config files and normally applies edits to a running
session. When the plugin supplies an explicit `mcpServers` list at creation or
[resume](../decisions/0010-restore-mcp-before-v4-subscription.md), ZCode uses
that list in place of the servers read from the files
(`resolveEffectiveMcpConfiguration` in the ZCode CLI bootstrap package). The
active runtime keeps that list until it is recreated.

Evidence: two sessions were opened at the same time, one without Paseo servers
and one with them, and a server was then added to the user config. The session
without Paseo servers logged `mcp.server.connect.started` for the new server
about five seconds later. The session with Paseo servers never connected it.

Workaround: start a new agent or reopen the saved session in a fresh ZCode
runtime after changing the MCP config. The plugin rebuilds the list when it
creates or resumes the session.

Revisit when ZCode applies MCP config edits to an active session that uses
an explicit `mcpServers` list.
