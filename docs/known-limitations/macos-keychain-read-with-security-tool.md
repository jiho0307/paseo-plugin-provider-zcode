# On macOS under Paseo Desktop the key is read with the security tool

ZCode Desktop keeps the key of its credentials file in the login keychain. Paseo Desktop is
hardened without the entitlement that lets a process load native modules signed by another team.
The plugin therefore expects that it cannot load the keyring module ZCode ships there, and reads
the key with `/usr/bin/security` instead.

macOS then asks whether the `security` tool may use the keychain item named
"ZCode Credential Encryption". The request waits up to 60 seconds. A request that is declined or
that times out is not repeated while the same agent connection lasts, and the next connection asks
again. Choose **Always Allow** to stop the prompts.

That allowance belongs to the `security` tool and not to Paseo, so it also lets any other process
running as your user read the key by name.

On the macOS runners of GitHub Actions the `security` tool stored a key and the plugin read it,
with no prompt. A prompt, and a session that has no window server in which to show one, have not
been tried on a Mac. Signing in through the OS keyring on Windows has not been tried on a real
machine either. A daemon that `paseo start` runs from a terminal is not a hardened app and is
expected to load the module instead.

Revisit when this has been tried on a Mac, or Paseo Desktop turns library validation off.
