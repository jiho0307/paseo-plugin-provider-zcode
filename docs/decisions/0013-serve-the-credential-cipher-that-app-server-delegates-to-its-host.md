# 13. Serve the credential cipher that app-server delegates to its host

Verified against ZCode Desktop 4.1.2 (ZCode CLI 0.18.3) in an isolated Paseo 0.19.1 daemon under the
Desktop runtime.

## Context

`app-server` reads `credentials.json` itself but does not open `enc:v2:os:` values. ZCode gives the
OS keyring key to one owner, the Desktop main process, and the built-in CLI delegates each seal and
open to its host through `interaction/requestCredentialCipher`. The contract fixes the shape,
`{ requestId, operation, value }`, and two failures. A failed decrypt makes ZCode's OAuth recovery
delete the stored login. An unavailable store does not. The request names no directory, and its
payload is not logged (ZCode `packages/shared/src/credential-security/CONTRACT.md` and `bridge.ts`).

Before this record the request was answered with `-32601`, which app-server turns into
`CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`. Model calls still worked, because the plugin pushes the
account configuration itself. One session of ZCode 4.1.2 asked five times to open the same stored
value, and every answer said the store was unavailable.

## Decision

- `interaction/requestCredentialCipher` is served by `createCredentialCipher`, bound to the
  credentials file of the launch. It reads the key from the OS keyring under the account that
  hashes the path of that file.
- The failures keep ZCode's distinction. A missing key, a value sealed with another key, and an
  `enc:v2:env:` value whose managed secret cannot be read answer
  `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`. A structure outside the format, an `enc:` prefix this
  cipher does not know, and a value that fails with the right key in hand answer
  `ZCODE_CREDENTIAL_DECRYPT_FAILED`, with the message ZCode also recognizes by its prefix.
- The cipher never creates a key. A first sign-in stays a job for ZCode Desktop. It asks for the
  keyring key through the dependencies of
  [Record 14](0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md), which remember what
  the OS keyring answered, so a locked store is not asked twice by one connection. An
  `enc:v2:env:` value takes its key from the managed secret of ZCode, which
  [Record 16](0016-take-the-key-of-enc-v2-env-values-from-the-managed-secret-of-zcode.md) covers.
- The request is validated against ZCode's contract before it runs, including the size limits and
  the absence of any other field. A request that leaves the contract is answered with `-32602`,
  which app-server reports as an unavailable store and never as a corrupt value.
- Nothing about a request reaches the log. [Record 3](0003-reverse-rpc-and-invalid-lines.md)
  covers every request that has no responder.

## Alternatives considered

- Leaving the request on `-32601`: every credential lookup inside `app-server` then reported an
  unavailable store, so a feature that reads a stored value could not work through Paseo.
- One failure for every case, as the `zcode-acp` reference adapter answers: safe for the stored
  login, but a value that really is corrupt then asks for a store to be unlocked that is not locked.
- Creating the key when the keyring holds none, as the Desktop main process does on a first sign-in:
  that writes the OS keyring, which this plugin does not do.

## Revisit when

- ZCode stops delegating the cipher to its host, or changes the contract, the format, or the two
  failure codes.
- A login is reported missing after a session that ran through Paseo.
