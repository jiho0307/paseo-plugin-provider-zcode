# 2. Resynchronize on frame gaps

In force since 72bd300 (2026-12-04). Verified against ZCode 4.1.2-1 (CLI 0.18.3).

## Context

ZCode sends a conversation as numbered frames, and a delta holds only what changed since the
previous frame. ZCode never resends a frame, so its own client asks for the conversation again after
a loss. Deltas applied across a gap left holes in the timeline and made Paseo show a reply twice.

## Decision

A frame that is corrupt or does not continue the applied state is not applied.

- Fragment bundles are verified as ZCode's own assembler does: CRC32, declared length, fragment
  metadata, and replacement by a higher `logicalFrameOrdinal`.
- A delta is rejected when its `fromSeq` differs from the applied `seq` or when no snapshot has
  been applied yet.
- On an error the session sends `v4/conversation/resync` with `{ base: null, forceSnapshot: true }`
  on the same subscription, and online deltas wait for the recovery snapshot.
- A replacement snapshot emits only the rows that are new or changed, because Paseo does not merge
  timeline items across turns.
- After three resyncs without a recovery snapshot, the subscription's frames are dropped and a
  `session.notice` error is raised. A prompt sent to that session resynchronizes first and fails as
  not sent when no snapshot arrives within 15 seconds.

## Alternatives considered

- Applying deltas across a gap: Paseo appends text with a different prefix as a new chunk, so the
  reply appeared twice.
- Resubscribing: a new `subscriptionId` would have to pass through the frame buffer that the
  opening phase uses.
- Resync without `forceSnapshot`: ZCode then answers with deltas or a snapshot, and both paths
  would have to be handled.

## Revisit when

A fragment loss that no later frame follows is observed. The plugin has no assembly timeout, unlike
ZCode's client (30 seconds after the first fragment); it relies on replacement by a higher
ordinal and so misses only such a loss. Every loss so far was injected.
