# Session import across directories is limited

ZCode V4 lists sessions by working directory through its sessions index. The
**All directories** view of the import picker has no V4 listing, so the plugin
reads it from ZCode's V3 `session/list` instead. That view lists the 200 most
recently updated sessions of local directories, without the preview of the
last reply that the view of one directory shows. It searches only within those
200 sessions, and it leaves out sessions of SSH and WSL workspaces.

To find an older session, open the import picker from the workspace of its
directory.

[Protocol decision](../decisions/0022-list-all-directories-through-v3.md)

Revisit when V4 gains a cross-directory listing endpoint.
