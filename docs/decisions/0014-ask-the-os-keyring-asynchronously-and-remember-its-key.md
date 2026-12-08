# 14. Ask the OS keyring asynchronously and remember its key

In force since 2026-12-07. Verified against ZCode Desktop 4.1.2 (ZCode CLI 0.18.3), Paseo
0.20.1, and Secret Service on Linux.

## Context

ZCode Desktop keeps the key of `credentials.json` in the OS keyring. Reading it may block on a
macOS prompt or fail when the store is locked. The decrypted file is needed for the synchronous
model catalog and for the cipher of
[Record 13](0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md).

## Decision

- `createDefaultCredentialStoreDependencies` owns every key read, asynchronously through an
  `AsyncEntry` binding or, on macOS where the binding cannot be loaded, the `security` tool of
  Record 15.
- The answer is remembered per file: a key until ZCode resets the directory (a new recovery
  generation), or no key until the file or that generation changes. A reload finding no key
  forgets the key, and a generation changing during a read gives every waiter a new read.
- A refused keyring is not asked again on that connection; the next connection asks again.
- `defaultResolveCatalog` never waits on the keyring; it uses the remembered key. Before the first
  connection of a launch, the catalog cache key waits on the load of the key, for 15 seconds from
  when the load began, and that connection takes the load over; a later key names the one on hand.
  Preparation waits on the same load. A late key still supplies the account configuration.
- A value naming another key triggers one reload per file state and recovery generation (ZCode
  Desktop makes a new key on store reset), and reloads of every connection share one read.
  Sealing reloads the same way so values are never sealed with a discarded key.
- An unloadable binding logs a warning so missing account models have a visible reason.
- Keyring answers are written only while the transport is open, so a late one cannot end the plugin.

## Alternatives considered

- Synchronous reads: block the plugin event loop while a prompt stays open.
- A catalog that waits for the keyring: an open prompt would keep Paseo waiting up to 120 seconds.
- Per-connection caching: each connection prompted the keyring again.
- Process-wide refusal caching (as ZCode does): one declined prompt would break all later agents.

## Revisit when

- Paseo stops re-reading a catalog whose cache key changed, or ZCode stops using the OS keyring.
