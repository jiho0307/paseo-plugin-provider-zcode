# 3. Reverse RPC and invalid lines

In force since ac73c7c (2026-12-04). Verified against ZCode CLI 0.18.3.

## Context

ZCode sends requests to its host over the same stdio channel, and it also writes lines that are not
protocol messages. The plugin handles a few of those requests. The others used to wait for ZCode's
own timeout, and a bad line used to close the transport, which ends every session that shares the
process.

## Decision

- A reverse RPC the plugin does not handle is answered at once with `-32601` (method not found)
  under the original request ID.
- `interaction/requestPermission` and `interaction/requestUserInput` are the exception. ZCode
  registers the same interaction in V4 and sends this request beside it, so both are answered only
  through V4 `resolveInteraction`. An error on them cancels the interaction before the V4 answer
  arrives.
- A line that is not JSON or not a protocol message is dropped and the connection stays open, as
  the `zcode-acp` reference adapter does. The plugin log gets a warning for the first three lines
  of each kind and then one per power of ten. A warning never quotes the line, which may hold
  conversation content or a credential.
- A malformed line that still names a pending request, by carrying its `id` with a `result` or an
  `error` and no `method`, fails that request at once with a protocol error.

## Alternatives considered

- Ignoring unsupported requests: ZCode kept the turn running until a 30 second timeout.
- Closing the transport on a bad line: that ends every session that shares the process, while all
  that was lost is the line itself. A later frame exposes the loss, and
  [record 2](0002-resynchronize-on-frame-gaps.md) resynchronizes the conversation.
- Validating the four envelope kinds as one union: the reason then said no more than `Invalid
  input`. The transport now tells the kind from the line's keys and validates against that schema.

## Revisit when

Nothing scheduled.
