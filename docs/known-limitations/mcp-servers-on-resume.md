# Resumed sessions do not get Paseo's MCP servers

Status: reproduced on 2026-12-03 (ZCode CLI 0.18.3).

When Paseo reopens an agent from its persistence, for example after the plugin
or the daemon restarts, the plugin subscribes to the existing ZCode
conversation instead of sending `createSession`. ZCode then cold-resumes the
session through `resumePersistedSession`, which takes no MCP servers, so the
session runs with the MCP config that ZCode loads from its own files.

- The user's and workspace MCP servers, plugin servers, and built-in servers
  are still available.
- Paseo's servers, including the `paseo` server, are missing. The model may
  still try to call them because earlier turns in the transcript used them.

Evidence: for a resumed session the ZCode log
(`~/.zcode/cli/log/zcode-<date>.jsonl`) records
`zcode_protocol.create_record.mcp_config` with `paramMcpServerCount: 0`, and the
`mcp.server.connect.started` events after the resume do not include `paseo`.
The same session's original creation recorded 7 servers, including `paseo`.

Workaround: start a new agent. Fixing this needs ZCode's V4 protocol to accept
MCP servers when it resumes a session.

## How Paseo supplies MCP servers

The plugin passes the MCP servers that Paseo attaches to an agent (such as the
`paseo` server) in the `mcpServers` payload of the V4 `createSession` command.
A non-empty list replaces the MCP config that ZCode would load itself, so the
plugin rebuilds that config with ZCode's rules (workspace configs from the git
root down to the working directory, then the user config, each with its
`.agents/mcp.json` fallback) and sends it along. ZCode adds plugin and built-in
MCP servers on its own. See `server/mcp-servers.ts`.
