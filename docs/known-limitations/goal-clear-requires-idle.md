# `/goal clear` requires an idle session

ZCode V4 has no command that deletes a session goal. The plugin clears it
through ZCode's V3 `session/goal` instead, which bypasses V4 queue admission
and turn checks. During a turn or verification, the plugin refuses `/goal clear`
with an error.

Use `/goal pause` to stop an active goal during a turn, then `/goal clear`
once the turn ends.

[Protocol decision](../decisions/0021-clear-goals-through-v3.md)

Revisit when V4 gains a command for deleting a goal.
