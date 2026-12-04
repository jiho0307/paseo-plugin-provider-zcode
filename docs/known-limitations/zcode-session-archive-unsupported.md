# Paseo cannot change ZCode Desktop's archive state

Paseo can archive and restore agents in its own storage. Those actions do not
change whether the corresponding session appears in ZCode Desktop's archive.

ZCode Desktop updates its task index through the desktop host. The CLI's
`SetSessionArchived` tool is available in app-connected runtimes and delegates
the update to the host via the reverse RPC `appControl/setSessionArchived`.

ZCode CLI 0.18.3 has no standalone archive or unarchive command. Its V4
`app-server --stdio` exposes neither a method nor a V4 command for changing
archive state. The plugin therefore does not advertise `session.archive` or
`session.unarchive`.

Revisit when `app-server --stdio` exposes a command or a method for changing the
archive state.
