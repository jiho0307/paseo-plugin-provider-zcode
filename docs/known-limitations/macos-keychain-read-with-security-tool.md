# On macOS under Paseo Desktop the key is read with the security tool

ZCode Desktop keeps the key of its credentials file in the login keychain. Paseo Desktop uses
the hardened runtime without the entitlement that lets a process load native modules signed by
another team. When loading ZCode's native keyring module fails there, the plugin falls back to
`/usr/bin/security`.

macOS then asks whether the `security` tool may use the keychain item named
"ZCode Credential Encryption". The request waits up to 60 seconds. After 15 seconds the plugin
lets the provider connect while the keychain request continues. Allow access and refresh the model
list if account models are missing. A request that is declined or that times out is retried on
a new connection. Choose **Always Allow** to stop the prompts.

That allowance belongs to the `security` tool and not to Paseo, so it also lets any other process
running as your user read the key by name.

A daemon started from a terminal via the npm CLI package is not a hardened app and loads the
native keyring module directly. The CLI installed by Paseo Desktop starts the daemon through its
hardened helper, which uses the `/usr/bin/security` fallback above. Interactive keychain prompts
and headless sessions without a window server have not yet been verified outside CI.

Revisit when Paseo Desktop disables library validation or loads plugins in a process that can
load third-party native modules.
