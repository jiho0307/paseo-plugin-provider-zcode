# 15. Read the macOS keychain with the security tool when the binding cannot be loaded

In force since 2026-12-07. Verified against ZCode Desktop 4.1.2 and 4.2.0 and Paseo Desktop 0.20.2
on GitHub Actions macOS runners on 2026-12-08. Prompts under Paseo Desktop remain to be verified.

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
binding in that helper. Its runners have SIP disabled, so they show no refusal.

## Decision

- On macOS, when the keyring binding cannot be loaded, the key is read with
  `/usr/bin/security find-generic-password -s <service> -a <account> -w`.
- The tool may wait for a person to allow the access: it gets 60 seconds, and a timeout counts as
  a refusal that the connection does not repeat. A binding that loads and a keyring that then
  refuses are left alone, so one declined prompt is not asked twice.
- Exit status 44 means that the keychain holds no such item. Any other status is a refusal.
- The warning that names the binding also says that the keychain is read with the tool instead.

## Alternatives considered

- The plugin's own `@napi-rs/keyring`: tried first, but a hardened Paseo Desktop refuses it too.
- Leaving the case unsupported: a user would see no account model and no reason for it.
- Keeping the key in a private file, as ZCode's CLI does: this plugin writes no credential.

## Revisit when

- A Paseo Desktop release takes the entitlement off that helper again.
- ZCode changes the service, the account, or where it keeps the key on macOS.
- Interactive prompt behavior under Paseo Desktop on macOS reveals a different constraint.
