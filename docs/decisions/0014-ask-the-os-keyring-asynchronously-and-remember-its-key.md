# 14. Ask the OS keyring asynchronously and remember its key

Verified against ZCode Desktop 4.1.2 (ZCode CLI 0.18.3) and Paseo 0.19.1 on Linux with Secret Service.

## Context

ZCode Desktop keeps the key of `credentials.json` in the OS keyring. Reading it is neither quick
nor unattended everywhere: macOS may wait for a person to answer a prompt, and a store may be
locked. The decrypted file is needed for the catalog of the models, which Paseo reads
synchronously, and for the cipher of
[Record 13](0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md). Before this
record each reader opened the keyring on the thread of the plugin, once per connection.

## Decision

- `createDefaultCredentialStoreDependencies` owns every read of the key. The read is asynchronous
  and uses the `AsyncEntry` of the keyring binding that ZCode ships.
- The answer is remembered for the rest of the process, per credentials file: a key, or the absence
  of one for as long as the file is unchanged, because ZCode Desktop writes it when an account
  signs in.
- A keyring that refused is not asked again by the connection that asked. The next connection asks.
- `defaultResolveCatalog` never waits on the keyring. It reads the store with the remembered key,
  and preparing a transport loads that key first.
- A value that names another key makes the reader ask once more, once per file state. ZCode
  Desktop makes a new key when it resets a store whose key it could not read.
- A binding that cannot be loaded is named in a warning, so account models do not go missing
  without a reason.

## Alternatives considered

- A synchronous read: it holds the thread of the plugin for as long as a prompt stays open.
- An asynchronous catalog: Paseo asks for it synchronously while a session opens.
- Remembering per connection, as before: each connection asked the keyring again.
- Remembering a refusal for the rest of the process, as ZCode does: one daemon hosts every agent,
  so a prompt declined once would stay declined.

## Revisit when

- Paseo lets a provider answer the catalog asynchronously, or ZCode stops keeping the key in the
  OS keyring.
