# `/goal clear` is unsupported

ZCode V4 does not expose a command for deleting a session goal. In Paseo,
`/goal clear` returns the error `Clearing goals is not supported by ZCode V4`.

Use `/goal pause` to suspend an active goal while keeping it available for
`/goal resume`. Use `/goal replace <objective>` to set a different objective.
`/goal show` displays the current objective and its status.

Reference: ZCode's V4 command definitions in
`packages/shared/src/zcode-protocol-v4/command.ts`.

Revisit when V4 gains a command for deleting a goal.
