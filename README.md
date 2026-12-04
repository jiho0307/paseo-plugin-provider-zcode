# paseo-plugin-provider-zcode

English | [한국어](README.ko.md)

A [Paseo](https://github.com/getpaseo/paseo) plugin that adds ZCode as an agent provider.
It talks to the ZCode `app-server` directly over stdio using ZCode Protocol V4, and reuses the
credentials of your local ZCode Desktop sign-in.

## Requirements

| Component | Version                                |
| --------- | -------------------------------------- |
| Paseo     | >= 0.19.0                              |
| ZCode CLI | >= 0.18.3 (bundled with ZCode Desktop) |
| Node.js   | >= 22.16.0                             |

ZCode Desktop must be installed and signed in on the same host as the Paseo daemon. By default the
plugin launches `/usr/lib/zcode/glm/zcode.cjs app-server --stdio`.

> [!NOTE]
> This plugin is developed and tested only on Arch Linux with the AUR `zcode-bin` package. The
> default paths above come from that package. Other distributions, macOS, and Windows are untested.

## Install

Install directly from GitHub. Paseo runs `npm ci` on the daemon host to install the runtime dependencies.

```bash
paseo plugin install git:jiho0307/paseo-plugin-provider-zcode
```

For local development, clone the repository and install from the checkout.

```bash
git clone https://github.com/jiho0307/paseo-plugin-provider-zcode.git paseo-plugin-provider-zcode
cd paseo-plugin-provider-zcode
npm install
paseo plugin install "$PWD"
```

Update ZCode using the same method you used to install it. On Arch Linux, update the AUR
`zcode-bin` package.

Plugins run unsandboxed with the daemon user's access. The plugin reads ZCode's local credential
and configuration files read-only to authenticate the `app-server` subprocess; it never writes
them or returns tokens to clients.

## Features

- ZCode sessions as Paseo agents, including resume and import of existing ZCode sessions
- Permission modes, plan mode, and model/thinking selection
- Image attachments, todos, subagents, and context compaction
- Paseo and ZCode MCP servers passed to the session
- Z.ai usage reporting

### Provider capabilities

Paseo provider capabilities (Paseo 0.19.0) and their status in this plugin. ❌ entries note whether
the gap is in this plugin or in ZCode Protocol V4.

`prompt.message` is required to send ordinary messages. The other capabilities are optional
and enable specific features when negotiated with Paseo.

| Capability                    | Requirement | Status | Notes                                                                                                                                                                                                                                            |
| ----------------------------- | ----------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prompt.message`              | Required    | ✅     |                                                                                                                                                                                                                                                  |
| `prompt.command`              | Optional    | ✅     |                                                                                                                                                                                                                                                  |
| `prompt.image`                | Optional    | ✅     | [Image files may remain after an abrupt shutdown](docs/known-limitations/image-files-after-abrupt-shutdown.md)                                                                                                                                   |
| `prompt.output_schema`        | Optional    | ❌     | [ZCode V4 has no output schema field](docs/known-limitations/prompt-output-schemas-unsupported.md)                                                                                                                                               |
| `prompt.steer`                | Optional    | ✅     |                                                                                                                                                                                                                                                  |
| `session.archive`             | Optional    | ❌     | [ZCode archive state cannot be changed through the CLI](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                             |
| `session.can_stop_runtime`    | Optional    | ✅     | Keeps the runtime while ZCode has running background work, queued input, or an active goal. A goal left active after an error holds the runtime until it is paused.                                                                              |
| `session.configure`           | Optional    | ✅     |                                                                                                                                                                                                                                                  |
| `session.launch_wrap`         | Optional    | ❌     | Paseo applies the wrapper when starting a process for an individual session. All sessions on a provider connection share one ZCode app-server process, so a wrapper cannot be applied per session.                                               |
| `session.list`                | Optional    | ✅     | [Import is limited to one directory](docs/known-limitations/session-import-limited-to-one-directory.md), [the cold index includes up to 200 sessions per directory](docs/known-limitations/session-import-cold-index-limited-to-200-sessions.md) |
| `session.metrics`             | Optional    | ✅     | Reports cumulative token usage for the current runtime and adds metrics to successful live turns.                                                                                                                                                |
| `session.persistence`         | Optional    | ✅     | [Paseo MCP servers are missing after resume](docs/known-limitations/paseo-mcp-servers-missing-after-resume.md)                                                                                                                                   |
| `session.revert.both`         | Optional    | ❌     | ZCode couples file restoration and history trimming with rerunning the latest user input.                                                                                                                                                        |
| `session.revert.conversation` | Optional    | ❌     | ZCode only trims history when editing and rerunning the latest user input.                                                                                                                                                                       |
| `session.revert.files`        | Optional    | ❌     | ZCode restores file changes from one turn at a time.                                                                                                                                                                                             |
| `session.subsession`          | Optional    | ✅     |                                                                                                                                                                                                                                                  |
| `session.unarchive`           | Optional    | ❌     | [ZCode archive state cannot be changed through the CLI](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                             |
| `permission`                  | Optional    | ✅     |                                                                                                                                                                                                                                                  |
| `permission.tool_policy`      | Optional    | ✅     |                                                                                                                                                                                                                                                  |
| `request.cancel`              | Optional    | ❌     | Catalog lookup and runtime stop checks run synchronously, so they cannot be canceled while running.                                                                                                                                              |
| `timeline.plugin`             | Optional    | ❌     | Paseo’s built-in tool UI already shows shell commands and output. A PDF creation test produced no ZCode V4 `artifact` rows to render.                                                                                                            |

See [docs/known-limitations](docs/known-limitations) for current limitations.

## Development

```bash
npm run typecheck
npm run lint
npm run format:check
npm run test:unit   # unit tests only
npm test            # also runs E2E tests against a local ZCode install
```

## License

[Apache-2.0](LICENSE)
