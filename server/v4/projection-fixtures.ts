import type { V4FrameDeliveryKind } from "./frame";

export function completeFrame(
  subscriptionId: string,
  fromSeq: number,
  toSeq: number,
  payload:
    | { kind: "snapshot"; snapshot: Record<string, unknown> }
    | { kind: "deltas"; deltas: Array<Record<string, unknown>> },
  deliveryKind: V4FrameDeliveryKind = fromSeq === 0 ? "initial" : "online",
): unknown {
  return {
    wireVersion: 3,
    kind: "complete",
    deliveryKind,
    logicalFrameId: `frame-${toSeq}`,
    logicalFrameOrdinal: toSeq,
    topic: "conversation/z-sess-1",
    subscriptionId,
    frame: {
      topic: "conversation/z-sess-1",
      subscriptionId,
      fromSeq,
      toSeq,
      sentAt: 1_700_000_000_000,
      payload,
    },
  };
}

export function snapshot(
  seq: number,
  window: Array<Record<string, unknown>>,
  control: Record<string, unknown> = { phase: "completedSuccess" },
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sessionId: "z-sess-1",
    logEpoch: "epoch-1",
    seq,
    revision: seq,
    control,
    rows: { window },
  };
}

// The separators are escapes because the editing tools of this workspace turn the
// characters themselves into ASCII.
export function tokenLine(input: string, output: string): string {
  return `${input} \u2191 \u00B7 ${output} \u2193`;
}
