# 19. Stand in for ZCode Desktop in the token exchange, and create no API key

In force since 2026-12-03. Verified against ZCode Desktop 4.1.2 (ZCode CLI 0.18.3) and Paseo
0.20.1.

## Context

Before a model call on a Coding Plan account, `app-server` asks its host for the authentication
of the request through `interaction/requestProviderRuntimeHeaders`. The host of the built-in CLI
is ZCode Desktop. It reads the sign-in, finds the key `zcode-api-key` in a project of the account,
and asks ZCode for a token for that key. Where no key is named so, Desktop creates one. With no
host, the CLI asks for the token itself, from another choice of project and in its own version.

## Decision

- The plugin answers the request in the place of Desktop, from the sign-in it reads
  ([Record 14](0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md)), and what it sends
  follows Desktop: the project and the organization are chosen as Desktop chooses them, and the
  version named is that of the Desktop app whose ZCode the connection runs.
- The plugin asks for a token for a key that exists, and creates none. A missing `zcode-api-key`
  fails with `project_token_key_missing`, and the message names the prompt in ZCode Desktop that
  makes Desktop create it. The first key of an account is created by the person, in the app they
  signed in with.

## Alternatives considered

- Creating the key as Desktop does: Paseo would change an account it only reads, in a session
  that was opened to talk to a model.
- Following the CLI: it may name a project of a team, which Desktop leaves out, and the version it
  names is not the one the requests of the connection carry.

## Revisit when

- ZCode Desktop stops creating `zcode-api-key`, so that a prompt there no longer provides one.
- The CLI and Desktop choose the project alike and name one version.
