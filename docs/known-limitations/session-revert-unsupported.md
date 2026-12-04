# Session revert is unsupported

Status: verified on 2026-12-04 (ZCode CLI 0.18.3).

Paseo asks a provider to revert an agent to an earlier message, in its files, in
the conversation, or in both. ZCode V4 has no command that restores an earlier
point the way Paseo defines it, so the plugin does not advertise
`session.revert.files`, `session.revert.conversation`, or `session.revert.both`.

What ZCode V4 offers instead, and why each falls short:

- `.files`: `applyFileRewind` restores only the checkpoint of the selected turn.
  Changes made by later turns remain, and when a later turn edited the same file,
  ZCode can reject the whole request as a conflict. Calling it backwards across
  several turns is not an option either: a failure in the middle leaves the already
  restored files behind, and shell changes are excluded from restoration.
- `.conversation`: `editUserQuery` cuts the history at the latest user input and
  reruns the edited input, so the revert is tied to a new model run and to the
  latest input.
- `.both`: `editUserQuery` with `workspaceMode: "rewind"` restores the files of the
  latest turn, cuts the history, and reruns the edited input.

Revisit when ZCode V4 can do any of these:

- `.files`: validate and restore, in one step, the file changes from the selected
  message through the later turns.
- `.conversation`: remove the history from the selected message on and finish
  without a new model run.
- `.both`: revert the conversation and the files of one point together, and keep
  both states when that fails.
