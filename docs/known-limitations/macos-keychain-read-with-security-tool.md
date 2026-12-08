# On macOS the key is read with the security tool when the binding cannot be loaded

ZCode Desktop keeps the key of its credentials file in the login keychain, and the plugin reads
it through the native keyring binding that ZCode Desktop ships. Paseo Desktop 0.20.0 and later
sign the helper that runs its daemon and the plugin workers to let it load that binding, which
the install check reads off the shipped app. Whether macOS then asks to let Paseo use the keychain
item of ZCode Desktop has not been verified yet.

When the binding cannot be loaded, which `paseo plugin logs paseo-plugin-provider-zcode` names,
the plugin falls back to `/usr/bin/security`. macOS then asks whether the `security` tool may use
the keychain item named "ZCode Credential Encryption". The request waits up to 60 seconds. After
15 seconds the plugin lets the provider connect while the keychain request continues. Allow access
and refresh the model list if account models are missing. A request that is declined or that times
out is retried on a new connection. Choose **Always Allow** to stop the prompts.

That allowance belongs to the `security` tool and not to Paseo, so it also lets any other process
running as your user read the key by name.

A daemon started from a terminal via the npm CLI package is not a hardened app and loads the
native keyring binding directly.

Revisit when no run reports a binding that cannot be loaded under the Paseo this plugin requires.
