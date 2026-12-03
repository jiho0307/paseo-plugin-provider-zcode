# paseo-plugin-provider-zcode

English | [한국어](README.ko.md)

A [Paseo](https://github.com/getpaseo/paseo) plugin that adds ZCode as a native agent provider.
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
