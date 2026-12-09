# 5. Rebuild the ZCode MCP config

In force since 2026-12-03. Verified against ZCode CLI 0.18.3 and 0.18.4.

## Context

A non-empty `mcpServers` list replaces the MCP config ZCode would otherwise load itself. Sending
only Paseo's servers would remove the user's and the workspace's servers.

## Decision

`session/create`'s `mcpServers` is sent only when Paseo attaches MCP servers to the session (see
[Record 7](0007-hide-the-zcode-cron-tools.md)). The plugin then rebuilds the config ZCode loads on
its own, with ZCode's rules, and sends it along.
[Resuming a session with MCP](0010-restore-mcp-before-v4-subscription.md) uses the same merge.

- Workspace configs from the git root down to the working directory (`zcode.json` and
  `.zcode/config.json` in each directory), then the user config. The working directory's
  `.zcode/config.json` and the user config fall back to their `.agents/mcp.json`.
- A later file wins a name clash. The order is Paseo servers, user, deeper workspace directory,
  shallower workspace directory.
- Entries and files that ZCode would skip are skipped too and reported in a `session.notice`
  warning.
- A workspace server ZCode left out because its declaration is not trusted for the folder is
  reported in the same warning, and the session asks for that trust
  ([Record 23](0023-trust-a-workspace-mcp-server-from-paseo.md)). V3 `mcp/list` in `status` mode
  tells which ones: it reads ZCode's trust records and connects nothing.

When the user config sets `features.mcp: false`, nothing is sent and the plugin warns. When Paseo
attaches no servers, nothing is sent and ZCode reads its own config.

## Alternatives considered

- Sending only Paseo's servers: the user's and the workspace's servers would disappear.
- V4's `workspaceMcpAdmission`: missing for a new session, and it counts servers, not names.
- `mcp/list` in `connect` mode: it reconnects servers on the port of ZCode's settings page.

## Revisit when

ZCode can merge API-supplied MCP servers with its local configuration.
