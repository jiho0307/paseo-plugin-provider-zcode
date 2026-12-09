<h1 align="center">ZCode Provider Plugin for Paseo</h1>

<p align="center">
  <a href="https://github.com/jiho0307/paseo-plugin-provider-zcode/actions/workflows/ci.yml"><img src="https://github.com/jiho0307/paseo-plugin-provider-zcode/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="https://github.com/jiho0307/paseo-plugin-provider-zcode/releases/latest"><img src="https://img.shields.io/github/v/release/jiho0307/paseo-plugin-provider-zcode" alt="Latest GitHub release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="Apache-2.0 license"></a>
</p>

<p align="center">
  An unofficial <a href="https://github.com/getpaseo/paseo">Paseo</a> plugin for running ZCode agents with your ZCode Desktop sign-in.
</p>

<p align="center">English · <a href="README.ko.md">한국어</a></p>

<p align="center">
  <a href="#quick-start">Install</a> · <a href="#features">Features</a> · <a href="docs/known-limitations/README.md">Known limitations</a>
</p>

## Quick start

The plugin uses the ZCode Desktop runtime and sign-in on the host that runs the Paseo daemon.

1. Install ZCode Desktop and sign in on the host that runs the Paseo daemon.
2. Turn on **Settings → Plugins → Enable plugins** for that daemon, then install the plugin.

   ```bash
   paseo plugin install git:jiho0307/paseo-plugin-provider-zcode
   ```

3. Create an agent in Paseo and choose **ZCode** as the provider.

| Component                              | Minimum version |
| -------------------------------------- | --------------- |
| Paseo                                  | 0.20.0          |
| ZCode CLI (bundled with ZCode Desktop) | 0.18.4          |

> [!NOTE]
> End-to-end sign-in and model sessions are verified on Linux (Paseo 0.20.2, ZCode Desktop 4.2.0 / CLI 0.18.4). Official package detection and keyring access on macOS and Windows are verified in [CI](https://github.com/jiho0307/paseo-plugin-provider-zcode/actions/workflows/install-check.yml); please open an issue if you hit platform-specific problems.

The plugin runs ZCode with the Node that runs the Paseo daemon, so ZCode needs no Node.js of its own. Installing the plugin still needs npm on the daemon host, as [Development](#development) describes.

If ZCode is missing from the provider list, run `paseo plugin ls` to check that the plugin is
running on the target daemon. Also check that you are signed in to ZCode Desktop on that host.

If you are signed in but no account model is listed, the plugin could not read the key that ZCode
Desktop sealed the sign-in with. That key sits in the OS keyring, or in the private file
`credential-secret` next to `credentials.json` when ZCode Desktop found no usable keyring at the
first sign-in. `paseo plugin logs paseo-plugin-provider-zcode` names a keyring binding that could
not be loaded, a keyring that could not be read, and a secret file or a launch that ZCode refuses.

If a turn ends with `No zcode-api-key found`, no prompt was sent in ZCode Desktop since the
sign-in. ZCode Desktop creates that key when it first asks ZCode for a token, which its first
prompt makes it do; the plugin asks for a token for that key and creates none. Send a prompt in
ZCode Desktop, then retry the turn; see the
[known limitation](docs/known-limitations/account-models-need-a-prompt-in-zcode-desktop.md).

### Where the plugin looks for ZCode

ZCode Desktop is found without configuration when it is installed in a standard location.

| Platform | Locations, in order                                                                                                                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | `/Applications/ZCode.app`, `~/Applications/ZCode.app`                                                                                                                                                       |
| Windows  | `%LOCALAPPDATA%\Programs\ZCode`, `%ProgramFiles%\ZCode`, then the install directory that the installer wrote to the registry                                                                                |
| Linux    | `/opt/ZCode` (official .deb, .rpm, and pacman packages), `/usr/share/zcode`, `/usr/lib/zcode` (AUR `zcode-bin`), then `~/.zcode/runtime/current` (built from source or installed with ZCode's `install.sh`) |

The search happens once, when the plugin loads. After installing ZCode, run
`paseo plugin reload paseo-plugin-provider-zcode`. A connection that is open keeps the release of
ZCode it started with, so run the same command after an update of ZCode. A reload of the plugin
ends the ZCode process of every agent that runs through it, with the background work and
subagents those agents are running, so wait for those to finish first. See the
[known limitation](docs/known-limitations/plugin-reload-ends-running-work.md).

### Another installation

For anything outside those locations, such as an AppImage, the standalone CLI, or ZCode Preview,
replace the command in `~/.paseo/config.json`. The setting replaces the whole command, so write
every argument.

```json
{
  "agents": {
    "providers": {
      "zcode": {
        "command": ["node", "/path/to/ZCode/resources/glm/zcode.cjs", "app-server", "--stdio"]
      }
    }
  }
}
```

The plugin takes the first JavaScript file that `command` names as the entry of ZCode, and reads the bundled provider configuration, the Desktop version, and the keyring binding from the directory that holds the `glm` folder of that entry. Point the command at the `zcode.cjs` of a ZCode Desktop installation. A command that names no JavaScript file needs `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` in `env`.

With the CLI, `paseo daemon config set` reads a value as JSON first. It cannot address one
provider, because each name under `agents.providers` is a dynamic key, so pass the object that
holds it. That command replaces the object as a whole: read it first with
`paseo daemon config get agents.providers` and keep the entries of your other providers.

```bash
paseo daemon config set agents.providers '{"zcode":{"command":["node","/path/to/zcode.cjs","app-server","--stdio"]}}'
```

### Environment variables

`agents.providers.zcode.env` is passed to the ZCode process, apart from the two variables that name the managed secret. Use it to keep tests or a second account apart from your own ZCode data.

```json
{
  "agents": {
    "providers": {
      "zcode": {
        "env": { "ZCODE_DATA_BASE_DIR": "/path/to/isolated/data" }
      }
    }
  }
}
```

| Variable                              | Effect                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZCODE_DATA_BASE_DIR`                 | The directory that holds `.zcode`, instead of the home directory. As in ZCode, the user MCP config stays in `~/.zcode/cli/config.json`.                                                                       |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`  | The built-in provider configuration, instead of the `config/provider/zcode-builtin.json` that the ZCode installation ships.                                                                                   |
| `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | The personal provider configuration, instead of `.zcode/v2/provider_config.json`.                                                                                                                             |
| `ZCODE_APP_VERSION`                   | The version that labels model requests, instead of the version of the ZCode Desktop installation.                                                                                                             |
| `ZCODE_CREDENTIAL_SECRET`             | The managed secret of ZCode, which seals `enc:v2:env:` entries. `enc:v1:` entries are opened with it, and then with the secret derived from the platform, the home directory, and the user.                   |
| `ZCODE_CREDENTIAL_SECRET_FILE`        | A file that holds the managed secret, instead of `credential-secret` next to the credentials file. ZCode refuses the store when both variables are set, or when the file holds no secret of 32 to 4096 bytes. |

> [!NOTE]
> The plugin keeps `ZCODE_CREDENTIAL_SECRET` and `ZCODE_CREDENTIAL_SECRET_FILE` to itself. ZCode passes the environment of its process on to the MCP servers it starts and to the shells its tools run in, so the plugin starts ZCode without the two of them. It seals and opens every credential on behalf of ZCode, which needs no secret of its own.

### Update and view logs

Use the first command to update the plugin and the second to view its logs on the daemon.

```bash
paseo plugin update paseo-plugin-provider-zcode
paseo plugin logs paseo-plugin-provider-zcode
```

<p align="center">
  <img src="assets/screenshot.png" width="700" alt="ZCode model selection, context window, and usage in Paseo">
</p>

## Features

- Start or resume ZCode sessions in Paseo and [import saved sessions](docs/known-limitations/session-import-across-directories-is-limited.md).
- Choose a model, thinking level, permission mode, and plan mode.
- Attach images and use todos, subagents, and context compaction. [Use `/compact <instructions>` when the session is idle](docs/known-limitations/compact-with-instructions-requires-idle.md). An attached image reaches the model and [does not appear in the timeline of an imported session](docs/known-limitations/imported-session-images-not-in-timeline.md).
- [View and stop background work](docs/decisions/0008-background-work-pill.md) from the composer.
- Use Paseo and ZCode MCP servers in new and resumed sessions. [How MCP is restored before V4 subscription](docs/decisions/0010-restore-mcp-before-v4-subscription.md). [Trust a server that a project config declares from the session](docs/decisions/0023-trust-a-workspace-mcp-server-from-paseo.md). [What still waits for an approval in ZCode](docs/known-limitations/workspace-mcp-servers-need-trust-in-zcode.md).
- Use a Z.ai or BigModel Coding Plan sign-in made in ZCode Desktop.
- View Z.ai usage in Paseo.

### Import an existing ZCode session

Open **Import session** from the Paseo workspace for the directory where the session started.
The **All directories** view lists only the 200 most recently updated sessions, without reply
previews. [Session import scope](docs/known-limitations/session-import-across-directories-is-limited.md)

The session starts with the model, thinking level and mode that the composer shows, not with the
ones it was used with in ZCode. Choose them before the first message to continue as before.
[Imported session settings](docs/known-limitations/imported-session-takes-the-composer-settings.md)

See the [known limitations](docs/known-limitations/README.md) for details.

<details>
<summary>Provider capabilities</summary>

Paseo provider capabilities (Paseo 0.20.0) and their status in this plugin. ❌ entries note whether
the gap is in this plugin or in ZCode Protocol V4.

`prompt.message` is required to send ordinary messages. The other capabilities are optional
and enable specific features when negotiated with Paseo.

| Capability                    | Requirement | Status | Notes                                                                                                                                                                                                                                                                 |
| ----------------------------- | ----------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt.message`              | Required    | ✅     |                                                                                                                                                                                                                                                                       |
| `prompt.command`              | Optional    | ✅     |                                                                                                                                                                                                                                                                       |
| `prompt.image`                | Optional    | ✅     | Uploads inline images through ZCode V4, up to 20 MiB per image.                                                                                                                                                                                                       |
| `prompt.output_schema`        | Optional    | ❌     | [ZCode V4 has no output schema field](docs/known-limitations/prompt-output-schemas-unsupported.md)                                                                                                                                                                    |
| `prompt.steer`                | Optional    | ✅     | ZCode queues messages with image or file attachments for a separate turn.                                                                                                                                                                                             |
| `session.archive`             | Optional    | ❌     | [ZCode archive state cannot be changed through the CLI](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                                                  |
| `session.can_stop_runtime`    | Optional    | ✅     | Keeps the runtime while ZCode has running background work, queued input, or an active goal. A goal left active after an error holds the runtime until it is paused.                                                                                                   |
| `session.configure`           | Optional    | ✅     |                                                                                                                                                                                                                                                                       |
| `session.launch_wrap`         | Optional    | ❌     | Paseo applies the wrapper when starting a process for an individual session. All sessions on a provider connection share one ZCode app-server process, so a wrapper cannot be applied per session. Not revisited unless the plugin moves to one process per session.  |
| `session.list`                | Optional    | ✅     | [All directories lists up to 200 sessions](docs/known-limitations/session-import-across-directories-is-limited.md), [the cold index includes up to 200 sessions per directory](docs/known-limitations/session-import-cold-index-limited-to-200-sessions.md)           |
| `session.metrics`             | Optional    | ✅     | Reports cumulative token usage for the current runtime and the cache hit of the last model reply, and adds metrics to successful live turns.                                                                                                                          |
| `session.persistence`         | Optional    | ✅     | [MCP restoration on resume](docs/decisions/0010-restore-mcp-before-v4-subscription.md).                                                                                                                                                                               |
| `session.revert.both`         | Optional    | ❌     | [ZCode couples file restoration and history trimming with rerunning the latest user input](docs/known-limitations/session-revert-unsupported.md)                                                                                                                      |
| `session.revert.conversation` | Optional    | ❌     | [ZCode only trims history when editing and rerunning the latest user input](docs/known-limitations/session-revert-unsupported.md)                                                                                                                                     |
| `session.revert.files`        | Optional    | ❌     | [ZCode restores file changes from one turn at a time](docs/known-limitations/session-revert-unsupported.md)                                                                                                                                                           |
| `session.subsession`          | Optional    | ✅     |                                                                                                                                                                                                                                                                       |
| `session.unarchive`           | Optional    | ❌     | [ZCode archive state cannot be changed through the CLI](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                                                  |
| `permission`                  | Optional    | ✅     |                                                                                                                                                                                                                                                                       |
| `permission.tool_policy`      | Optional    | ✅     |                                                                                                                                                                                                                                                                       |
| `request.cancel`              | Optional    | ❌     | Catalog lookup and runtime stop checks run synchronously, so they cannot be canceled while running. Revisited when both become cancellable tasks.                                                                                                                     |
| `timeline.plugin`             | Optional    | ❌     | The only custom timeline item, the discarded queued input notice, is added through the Paseo agent timeline, since Paseo drops provider items sent before it subscribes to a resumed session. Revisited when Paseo subscribes before the session reports it is ready. |

ZCode tool calls appear in the Paseo timeline as follows.

| ZCode tool                                                            | Paseo display                   |
| --------------------------------------------------------------------- | ------------------------------- |
| `Bash`, `Shell`                                                       | Shell card                      |
| `Read`                                                                | File read card                  |
| `Edit`                                                                | Edit card                       |
| `Write`                                                               | File write card                 |
| `Grep`, `Glob`, `WebSearch`                                           | Search card                     |
| `WebFetch`, `webReader`                                               | Fetch card                      |
| `Agent`, `Task`                                                       | Subagent card                   |
| `ExitPlanMode`                                                        | Plan approval card              |
| `Skill`, `AskUserQuestion`, `TaskOutput`, `TaskStop`, `analyze_image` | Text card with a label and body |
| `TodoWrite`                                                           | Todo list item                  |
| MCP tools                                                             | Input JSON and the result       |
| Other tools                                                           | Input and output JSON           |

</details>

## Development

The plugin launches the `zcode.cjs` of the installed ZCode Desktop as `app-server --stdio` with the
runtime of the daemon process and communicates over stdio, primarily using ZCode Protocol V4. It
uses V3 `session/create` and `session/resume` to
[hide the ZCode Cron tools](docs/decisions/0007-hide-the-zcode-cron-tools.md) for the whole session
and to [restore MCP servers before subscribing](docs/decisions/0010-restore-mcp-before-v4-subscription.md),
V3 `session/compact` to [pass custom compaction instructions](docs/decisions/0011-forward-custom-compaction-instructions.md),
V3 `session/goal` to [clear goals](docs/decisions/0021-clear-goals-through-v3.md), and V3
`session/list` to [list the sessions of all directories](docs/decisions/0022-list-all-directories-through-v3.md).
On installation, Paseo runs `npm ci` on the daemon host to install runtime dependencies.

The plugin runs unsandboxed with the daemon user's permissions. It uses read-only access to
local ZCode credentials and settings to authenticate the `app-server` subprocess, and it
[seals and opens](docs/decisions/0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md)
that subprocess's credential values with the key ZCode Desktop would use, which is the key of the
OS keyring or the secret of the private file `credential-secret`
([Record 16](docs/decisions/0016-take-the-key-of-enc-v2-env-values-from-the-managed-secret-of-zcode.md)).
A store that ZCode refuses is refused as well, and the plugin log names the reason. It writes
neither the keyring, nor that file, nor the credential files. Tokens stay on the daemon host.
The OS keyring is asked asynchronously, and what it answered is remembered for the process
([Record 14](docs/decisions/0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md)).

Clone and install the plugin from the local checkout.

```bash
git clone https://github.com/jiho0307/paseo-plugin-provider-zcode.git paseo-plugin-provider-zcode
cd paseo-plugin-provider-zcode
npm install
paseo plugin install "$PWD"
```

```bash
npm run typecheck
npm run lint
npm run format:check
npm run test:unit   # unit tests only
npm test            # also runs E2E tests against a local ZCode install
```

See the [design decisions](docs/decisions/README.md) for V4 communication, MCP configuration
merging, and how the plugin displays background work.

## License

[Apache-2.0](LICENSE)
