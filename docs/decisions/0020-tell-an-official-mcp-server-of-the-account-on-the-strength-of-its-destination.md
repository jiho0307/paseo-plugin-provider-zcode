# 20. Tell an official MCP server of the account on the strength of its destination

In force since 2026-12-08. Verified against ZCode Desktop 4.1.2 (ZCode CLI 0.18.3) and Paseo
0.20.1.

## Context

The official MCP servers of ZCode, such as `image_search` and `sites`, hold no credential. Before
a request, `app-server` asks its host through `interaction/requestOfficialMcpAuthHeaders` for the
identity of the account. The host of the built-in CLI is ZCode Desktop, which looks at the
destination and at nothing else: any plugin ZCode loaded can ask.

## Decision

- The plugin answers in the place of Desktop, and looks at the destination before it reads the
  account, as Desktop does: the origin of the ZCode API of the launch over HTTPS, or a loopback
  origin that the launch lists in `ZCODE_OFFICIAL_MCP_DEV_TRUSTED_ORIGINS`. Neither may carry a
  user or a password. Anything else is `official_mcp_origin_untrusted`.
- The launch names the ZCode API for the process (`ZCODE_BASE_URL`), as Desktop does, and the
  plugin resolves that origin by the rule the process of ZCode applies.
- The headers are those of Desktop: `Authorization` with the session token of the sign-in and,
  with a Coding Plan, `X-Bigmodel-Authorization` with the login token of the plan.
- Desktop asks the account service of ZCode which plan an account has. The plugin cannot reach it,
  and takes the plan to be the one Coding Plan provider whose family the sign-in is logged into,
  named `PERSONAL`. With none, or with two, it names the session alone.
- A server that a plugin runs over stdio receives the identity in each request and holds it.

## Alternatives considered

- Deciding by the plugin that asks: ZCode decides by destination, and a name in a request proves
  nothing.
- Asking the account service for the plan: a call this plugin makes nowhere else.
- Leaving the request unanswered: `sites` and `image_search` fail in every session of Paseo.

## Revisit when

- An account with a team plan must be named as one, which needs its organization and project.
