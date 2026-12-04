import { crc32 } from "node:zlib";
import { z } from "zod";

export const v4FrameDeliveryKindSchema = z.enum(["initial", "online", "recovery"]);
export type V4FrameDeliveryKind = z.infer<typeof v4FrameDeliveryKindSchema>;

const v4WireEnvelopeSchema = z.object({
  wireVersion: z.number(),
  kind: z.enum(["complete", "fragment"]),
  deliveryKind: v4FrameDeliveryKindSchema,
  logicalFrameId: z.string().min(1),
  // ZCode numbers logical frames from 1 within one subscription and never reuses a number.
  logicalFrameOrdinal: z.number().int().positive(),
  topic: z.string().min(1),
  subscriptionId: z.string().min(1),
});

const v4CompleteFrameSchema = v4WireEnvelopeSchema.extend({
  kind: z.literal("complete"),
  frame: z.unknown(),
});

const v4FragmentFrameSchema = v4WireEnvelopeSchema.extend({
  kind: z.literal("fragment"),
  fragmentIndex: z.number(),
  fragmentCount: z.number(),
  logicalBytes: z.number(),
  checksum: z.object({ algorithm: z.string(), value: z.string() }),
  dataBase64: z.string(),
});

const frameIdentitySchema = z.object({ topic: z.unknown(), subscriptionId: z.unknown() });

// ZCode's PROTOCOL_V4_LIMITS. Corrupt metadata must not get to allocate without a bound.
const MAX_ASSEMBLY_BYTES = 16 * 1024 * 1024;
const MAX_FRAGMENTS = 1024;

const FRAME_ERROR_MESSAGES = {
  invalidWireFrame: "does not match the V4 wire schema",
  invalidPayload: "does not match the V4 conversation frame schema",
  metadataMismatch: "has inconsistent frame metadata",
  fragmentConflict: "arrived twice with different bytes",
  lengthMismatch: "does not match its declared byte length",
  checksumMismatch: "failed its CRC32 checksum",
  invalidJson: "is not valid JSON",
  superseded: "was replaced before all its fragments arrived",
  seqGap: "does not follow the applied conversation state",
} as const;

export type ZCodeFrameErrorReason = keyof typeof FRAME_ERROR_MESSAGES;

type FrameRef = z.infer<typeof v4WireEnvelopeSchema>;

/**
 * A conversation frame that cannot be applied: its bytes are corrupt, or it does not
 * follow the state applied before it. ZCode never resends a frame, so the subscription
 * has to be resynchronized to get a replacement.
 */
export class ZCodeFrameError extends Error {
  readonly reason: ZCodeFrameErrorReason;
  /** How ZCode delivered the frame that was lost. */
  readonly deliveryKind: V4FrameDeliveryKind | null;
  readonly logicalFrameId: string | null;
  readonly logicalFrameOrdinal: number | null;

  constructor(reason: ZCodeFrameErrorReason, ref: Partial<FrameRef> = {}, detail?: string) {
    const label =
      ref.logicalFrameOrdinal === undefined
        ? ""
        : ` ${ref.logicalFrameId ?? "?"} (ordinal ${ref.logicalFrameOrdinal}, ${ref.deliveryKind ?? "unknown delivery"})`;
    super(
      `ZCode conversation frame${label} ${FRAME_ERROR_MESSAGES[reason]}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "ZCodeFrameError";
    this.reason = reason;
    this.deliveryKind = ref.deliveryKind ?? null;
    this.logicalFrameId = ref.logicalFrameId ?? null;
    this.logicalFrameOrdinal = ref.logicalFrameOrdinal ?? null;
  }
}

export type V4FrameReadResult =
  | {
      status: "frame";
      frame: unknown;
      deliveryKind: V4FrameDeliveryKind;
      logicalFrameId: string;
      logicalFrameOrdinal: number;
    }
  // Nothing to apply: fragments are still missing, or ZCode's rules say to drop the frame.
  | { status: "pending" };

/**
 * Deltas that do not continue the applied state. Applying them would leave holes, so the
 * state stays as it is until a snapshot replaces it.
 */
export class ZCodeFrameGapError extends ZCodeFrameError {
  declare readonly reason: "seqGap";
  readonly fromSeq: number;
  /** Seq the applied state ends at; null before any snapshot was applied. */
  readonly seq: number | null;

  constructor(
    ref: Pick<FrameRef, "deliveryKind" | "logicalFrameId" | "logicalFrameOrdinal">,
    fromSeq: number,
    seq: number | null,
  ) {
    super(
      "seqGap",
      ref,
      seq === null
        ? `its deltas start at seq ${fromSeq} but no snapshot was applied`
        : `its deltas start at seq ${fromSeq} but the applied state ends at seq ${seq}`,
    );
    this.name = "ZCodeFrameGapError";
    this.fromSeq = fromSeq;
    this.seq = seq;
  }
}

export type V4FrameReader = (rawFrame: unknown) => V4FrameReadResult;

interface FragmentAssembly {
  ref: FrameRef;
  fragmentCount: number;
  logicalBytes: number;
  checksum: string;
  fragments: Array<Buffer | undefined>;
  received: number;
  decodedBytes: number;
}

/** The fields a schema check rejected, on one line for logs and notices. */
export function formatFrameIssues(error: z.ZodError): string {
  return JSON.stringify(z.flattenError(error).fieldErrors);
}

function frameLabel(ref: Pick<FrameRef, "logicalFrameId" | "logicalFrameOrdinal">): string {
  return `${ref.logicalFrameId} (ordinal ${ref.logicalFrameOrdinal})`;
}

function carriesIdentity(frame: unknown, ref: Pick<FrameRef, "topic" | "subscriptionId">): boolean {
  const identity = frameIdentitySchema.safeParse(frame);
  return (
    identity.success &&
    identity.data.topic === ref.topic &&
    identity.data.subscriptionId === ref.subscriptionId
  );
}

/**
 * Reads the wire frames of one subscription, assembling fragmented frames and verifying
 * them the way ZCode's own client does. A corrupt frame throws instead of staying pending.
 */
export function createV4FrameReader(): V4FrameReader {
  // ZCode sends the fragments of a frame back to back, so one frame is in flight at a time.
  let assembly: FragmentAssembly | null = null;
  let settled: Pick<FrameRef, "logicalFrameId" | "logicalFrameOrdinal"> | null = null;

  function settle(ref: Pick<FrameRef, "logicalFrameId" | "logicalFrameOrdinal">): void {
    settled = { logicalFrameId: ref.logicalFrameId, logicalFrameOrdinal: ref.logicalFrameOrdinal };
  }

  return (rawFrame) => {
    const envelope = v4WireEnvelopeSchema.safeParse(rawFrame);
    if (!envelope.success) {
      throw new ZCodeFrameError("invalidWireFrame", {}, formatFrameIssues(envelope.error));
    }
    const ref: FrameRef = envelope.data;
    const { logicalFrameId, logicalFrameOrdinal } = ref;

    // Fragments of a frame that was already delivered or rejected arrive too late to matter.
    if (settled && logicalFrameOrdinal <= settled.logicalFrameOrdinal) {
      if (logicalFrameOrdinal === settled.logicalFrameOrdinal) {
        if (logicalFrameId !== settled.logicalFrameId) {
          throw new ZCodeFrameError(
            "metadataMismatch",
            ref,
            `${frameLabel(settled)} already used ordinal ${logicalFrameOrdinal}`,
          );
        }
        return { status: "pending" };
      }
      return { status: "pending" };
    }

    const inFlight = assembly;
    if (inFlight && logicalFrameOrdinal !== inFlight.ref.logicalFrameOrdinal) {
      assembly = null;
      // A recovery frame is ZCode's own replacement for a frame that did not arrive whole.
      if (ref.deliveryKind !== "recovery") {
        // The replacing frame cannot be applied on the state the lost frame left behind.
        settle(ref);
        throw new ZCodeFrameError("superseded", inFlight.ref, `replaced by ${frameLabel(ref)}`);
      }
    } else if (inFlight && logicalFrameId !== inFlight.ref.logicalFrameId) {
      assembly = null;
      settle(inFlight.ref);
      throw new ZCodeFrameError(
        "metadataMismatch",
        ref,
        `${frameLabel(inFlight.ref)} is being assembled`,
      );
    }

    if (ref.kind === "complete") {
      const { frame } = v4CompleteFrameSchema.parse(rawFrame);
      if (!carriesIdentity(frame, ref)) {
        settle(ref);
        throw new ZCodeFrameError(
          "metadataMismatch",
          ref,
          `the payload is not for ${ref.topic} on ${ref.subscriptionId}`,
        );
      }
      settle(ref);
      return {
        status: "frame",
        frame,
        deliveryKind: ref.deliveryKind,
        logicalFrameId,
        logicalFrameOrdinal,
      };
    }

    const fragment = v4FragmentFrameSchema.safeParse(rawFrame);
    if (!fragment.success) {
      settle(ref);
      throw new ZCodeFrameError("metadataMismatch", ref, formatFrameIssues(fragment.error));
    }
    const { fragmentIndex, fragmentCount, logicalBytes, checksum, dataBase64 } = fragment.data;
    if (
      !Number.isInteger(fragmentIndex) ||
      fragmentIndex < 0 ||
      fragmentIndex >= fragmentCount ||
      !Number.isInteger(fragmentCount) ||
      fragmentCount < 1 ||
      fragmentCount > MAX_FRAGMENTS ||
      !Number.isInteger(logicalBytes) ||
      logicalBytes < 1 ||
      logicalBytes > MAX_ASSEMBLY_BYTES ||
      fragmentCount > logicalBytes ||
      checksum.algorithm !== "crc32" ||
      !/^[0-9a-f]{8}$/u.test(checksum.value)
    ) {
      settle(ref);
      throw new ZCodeFrameError("metadataMismatch", ref);
    }

    const bytes = Buffer.from(dataBase64, "base64");
    let current = assembly;
    if (current === null) {
      current = {
        ref,
        fragmentCount,
        logicalBytes,
        checksum: checksum.value,
        fragments: Array.from<Buffer | undefined>({ length: fragmentCount }),
        received: 0,
        decodedBytes: 0,
      };
    } else if (
      current.fragmentCount !== fragmentCount ||
      current.logicalBytes !== logicalBytes ||
      current.checksum !== checksum.value
    ) {
      assembly = null;
      settle(current.ref);
      throw new ZCodeFrameError(
        "metadataMismatch",
        ref,
        `${frameLabel(current.ref)} is being assembled`,
      );
    }
    assembly = current;

    const previous = current.fragments[fragmentIndex];
    if (previous !== undefined) {
      if (previous.equals(bytes)) {
        return { status: "pending" };
      }
      assembly = null;
      settle(ref);
      throw new ZCodeFrameError("fragmentConflict", ref, `fragment ${fragmentIndex}`);
    }
    if (current.decodedBytes + bytes.length > current.logicalBytes) {
      assembly = null;
      settle(ref);
      throw new ZCodeFrameError("lengthMismatch", ref);
    }
    current.fragments[fragmentIndex] = bytes;
    current.received += 1;
    current.decodedBytes += bytes.length;
    if (current.received < current.fragmentCount) {
      return { status: "pending" };
    }

    assembly = null;
    settle(ref);
    if (current.decodedBytes !== current.logicalBytes) {
      throw new ZCodeFrameError("lengthMismatch", ref);
    }
    const logical = Buffer.allocUnsafe(current.decodedBytes);
    let offset = 0;
    for (const piece of current.fragments) {
      if (piece === undefined) {
        throw new ZCodeFrameError("lengthMismatch", ref);
      }
      piece.copy(logical, offset);
      offset += piece.length;
    }
    const actualChecksum = crc32(logical).toString(16).padStart(8, "0");
    if (actualChecksum !== current.checksum) {
      throw new ZCodeFrameError("checksumMismatch", ref);
    }

    let frame: unknown;
    try {
      frame = JSON.parse(logical.toString("utf8"));
    } catch {
      throw new ZCodeFrameError("invalidJson", ref);
    }
    if (!carriesIdentity(frame, ref)) {
      throw new ZCodeFrameError(
        "metadataMismatch",
        ref,
        `the payload is not for ${ref.topic} on ${ref.subscriptionId}`,
      );
    }
    return {
      status: "frame",
      frame,
      deliveryKind: ref.deliveryKind,
      logicalFrameId,
      logicalFrameOrdinal,
    };
  };
}
