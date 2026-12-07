# 15. Read the macOS keychain with the security tool when the binding cannot be loaded

In force since 2026-12-07. Verified against ZCode Desktop 4.1.2 on the macOS runners of
GitHub Actions. The load failure was imitated there, and Paseo Desktop has not run on a Mac.

## Context

On macOS, ZCode Desktop keeps the key of `credentials.json` as a generic password in the login
keychain, named by the service `ZCode Credential Encryption` and an account that hashes the path
of that file. Paseo Desktop is hardened and notarized without the entitlement that turns library
validation off, and it forks the plugin worker from its own executable. The plugin therefore
expects the load of that module to fail there. Before this record that failure was silent, and
with no key the plugin listed no account model and answered every cipher request with an
unavailable store.

## Decision

- On macOS, when the keyring binding cannot be loaded, the key is read with
  `/usr/bin/security find-generic-password -s <service> -a <account> -w`.
- The tool may wait for a person to allow the access. It gets 60 seconds, and a timeout counts as
  a refusal, which the connection does not repeat.
- The tool is used only when the binding cannot be loaded. A binding that loads and a keyring that
  then refuses are left alone, so one declined prompt is not asked twice.
- Exit status 44 means that the keychain holds no such item. Any other status is a refusal.
- The warning that names the binding also says that the keychain is read with the tool instead.

## Alternatives considered

- The plugin's own `@napi-rs/keyring`: tried first, but a hardened Paseo Desktop refuses it too.
- Leaving the case unsupported: a user of Paseo Desktop on macOS would see no account model and no
  reason for it.
- Keeping the key in a private file, as ZCode's CLI does where no keyring answers: that writes a
  credential, which this plugin does not do.

## Revisit when

- Paseo Desktop turns library validation off, or loads plugins in a process that may load native
  modules of other teams.
- ZCode changes the service, the account, or where it keeps the key on macOS.
- The plugin has run under Paseo Desktop on a Mac, which settles the load and the prompt.
