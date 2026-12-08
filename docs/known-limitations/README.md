# Known limitations

## Installation

- [ZCode updates are managed outside Paseo](zcode-updates-managed-outside-paseo.md)

## Sign-in

- [On macOS the key is read with the security tool when the binding cannot be loaded](macos-keychain-read-with-security-tool.md)
- [Account models need a prompt in ZCode Desktop first](account-models-need-a-prompt-in-zcode-desktop.md)

## Sessions

- [ZCode session import is scoped to one directory](session-import-limited-to-one-directory.md)
- [ZCode may index only 200 stored sessions per directory](session-import-cold-index-limited-to-200-sessions.md)
- [An imported session starts with the settings of the composer](imported-session-takes-the-composer-settings.md)
- [Paseo cannot change ZCode Desktop's archive state](zcode-session-archive-unsupported.md)
- [Session revert is unsupported](session-revert-unsupported.md)
- [Background work status is only partially visible](background-work-status-partially-visible.md)
- [A plugin reload ends running background work and subagents](plugin-reload-ends-running-work.md)
- [ZCode subagent cards have limited details and actions](zcode-subagent-card-limitations.md)

## MCP servers

- [MCP disabled in ZCode also drops Paseo's servers](zcode-mcp-disabled-also-blocks-paseo-servers.md)
- [MCP config edits during a session do not apply](mcp-config-edits-ignored-in-running-sessions.md)
- [MCP elicitation prompts have limits](mcp-elicitation-prompts-have-limits.md)

## Prompts and commands

- [Paseo system prompts are not applied](paseo-system-prompts-unsupported.md)
- [Structured output schemas are unsupported](prompt-output-schemas-unsupported.md)
- [`/compact` with instructions requires an idle session](compact-with-instructions-requires-idle.md)
- [`/goal clear` is unsupported](goal-clear-unsupported.md)
- [ZCode's Cron tools are unavailable in Paseo sessions](zcode-cron-tools-unsupported.md)
- [An inline image can stay in ZCode's storage after an interrupted prompt](inline-image-kept-after-interrupted-prompt.md)
- [An attached image does not appear in the timeline](attached-image-not-in-timeline.md)

## Interface

- [The plugin list shows a letter in place of the icon](plugin-list-shows-a-letter.md)
- [Mode and thinking names stay in English](mode-and-thinking-names-stay-in-english.md)
