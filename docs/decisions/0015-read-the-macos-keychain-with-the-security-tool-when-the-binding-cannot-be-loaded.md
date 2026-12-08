# 15. Read the macOS keychain with the security tool when the binding cannot be loaded

No longer in force since 2026-12-08. It was in force from 2026-12-07, and verified against ZCode
Desktop 4.1.2 and 4.2.0 and Paseo Desktop 0.20.2 on GitHub Actions macOS runners.

## Context

On macOS, ZCode Desktop keeps the key of `credentials.json` as a generic password in the login
keychain, named by the service `ZCode Credential Encryption` and an account that hashes the path
of that file. Paseo Desktop up to 0.19.x is hardened and notarized without the entitlement that
turns library validation off, and it forks the plugin worker from its own executable. Loading
ZCode's native keyring module fails under that hardened runtime. Before this record that failure
was silent, and with no key the plugin listed no account model and answered every cipher request
with an unavailable store.

Since 0.20.0, the Paseo this plugin requires signs the helper that runs its daemon and its plugin
workers with `disable-library-validation`. The install check reads that signing and loads the
binding in that helper. Its runners have SIP disabled, so they show no refusal. The plugin now
reads the keychain through the binding only: one that cannot be loaded leaves account credentials
skipped, as on every other platform.

## Decision

- On macOS, when the keyring binding could not be loaded, the key was read with
  `/usr/bin/security find-generic-password -s <service> -a <account> -w`.
- The tool could wait for a person to allow the access: it got 60 seconds, and a timeout counted
  as a refusal that the connection did not repeat. A binding that loaded and a keyring that then
  refused were left alone, so one declined prompt was not asked twice.
- Exit status 44 meant that the keychain held no such item. Any other status was a refusal.
- The warning that named the binding also said that the keychain was read with the tool instead.

## Alternatives considered

- The plugin's own `@napi-rs/keyring`: tried first, but a hardened Paseo Desktop refuses it too.
- Leaving the case unsupported: a user would see no account model and no reason for it.
- Keeping the key in a private file, as ZCode's CLI does: this plugin writes no credential.

## Revisit when

- A Paseo Desktop release takes the entitlement off that helper, which the install check fails on.
