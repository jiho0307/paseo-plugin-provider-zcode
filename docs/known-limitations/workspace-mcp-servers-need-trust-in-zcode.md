# Workspace MCP servers wait for trust in ZCode

Status: reproduced on 2026-12-10 (ZCode Desktop 4.2.0, app-server 0.18.4, Paseo 0.20.3).

An MCP server that a project config declares reaches ZCode with the scope `workspace`. ZCode
connects a workspace server only after its declaration was trusted for that folder. The plugin
names the server in a session notice and asks for that trust in a request of the session
([23. Trust a workspace MCP server from Paseo](../decisions/0023-trust-a-workspace-mcp-server-from-paseo.md)).
Until the request is answered the server and its tools are missing from the session.

What the request does not cover:

- ZCode keeps that trust per folder. Trusting a server for a repository does not cover an agent
  opened in one of its subdirectories, and the request asks only about the folder of its session.
- A turn that runs while its session is trusted finishes without the server. The session is ended
  a few seconds after that work is over, and the next message opens it again with the server
  attached.
- A denied request is asked again the next time the session opens.
- ZCode offers no approval for a server of a file above a nearer project config that has an `mcp`
  section. Its session runtime loads the servers of every project config from the git root down to
  the working directory, but its trust review reads only the nearest file that has one, so it
  refuses that server with `workspace_mcp_declaration_changed` and the plugin cannot name it.
  Declare such a server in the file of the working directory instead.

Workaround for the first: approve the server in ZCode for the folder of the agent, which sends the
same `workspace/mcp/trust` request as the plugin, then reopen the agent in Paseo to resume the
session with the server attached.

Revisit when ZCode connects a newly trusted server to a running session, or trusts a declaration
for a folder together with its subdirectories.
