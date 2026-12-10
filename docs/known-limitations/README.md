# Known limitations

## Installation

- [ZCode updates are managed outside Paseo](zcode-updates-managed-outside-paseo.md)

## Sign-in

- [Account models need a prompt in ZCode Desktop first](account-models-need-a-prompt-in-zcode-desktop.md)

## Sessions

- [Session import across directories is limited](session-import-across-directories-is-limited.md)
- [ZCode may index only 200 stored sessions per directory](session-import-cold-index-limited-to-200-sessions.md)
- [An imported session starts with the settings of the composer](imported-session-takes-the-composer-settings.md)
- [Paseo cannot change ZCode Desktop's archive state](zcode-session-archive-unsupported.md)
- [Session revert is unsupported](session-revert-unsupported.md)
- [Background work status is only partially visible](background-work-status-partially-visible.md)
- [A plugin reload ends running background work and subagents](plugin-reload-ends-running-work.md)
- [A session ZCode failed to release opens again only after a plugin reload](session-zcode-failed-to-release-needs-a-reload.md)
- [ZCode subagent cards have limited details and actions](zcode-subagent-card-limitations.md)

## MCP servers

- [MCP disabled in ZCode also drops Paseo's servers](zcode-mcp-disabled-also-blocks-paseo-servers.md)
- [Workspace MCP servers wait for trust in ZCode](workspace-mcp-servers-need-trust-in-zcode.md)
- [MCP config edits during a session do not apply](mcp-config-edits-ignored-in-running-sessions.md)
- [MCP elicitation prompts have limits](mcp-elicitation-prompts-have-limits.md)

## Prompts and commands

- [Paseo system prompts are not applied](paseo-system-prompts-unsupported.md)
- [Structured output schemas are unsupported](prompt-output-schemas-unsupported.md)
- [`/compact` with instructions requires an idle session](compact-with-instructions-requires-idle.md)
- [`/goal clear` requires an idle session](goal-clear-requires-idle.md)
- [ZCode's Cron tools are unavailable in Paseo sessions](zcode-cron-tools-unsupported.md)
- [ZCode's dynamic workflows are unavailable in Paseo sessions](zcode-dynamic-workflows-unsupported.md)
- [An inline image can stay in ZCode's storage after an interrupted prompt](inline-image-kept-after-interrupted-prompt.md)
- [An image of an imported session does not appear in the timeline](imported-session-images-not-in-timeline.md)

## Interface

- [The cache row needs a model with a known context window](cache-row-needs-a-context-window.md)
- [The plugin list shows a letter in place of the icon](plugin-list-shows-a-letter.md)
- [Mode and thinking names stay in English](mode-and-thinking-names-stay-in-english.md)
