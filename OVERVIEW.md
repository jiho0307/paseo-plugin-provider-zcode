Run ZCode agents in Paseo using your existing ZCode Desktop sign-in. The plugin starts the local ZCode runtime on the Paseo daemon host and streams agent responses and tool activity back to Paseo.

## Setup

Install ZCode Desktop and sign in on the same host that runs the Paseo daemon. Enable plugins for that daemon, then select ZCode as the provider when creating an agent.

The plugin requires Paseo 0.20.0 or later and ZCode CLI 0.18.3 or later bundled with ZCode Desktop. It runs ZCode with the Node that runs the Paseo daemon, so ZCode needs no Node.js of its own, while installing the plugin still needs npm on the daemon host. End-to-end sign-in is verified on Linux (Paseo 0.20.0, ZCode Desktop 4.1.2); macOS and Windows package detection and keyring access are verified in CI. The plugin finds ZCode Desktop in the standard location of each platform, and the README lists those locations and explains how to name another installation.

## Features

- Start or resume ZCode sessions and import saved sessions from the workspace directory where they began.
- Choose a model, thinking level, and permission mode, and use plan mode, image attachments, todos, context compaction, and subagents.
- View and stop background work from the composer, use configured Paseo and ZCode MCP servers, and view Z.ai usage.

## Data access

The plugin runs with the Paseo daemon user's permissions. It reads local ZCode session history for listing and import, reads ZCode configuration for provider and MCP setup, and uses ZCode's stored credentials, the OS keyring, and the private secret file `credential-secret` that ZCode Desktop writes where no keyring is usable to authenticate the local ZCode process and to seal and open that process's credential values, as ZCode Desktop does. The key may also come from the managed secret that `ZCODE_CREDENTIAL_SECRET` or `ZCODE_CREDENTIAL_SECRET_FILE` names. On macOS, when ZCode's keyring binding cannot be loaded, the plugin reads the keychain item with the system `security` tool, which macOS may ask to allow. On Windows it reads the install location of ZCode Desktop from the registry. It reads those credential and configuration files without modifying them, never writes the keyring or that file, and keeps credentials out of the Paseo client.

Prompts and attachments go to the local ZCode process. ZCode can send them and tool results to the selected model provider. Invoked MCP servers receive their tool inputs. For ZCode's official MCP servers targeting a trusted ZCode API origin, the plugin supplies the ZCode account auth headers to the local ZCode process. The plugin makes authenticated requests to Z.ai or BigModel for Coding Plan authentication and to Z.ai for usage reporting.

See the [README](https://github.com/jiho0307/paseo-plugin-provider-zcode#readme) for setup details and known limitations.
