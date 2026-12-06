# 16. Take the key of enc:v2:env values from the managed secret of ZCode

Verified against ZCode Desktop 4.1.2 in an isolated Paseo 0.19.1 daemon with a private secret file.

## Context

ZCode has a second key besides the one of the OS keyring. When the system store is unavailable
on a first sign-in, ZCode Desktop writes a random secret into `credential-secret` next to
`credentials.json` and seals values as `enc:v2:env:` with its SHA-256. A launch may name the
secret instead, with `ZCODE_CREDENTIAL_SECRET` or `ZCODE_CREDENTIAL_SECRET_FILE`. The built-in
CLI hands every seal and open to its host
([Record 13](0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md)), and opens
each new-format value before it migrates a legacy one, so one value the host cannot open fails the
whole read.
ZCode takes one key for a directory, in a fixed order: the secret the launch names, the private
file of a directory tied to no key of the OS keyring, then the key of the keyring. A directory is
tied once it holds an `enc:v2:os:` value or the file `credential-source`, and then never takes the
key of the file. ZCode also refuses some states outright, such as a secret named both ways.

## Decision

- `resolveManagedSecret` names the secret as ZCode does, or the reason ZCode refuses it. A file
  ZCode discovered must be a regular file private to its owner, of 32 to 4096 bytes.
- The store readers and the cipher take one key for a directory, in the order of ZCode, and open
  a value only with the key of the source it names, when the value names its fingerprint. The
  keyring is never asked for `enc:v2:env:` values. A directory tied to the keyring takes its key
  or none at all, and asks for the private file only where it is tied to none.
- A state ZCode refuses gets the same unavailable store, and the log names the reason once.
- The plugin reads the file and never writes it, and creates no key, so a directory without
  one still asks for a sign-in through ZCode Desktop.

## Alternatives considered

- Reading `enc:v2:os:` values only: a store ZCode Desktop sealed for the file lists no account
  model, and each credential lookup inside `app-server` reports an unavailable store.
- Sealing past a state ZCode refuses: the value lands beside values that need the other key.

## Revisit when

- ZCode moves the file or changes the order it takes its keys in.
