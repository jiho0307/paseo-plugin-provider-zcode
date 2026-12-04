# MCP elicitation prompts have limits

Status: verified on 2026-12-04 with ZCode CLI 0.18.3. The question card in the Paseo
app was not clicked through; the answer format was checked against the Paseo
source and the `paseo permit` CLI.

ZCode forwards an MCP server's `elicitation/create` request as a waiting
interaction. The plugin turns each requested field into a question and shows them
in a Paseo question card.

## Limits that are not fixed yet

- Optional fields must be answered too before the card can be submitted.
- When an integer or number field gets input that is not a number, ZCode leaves
  that field out of the answer without telling the user.

Both are revisited when an MCP server that runs into them is in use. Reproduce
with that server first, then implement.

## Limits that will not be fixed

- A multi-select answer joins the chosen options and the free text with commas, so
  an option name that contains a comma cannot be told apart. ZCode's answer
  schema is a string, and ZCode's own UI does the same.
- `annotations` (suggested previews, notes) are not passed on, because the Paseo
  question card does not create them.
- There is no time limit on an answer. Paseo has no countdown UI, so ZCode's
  automatic answer would settle an answer without the user knowing. The
  automatic answer stays off.
- The MCP server's message is repeated on every question tab. The card shows one
  question at a time, and repeating it keeps the context with each question.
- An `interrupt` in a Paseo response is ignored and only `decline` is sent.
  Closing the question card does not send `interrupt`.
