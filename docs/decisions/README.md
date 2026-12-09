# Design decisions

The decisions that hold across many changes to this plugin: what external fact or constraint forced
each one, what was rejected instead, and what would make it worth revisiting. The reason for one
change belongs in its commit message, and the reason for one line belongs in a code comment.

Add a record only when breaking the decision without knowing it would break something, and when it
spans more than one change. Record a workaround together with the condition that removes it. A new
record is an event, not a step: most commits need none.

## Records

- [1. One app-server process per provider connection](0001-one-app-server-process-per-provider-connection.md)
- [2. Resynchronize on frame gaps](0002-resynchronize-on-frame-gaps.md)
- [3. Reverse RPC and invalid lines](0003-reverse-rpc-and-invalid-lines.md)
- [4. Queue drain nudges](0004-queue-drain-nudges.md)
- [5. Rebuild the ZCode MCP config](0005-rebuild-the-zcode-mcp-config.md)
- [6. Select and pin the built-in provider config](0006-select-and-pin-the-builtin-provider-config.md)
- [7. Hide the ZCode Cron tools](0007-hide-the-zcode-cron-tools.md)
- [8. Background work pill](0008-background-work-pill.md)
- [9. Replicate Paseo formatters](0009-replicate-paseo-formatters.md)
- [10. Restore MCP before V4 subscription](0010-restore-mcp-before-v4-subscription.md)
- [11. Forward custom compaction instructions](0011-forward-custom-compaction-instructions.md)
- [12. Locate the installation once and run ZCode with the Paseo runtime](0012-locate-the-installation-once-and-run-zcode-with-the-paseo-runtime.md)
- [13. Serve the credential cipher that app-server delegates to its host](0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md)
- [14. Ask the OS keyring asynchronously and remember its key](0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md)
- [15. Read the macOS keychain with the security tool when the binding cannot be loaded](0015-read-the-macos-keychain-with-the-security-tool-when-the-binding-cannot-be-loaded.md)
- [16. Take the key of enc:v2:env values from the managed secret of ZCode](0016-take-the-key-of-enc-v2-env-values-from-the-managed-secret-of-zcode.md)
- [17. Start a new ZCode process for a connection whose process ended](0017-start-a-new-zcode-process-for-a-connection-whose-process-ended.md)
- [18. End an idle session for Paseo to open again](0018-end-an-idle-session-for-paseo-to-open-again.md)
- [19. Stand in for ZCode Desktop in the token exchange, and create no API key](0019-stand-in-for-zcode-desktop-in-the-token-exchange-and-create-no-api-key.md)
- [20. Tell an official MCP server of the account on the strength of its destination](0020-tell-an-official-mcp-server-of-the-account-on-the-strength-of-its-destination.md)
- [21. Clear goals through V3](0021-clear-goals-through-v3.md)
- [22. List all directories through V3](0022-list-all-directories-through-v3.md)
- [23. Trust a workspace MCP server from Paseo](0023-trust-a-workspace-mcp-server-from-paseo.md)

## Writing a record

- One file per record, named `NNNN-<kebab-case-title>.md`. Numbers are never skipped or reused.
- English only. The first line is `# N. Title`. Refer to a record by its number and title, and
  link to its file path from other documents and code comments.
- Edit a record in place. When a later record replaces it, do not delete it; change its status line
  to `Superseded by [NNNN](...)`, linking the newer record's file. When it stops applying with no
  newer record, change its status line to `No longer in force since <date>.` and say why.
- Keep measurement tables, test counts, and the line numbers of other repositories out. Name the
  versions and the date a record was verified against instead.
- Keep a record within 40 lines.
- Name the date a record took effect, not a commit. Rewriting history or squashing a pull request
  changes every commit hash, and a record cannot name the commit that adds it.

```markdown
# N. Title

In force since <date>. Verified against <versions>.

## Context

<The external fact or constraint that forces the decision.>

## Decision

<What the plugin does.>

## Alternatives considered

- <Alternative>: <why it was rejected.>

## Revisit when

<The condition, or `Nothing scheduled`.>
```
