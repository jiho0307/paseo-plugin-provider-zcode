# `/compact` with instructions requires an idle session

For `/compact <instructions>`, the plugin rejects the request while another
prompt is being submitted or the V4 session state still needs to catch up.
It also rejects compaction while the latest V4 state shows active or queued
work.

The V3 `session/compact` call accepts instructions, and the V4 subscription
reports progress. The idle check and V3 submission are separate operations.
Work started outside the plugin can still race with the check.

Plain `/compact` uses the V4 command and can queue behind work already in progress.

[Protocol decision](../decisions/0011-forward-custom-compaction-instructions.md)

Revisit when ZCode's V4 `compact` command accepts summary instructions, so that compaction
with instructions can queue behind running work as well.
