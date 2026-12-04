# `/compact` instructions are ignored

Status: inferred from the ZCode V4 source (`packages/shared/src/zcode-protocol-v4/command.ts`, `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/goal-compact.ts`).

ZCode V4's `compact` command accepts only an optional `modelSelection` payload
and has no `instructions` field (unlike the TUI and legacy `session/compact`).
When `/compact` is invoked in Paseo with trailing arguments, the plugin emits a
warning notice (`zcode-compact-instructions`) and runs `/compact` without the
custom instructions.

Revisit when the V4 `compact` command gains an `instructions` field.
