# 16. Take the key of enc:v2:env values from the managed secret of ZCode

In force since 2026-12-07. Verified against ZCode 4.1.2-1 (CLI 0.18.3) and Paseo 0.19.1.

## Context

ZCode has a second key besides the one of the OS keyring. When the system store is unavailable
on a first sign-in, ZCode Desktop writes a random secret into `credential-secret` next to
`credentials.json` and seals values as `enc:v2:env:` with its SHA-256. A launch may name the
secret instead, with `ZCODE_CREDENTIAL_SECRET` or `ZCODE_CREDENTIAL_SECRET_FILE`.
ZCode takes one key for a directory, in a fixed order: the secret the launch names, the private
file of a directory tied to no key of the OS keyring, then the key of the keyring. A directory is
tied once it holds an `enc:v2:os:` value or the file `credential-source`, and then never takes the
key of the file. ZCode also refuses some states outright, such as a secret named both ways.

## Decision

- `resolveManagedSecret` names the secret as ZCode does, or why ZCode refuses it. A file ZCode
  discovered must be a regular file of 32 to 4096 bytes, private to its owner outside Windows.
- The store readers take one key for a directory, in the order of ZCode, and open
  a value only with the key of the source it names, when the value names its fingerprint. The
  keyring is never asked for `enc:v2:env:` values. A directory tied to the keyring takes its key
  or none at all, and asks for the private file only where it is tied to none.
- A directory in a state ZCode refuses opens no sealed value, as none opens in ZCode there.
- The plugin reads the file and never writes it, and creates no key, so a directory without
  one still asks for a sign-in through ZCode Desktop.

## Alternatives considered

- Reading `enc:v2:os:` values only: a store ZCode Desktop sealed for the file lists no account
  model.

## Revisit when

- ZCode moves the file or changes the order it takes its keys in.
