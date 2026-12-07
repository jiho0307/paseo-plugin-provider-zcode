# 13. Serve the credential cipher that app-server delegates to its host

In force since 2026-12-07. Verified against ZCode 4.1.2-1 (CLI 0.18.3) and Paseo 0.19.1.

## Context

ZCode gives the OS keyring key to one owner, the Desktop main process, and the built-in CLI
delegates each seal and open to its host through `interaction/requestCredentialCipher`. The
contract fixes the shape, `{ requestId, operation, value }`, and two failures: a failed decrypt
makes ZCode Desktop's OAuth recovery delete the stored login, and an unavailable store does not.
That recovery runs in the Desktop host, which this cipher does not serve. Answered with `-32601`,
every credential lookup inside `app-server` reported an unavailable store, while model calls still
worked because the plugin pushes the account configuration itself.

## Decision

- `createCredentialCipher` serves the request for the credentials file of the launch, with the keys
  of [Record 14](0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md) and
  [Record 16](0016-take-the-key-of-enc-v2-env-values-from-the-managed-secret-of-zcode.md), and never
  creates one, because that writes the OS keyring. A first sign-in stays a job for ZCode Desktop.
- The failures keep ZCode's distinction. A missing key, a value sealed with another key or naming
  another source, and a store ZCode refuses answer `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`. A
  structure outside the format, an `enc:` prefix this cipher does not know, and a value that fails
  with the right key in hand answer `ZCODE_CREDENTIAL_DECRYPT_FAILED`, with the message ZCode also
  recognizes by its prefix. A value of the first format is opened with each key ZCode tries.
- The request is validated against ZCode's contract first, size limits included. One that leaves
  it is answered with `-32602`, which app-server reports as an unavailable store and never as a
  corrupt value. Nothing about a request reaches the log.
- [Record 3](0003-reverse-rpc-and-invalid-lines.md) covers every request that has no responder.

## Alternatives considered

- Leaving the request on `-32601`: a feature that reads a stored value could not work through Paseo.
- One failure for every case, as the `zcode-acp` adapter answers: a value that really is corrupt
  then asks for a store to be unlocked that is not locked.

## Revisit when

- ZCode stops delegating the cipher, or changes the contract, the format, or the failure codes.
- A login is reported missing after a session that ran through Paseo.
