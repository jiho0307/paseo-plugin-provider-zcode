# 12. Locate the installation once and run ZCode with the Paseo runtime

Verified against Paseo 0.19.1 and ZCode Desktop 4.1.2 (the layout of every official package, and
sign-in on Linux).

## Context

Paseo reads a plugin provider's `command` once, when the plugin registers, and marks a provider
unavailable without calling it when `command[0]` is not found. A lookup therefore cannot be
asynchronous, and the first argument must exist whether or not ZCode is installed. Paseo also
strips `ELECTRON_RUN_AS_NODE` from every environment it hands out, and on Windows `access(X_OK)`
fails for installed executables. ZCode Desktop ships one layout everywhere: `glm/zcode.cjs`,
`config/`, `app.asar`, and `app.asar.unpacked/` side by side, two directories above the entry.

## Decision

- The first JavaScript entry among the launch arguments names the installation, and every other
  ZCode path is derived from the directory two levels above it.
- The registration looks for that entry in the fixed locations of the platform, then in the
  Windows registry for a directory chosen in the installer, and registers
  `[process.execPath, entry, "app-server", "--stdio"]`. It never looks again. The registry is read
  from a file that `reg.exe` exports, which is Unicode in every system locale.
- A plugin process that is Electron adds `ELECTRON_RUN_AS_NODE=1` for `app-server`.
- A launch that names no JavaScript entry fails with a message that names
  `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`. Presence, not `X_OK`, decides that an entry exists.
- The OS keyring binding is the one ZCode unpacked for this platform, and Linux reads Secret
  Service only, as Desktop does.

## Alternatives considered

- The `resolveCommand` hook of Paseo PR #8281: unmerged, and nothing here waits for it.
- A system `node` found on `PATH`: the environment of the daemon need not have one, and the
  plugin must not merge its own environment into the launch.
- `reg.exe query` output decoded in a code page: the tool names none for what it writes to a
  pipe, and one that is guessed wrong corrupts a non-ASCII install directory. `reg export` writes
  UTF-16LE with a byte order mark instead.

## Revisit when

- Paseo lets a plugin resolve its executable asynchronously, so ZCode can be installed after the
  plugin registered, without a plugin reload.
- ZCode changes its appId or `nsis.guid`, which renames the registry key, or changes its layout.
