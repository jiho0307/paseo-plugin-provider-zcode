# A session ZCode failed to release opens again only after a plugin reload

Status: read in the ZCode 4.2.0 source (app-server 0.18.4) on 2026-12-10, not reproduced.

ZCode releases the runtime of a session when the plugin stops it to attach workspace MCP servers
trusted in it ([Record 23](../decisions/0023-trust-a-workspace-mcp-server-from-paseo.md)), and when
ZCode reclaims a session nobody subscribes to. If a step of that release fails, ZCode marks the
session as needing a new process and refuses every later request to open it. No request clears
that state.

Opening such a session fails with a message that says so. `paseo plugin reload
paseo-plugin-provider-zcode` starts a new ZCode process, which opens the session again with its
conversation. The plugin does not restart ZCode on its own: the process runs every ZCode agent of
the connection, and the reload ends their sessions too
([A plugin reload ends running background work and subagents](plugin-reload-ends-running-work.md)).
Reload while no other ZCode agent is working.

A release that hangs instead of failing makes the open wait on it until it times out after 30
seconds. The same reload clears it.

Revisit when ZCode recovers a session whose release failed without a new process.
