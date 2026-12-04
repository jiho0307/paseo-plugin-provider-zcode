# 9. Replicate Paseo formatters

In force since f329a38 (2026-12-03), metric formatters since 37e22e2 (2026-12-04). Verified against
@getpaseo/plugin 0.19.0 and Paseo 0.19.0.

## Context

Paseo's built-in providers format text attachments and metric values with functions that live
inside Paseo's server package. `@getpaseo/plugin` does not export them, so a plugin cannot call
them.

## Decision

Two of them are repeated in the plugin with the same rules:

- `renderPromptAttachmentAsText` in `server/prompt-attachments.ts`, for text, review, and forge
  attachments.
- The metric formatters in `server/v4/metrics.ts`, for token counts, cache hit rates, and durations.

## Alternatives considered

- Forking Paseo, or importing its private functions: the project rules forbid modifying or forking
  Paseo and ZCode, and the SDK does not expose the functions.
- Using a different format: the same numbers would read differently from Paseo's built-in
  providers.

## Revisit when

The SDK exports both formatters. Then replace the copies. Until then, the `never` check in
`renderPromptAttachmentAsText` fails the build when the SDK adds an attachment type.
