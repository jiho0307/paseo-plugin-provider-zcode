# 16. Take the key of enc:v2:env values from the managed secret of ZCode

Verified against ZCode Desktop 4.1.2 in an isolated Paseo 0.19.1 daemon with a private secret file.

## Context

ZCode has a second key besides the one of the OS keyring. When the system store is unavailable
on a first sign-in, ZCode Desktop writes a random secret into `credential-secret` next to
`credentials.json` and seals values as `enc:v2:env:` with its SHA-256. A launch may name the
secret instead, with `ZCODE_CREDENTIAL_SECRET` or `ZCODE_CREDENTIAL_SECRET_FILE`, and naming both
names none. The built-in CLI hands every seal and open to its host
([Record 13](0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md)), and opens
each new-format value before it migrates a legacy one, so one value the host cannot open fails the
whole read.
ZCode takes its keys in a fixed order: the secret the launch names, the private file of a
directory tied to no key of the OS keyring, then the key of the keyring. A directory is tied
once it holds an `enc:v2:os:` value or the file `credential-source`. Such a directory never
takes the key of the file: its values need the other key.

## Decision

- `resolveManagedSecret` names the secret as ZCode does. A file ZCode discovered must be a regular
  file private to its owner, of 32 to 4096 bytes, and a file the launch named is taken as it is.
- The store readers and the cipher open `enc:v2:env:` values with the key of that secret, only
  when the value names the fingerprint of that key. The keyring is not asked for them.
- The cipher seals in the order of ZCode. A directory tied to the keyring is sealed with the
  key of the keyring or not at all, even when a file sits next to it.
- The plugin reads the file and never writes it, and creates no key, so a directory without
  one still asks for a sign-in through ZCode Desktop.

## Alternatives considered

- Reading `enc:v2:os:` values only: a store ZCode Desktop sealed for the file lists no account
  model, and each credential lookup inside `app-server` reports an unavailable store.
- Sealing with the file whenever the keyring holds no key: ZCode refuses such a value once
  the keyring answers again, because the directory is tied to the other key.

## Revisit when

- ZCode moves the file or changes the order it takes its keys in.
