# 6. Select and pin the built-in provider config

In force since 2026-12-04, selection by installation and keyring key since 2026-12-07. Verified
against ZCode Desktop 4.1.2 (`zcode-bin 4.1.2-1`, CLI 0.18.3).

## Context

ZCode ships a built-in provider config as a file and keeps newer releases of it in Desktop's cache.
The release decides the context limit of each model. ZCode ignores an account overlay whose
`basedOnZCodeBuiltinRevision` differs from the revision it is running, yet
`provider/updateAccountConfig` still reports success, so the turn does not start and the user is
not told. ZCode also creates a lock file next to the config it is given, so Desktop's cache must
not be passed as it is.

## Decision

- An explicit `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` wins. Otherwise, when the entry that the
  launch names belongs to a Desktop installation
  ([12](0012-locate-the-installation-once-and-run-zcode-with-the-paseo-runtime.md)), the cache
  release for the Desktop version of that installation, the platform, and the endpoint is
  selected when it is valid and newer than the bundled file.
- A selected cache release is copied to a temporary path per connection. The `app-server`, the
  account overlay, and the catalog read that copy, which is removed with the connection. The
  catalog thus lists what the process runs, and a newer release shows on the next connection.
- The launch names both the built-in and the personal config path. ZCode uses a given built-in
  path as it is only when both are explicit.
- The catalog cache key is derived from `command`, `args`, the whole `env`, the path and revision
  of the release, and the keyring key. The release is the one an open connection of the launch
  runs, which answers the catalog, and the selected one otherwise; a catalog of the old release
  filed under the key of the new one would outlive the connection. `catalogRefresh` is left undeclared, the default `background`.

## Alternatives considered

- Pinning the bundled file: its limits lag behind Desktop when the cache holds a newer release.
- Passing the cache path itself: ZCode would lock and watch a file that belongs to Desktop.
- `catalogRefresh: "on_demand"`: the catalog varies with the Coding Plan tier and with personal
  API keys, so a change of account would go unnoticed until a manual refresh.

## Revisit when

Nothing scheduled. On every ZCode upgrade, check the premise again: ZCode scopes compatible cache
releases by platform, app version, and endpoint.
