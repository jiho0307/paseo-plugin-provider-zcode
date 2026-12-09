# 22. List all directories through V3

In force since 2026-12-09. Verified against ZCode Desktop 4.2.0, bundled app-server
0.18.4, and Paseo 0.20.2.

## Context

Paseo asks for sessions without a directory when its import picker shows
**All directories**. ZCode V4 lists stored sessions through `sessions-index/<directory>`
only, one directory per topic. The V3 `session/list` API lists sessions of every
directory when it is given no workspace, newest first, with the same membership
rule as the V4 index. It has no preview of the last reply, and it marks sessions of
SSH and WSL workspaces with `remoteSessionId`.

## Decision

Answer a request with a directory from the V4 sessions index. Answer one without a
directory from V3 `session/list`, limited to 200 sessions as a cold V4 index is,
and leave out sessions of remote workspaces, which run on another machine. Both
lists are filtered, sorted, and truncated the same way.

## Revisit when

V4 gains a cross-directory listing endpoint. Read both views from V4, which also
brings reply previews to the view of all directories.
