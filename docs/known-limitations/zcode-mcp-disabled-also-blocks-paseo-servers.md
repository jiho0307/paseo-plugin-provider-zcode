# MCP disabled in ZCode also drops Paseo's servers

Status: intended behavior.

When the ZCode user config sets `features.mcp: false`, the plugin sends no MCP
servers, Paseo's included, and shows a session notice. Sending a list would
turn MCP on in ZCode against the user's setting.

Revisit when ZCode lets a client turn MCP on for one session while its user config keeps it
off.
