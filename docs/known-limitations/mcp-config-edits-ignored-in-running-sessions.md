# MCP config edits during a session do not apply

Status: reproduced on 2026-12-03 (ZCode CLI 0.18.3).

ZCode watches its MCP config files and normally applies edits to a running
session. When a session was created with an explicit `mcpServers` list, ZCode
uses that list in place of the servers read from the files
(`resolveEffectiveMcpConfiguration` in the ZCode CLI bootstrap package). A
session that got Paseo's MCP servers keeps the server list from its creation,
and edits to the ZCode MCP config apply to new sessions only.

Evidence: two sessions were opened at the same time, one without Paseo servers
and one with them, and a server was then added to the user config. The session
without Paseo servers logged `mcp.server.connect.started` for the new server
about five seconds later. The session with Paseo servers never connected it.

Workaround: start a new agent after changing the ZCode MCP config.

Revisit when ZCode applies MCP config edits to a session that was created with
an explicit `mcpServers` list.
