# 12. Locate the installation once and run ZCode with the Paseo runtime

In force since 2026-12-07. Verified against Paseo 0.19.1 and ZCode Desktop 4.1.2 (all
official packages; sign-in on Linux).

## Context

Paseo reads a provider's `command` once at registration and marks it unavailable without calling it
if `command[0]` is missing, so detection must be synchronous and `command[0]` must always exist.
Paseo strips `ELECTRON_RUN_AS_NODE` from launch envs, and Windows `access(X_OK)` fails for
installed files. ZCode Desktop ships `glm/zcode.cjs`, `config/`, `app.asar`, and
`app.asar.unpacked/` side by side, two directories above the entry.

## Decision

- The first JS entry in the launch command or args names the installation; every other path is
  derived from two levels above it.
- Registration checks fixed platform paths, then the Windows installer registry key, and registers
  `[process.execPath, entry, "app-server", "--stdio"]` once. The registry is read from a Unicode
  file exported by `%SystemRoot%\System32\reg.exe` (named by path so Windows does not resolve it
  from the working directory first).
- An Electron plugin process adds `ELECTRON_RUN_AS_NODE=1` for `app-server`.
- A launch that names neither a JS entry nor `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` fails naming
  that variable. Existence, not `X_OK`, decides whether an entry is present.
- The keyring binding is the plugin's own `@napi-rs/keyring` when it loads, otherwise ZCode's from
  its unpacked directory; Linux reads Secret Service only.

## Alternatives considered

- Paseo PR #8281's `resolveCommand` hook: unmerged, and nothing here waits for it.
- System `node` on `PATH`: the daemon env may lack one, and we must not merge plugin env into it.
- Decoding `reg.exe query` in a guessed code page: corrupts non-ASCII paths when the guess is
  wrong; `reg export` writes UTF-16LE with a BOM in every locale.

## Revisit when

- Paseo lets a plugin resolve its executable asynchronously (so installs work without reload).
- ZCode changes its appId, `nsis.guid`, or directory layout.
