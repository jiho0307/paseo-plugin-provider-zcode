# 5. Rebuild the ZCode MCP config

In force since 3b7d4dd (2026-12-03). Verified against ZCode CLI 0.18.3.

## Context

ZCode accepts MCP servers only when a session is created. A non-empty `mcpServers` list replaces
the MCP config ZCode would otherwise load itself, so sending only Paseo's servers would remove the
user's and the workspace's servers.

## Decision

`createSession.mcpServers` is sent only when Paseo attaches MCP servers to the session. The plugin
then rebuilds the config ZCode loads on its own, with ZCode's rules, and sends it along:

- Workspace configs from the git root down to the working directory (`zcode.json` and
  `.zcode/config.json` in each directory), then the user config. The working directory's
  `.zcode/config.json` and the user config fall back to their `.agents/mcp.json`.
- A later file wins a name clash. The order is Paseo servers, user, deeper workspace directory,
  shallower workspace directory.
- Entries and files that ZCode would skip are skipped too and reported in a `session.notice`
  warning.

When the user config sets `features.mcp: false`, nothing is sent and the plugin warns. When Paseo
attaches no servers, nothing is sent and ZCode reads its own config.

## Alternatives considered

- Sending only Paseo's servers: the user's and the workspace's servers would disappear.

## Revisit when

`resumePersistedSession` accepts MCP servers. The limit on
[resumed sessions](../known-limitations/paseo-mcp-servers-missing-after-resume.md) ends with it.
