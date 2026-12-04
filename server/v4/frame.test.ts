import { describe, expect, it } from "vitest";
import { createV4FrameReader, ZCodeFrameError, type V4FrameReadResult } from "./frame";

interface WireRef {
  deliveryKind: "initial" | "online" | "recovery";
  logicalFrameId: string;
  logicalFrameOrdinal: number;
  topic: string;
  subscriptionId: string;
}

const ref: WireRef = {
  deliveryKind: "online",
  logicalFrameId: "frame-7",
  logicalFrameOrdinal: 7,
  topic: "conversation/z-sess-1",
  subscriptionId: "sub-1",
};

const logicalFrame = {
  topic: "conversation/z-sess-1",
  subscriptionId: "sub-1",
  fromSeq: 6,
  toSeq: 7,
  sentAt: 1_700_000_000_000,
  payload: { kind: "deltas", deltas: [{ op: "row.delta", rowId: 3, path: "text", append: "a" }] },
};
const logicalBytes = Buffer.from(JSON.stringify(logicalFrame), "utf8");

const frameResult = (
  deliveryKind: WireRef["deliveryKind"],
  identity: Pick<WireRef, "logicalFrameId" | "logicalFrameOrdinal"> = ref,
): V4FrameReadResult => ({
  status: "frame",
  frame: logicalFrame,
  deliveryKind,
  logicalFrameId: identity.logicalFrameId,
  logicalFrameOrdinal: identity.logicalFrameOrdinal,
});

// ZCode's crc32WireBytes (packages/shared/src/zcode-protocol-v4/wire-binary.ts), so that
// fixtures carry the checksum its encoder sends.
function crc32WireBytes(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

function complete(overrides: Partial<WireRef> = {}, frame: unknown = logicalFrame): unknown {
  return { wireVersion: 3, kind: "complete", ...ref, ...overrides, frame };
}

function fragmentWire(overrides: Record<string, unknown>): unknown {
  return { wireVersion: 3, kind: "fragment", ...ref, ...overrides };
}

function completeWire(overrides: Record<string, unknown>): unknown {
  return { wireVersion: 3, kind: "complete", ...ref, ...overrides, frame: logicalFrame };
}

interface FragmentOptions {
  /** Bytes the fragments carry; defaults to the logical frame. */
  bytes?: Buffer;
  count?: number;
  /** Byte length the fragments declare; defaults to the length of `bytes`. */
  declaredBytes?: number;
  /** Bytes the checksum was computed over; defaults to `bytes`. */
  checksummed?: Buffer;
}

function fragments(
  overrides: Partial<WireRef> = {},
  options: FragmentOptions = {},
): Array<Record<string, unknown>> {
  const bytes = options.bytes ?? logicalBytes;
  const count = options.count ?? 3;
  const size = Math.ceil(bytes.length / count);
  return Array.from({ length: count }, (_, index) => ({
    wireVersion: 3,
    kind: "fragment",
    ...ref,
    ...overrides,
    fragmentIndex: index,
    fragmentCount: count,
    logicalBytes: options.declaredBytes ?? bytes.length,
    checksum: { algorithm: "crc32", value: crc32WireBytes(options.checksummed ?? bytes) },
    dataBase64: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
  }));
}

function readError(
  read: (rawFrame: unknown) => V4FrameReadResult,
  rawFrame: unknown,
): ZCodeFrameError {
  // Capturing is the only way to assert every field of the typed error.
  try {
    read(rawFrame);
  } catch (error) {
    if (error instanceof ZCodeFrameError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the frame reader to reject the frame");
}

describe("createV4FrameReader", () => {
  it("uses ZCode's CRC-32", () => {
    expect(crc32WireBytes(Buffer.from("123456789", "utf8"))).toBe("cbf43926");
  });

  it("returns a complete frame with its delivery kind", () => {
    const read = createV4FrameReader();
    expect(read(complete({ deliveryKind: "recovery" }))).toEqual(frameResult("recovery"));
  });

  it("returns pending until every fragment of a frame has arrived, in any order", () => {
    const read = createV4FrameReader();
    const [first, second, third] = fragments();
    expect(read(third)).toEqual({ status: "pending" });
    expect(read(first)).toEqual({ status: "pending" });
    expect(read(second)).toEqual(frameResult("online"));
  });

  it("ignores a repeated identical fragment", () => {
    const read = createV4FrameReader();
    const [second] = fragments();
    expect(read(second)).toEqual({ status: "pending" });
    expect(read(second)).toEqual({ status: "pending" });
  });

  it("ignores fragments left over from a frame that already completed", () => {
    const read = createV4FrameReader();
    const [first, , third] = fragments();
    expect(read(complete())).toEqual(frameResult("online"));
    expect(read(first)).toEqual({ status: "pending" });
    expect(read(third)).toEqual({ status: "pending" });
    expect(read(complete())).toEqual({ status: "pending" });
    const conflict = readError(read, complete({ logicalFrameId: "frame-7b" }));
    expect(conflict.reason).toBe("metadataMismatch");
  });

  it("rejects a wire frame outside the V4 schema instead of waiting for it", () => {
    const read = createV4FrameReader();
    const error = readError(read, completeWire({ deliveryKind: "onlie" }));
    expect(error.reason).toBe("invalidWireFrame");
    expect(error.deliveryKind).toBeNull();
    expect(error.logicalFrameId).toBeNull();
    expect(error.logicalFrameOrdinal).toBeNull();
    expect(error.message).toContain("ZCode conversation frame does not match the V4 wire schema");
  });

  it("rejects a complete frame whose payload belongs to another subscription", () => {
    const read = createV4FrameReader();
    const error = readError(read, complete({}, { ...logicalFrame, subscriptionId: "sub-2" }));
    expect(error.reason).toBe("metadataMismatch");
    expect(error.deliveryKind).toBe("online");
    expect(error.logicalFrameId).toBe("frame-7");
    expect(error.logicalFrameOrdinal).toBe(7);
    expect(error.message).toBe(
      "ZCode conversation frame frame-7 (ordinal 7, online) has inconsistent frame metadata: " +
        "the payload is not for conversation/z-sess-1 on sub-1",
    );
  });

  it("rejects a fragment whose index falls outside the declared count", () => {
    const read = createV4FrameReader();
    const error = readError(read, fragmentWire({ fragmentIndex: 3, fragmentCount: 3 }));
    expect(error.reason).toBe("metadataMismatch");
  });

  it("rejects a fragment that disagrees with the fragments before it", () => {
    const read = createV4FrameReader();
    const [first, second, third] = fragments();
    expect(read(first)).toEqual({ status: "pending" });
    const error = readError(read, { ...second, logicalBytes: 1 });
    expect(error.reason).toBe("metadataMismatch");
    // The rest of the rejected frame must not start a new assembly.
    expect(read(third)).toEqual({ status: "pending" });
  });

  it("rejects a fragment of another frame that claims the ordinal being assembled", () => {
    const read = createV4FrameReader();
    const [first] = fragments();
    expect(read(first)).toEqual({ status: "pending" });
    const error = readError(read, fragmentWire({ logicalFrameId: "frame-7b" }));
    expect(error.reason).toBe("metadataMismatch");
    expect(error.logicalFrameId).toBe("frame-7b");
    expect(error.message).toBe(
      "ZCode conversation frame frame-7b (ordinal 7, online) has inconsistent frame metadata: " +
        "frame-7 (ordinal 7) is being assembled",
    );
  });

  it("rejects a repeated fragment that carries different bytes", () => {
    const read = createV4FrameReader();
    const [, second] = fragments();
    expect(read(second)).toEqual({ status: "pending" });
    const error = readError(read, {
      ...second,
      dataBase64: Buffer.from("other").toString("base64"),
    });
    expect(error.reason).toBe("fragmentConflict");
  });

  it("rejects a frame whose fragments decode to more bytes than it declares", () => {
    const read = createV4FrameReader();
    const [first] = fragments({}, { declaredBytes: 10 });
    const error = readError(read, first);
    expect(error.reason).toBe("lengthMismatch");
  });

  it("rejects a frame whose fragments decode to fewer bytes than it declares", () => {
    const read = createV4FrameReader();
    const [first, second, third] = fragments({}, { declaredBytes: logicalBytes.length + 10 });
    expect(read(first)).toEqual({ status: "pending" });
    expect(read(second)).toEqual({ status: "pending" });
    const error = readError(read, third);
    expect(error.reason).toBe("lengthMismatch");
  });

  it("rejects a frame whose assembled bytes fail the checksum", () => {
    const read = createV4FrameReader();
    const flipped = Buffer.from(logicalBytes);
    flipped[logicalBytes.indexOf('"deltas"') + 1] ^= 0x02;
    const [first, second] = fragments({}, { bytes: flipped, count: 2, checksummed: logicalBytes });
    expect(read(first)).toEqual({ status: "pending" });
    const error = readError(read, second);
    expect(error.reason).toBe("checksumMismatch");
    expect(error.message).toBe(
      "ZCode conversation frame frame-7 (ordinal 7, online) failed its CRC32 checksum",
    );
  });

  it("rejects a frame whose assembled bytes are not JSON", () => {
    const read = createV4FrameReader();
    const [only] = fragments({}, { bytes: Buffer.from('{"topic":', "utf8"), count: 1 });
    const error = readError(read, only);
    expect(error.reason).toBe("invalidJson");
  });

  it("forgets a rejected frame so that it is neither assembled again nor blocks the next", () => {
    const read = createV4FrameReader();
    const flipped = Buffer.from(logicalBytes);
    flipped[logicalBytes.indexOf('"deltas"') + 1] ^= 0x02;
    const [first, second, third] = fragments({}, { bytes: flipped, checksummed: logicalBytes });
    read(first);
    read(second);
    expect(readError(read, third).reason).toBe("checksumMismatch");
    expect(read(third)).toEqual({ status: "pending" });
    const [next] = fragments({ logicalFrameId: "frame-8", logicalFrameOrdinal: 8 }, { count: 1 });
    expect(read(next)).toEqual(
      frameResult("online", { logicalFrameId: "frame-8", logicalFrameOrdinal: 8 }),
    );
  });

  it("rejects a frame that a later frame replaced before all its fragments arrived", () => {
    const read = createV4FrameReader();
    const [first] = fragments({ logicalFrameId: "frame-6", logicalFrameOrdinal: 6 });
    expect(read(first)).toEqual({ status: "pending" });
    const error = readError(read, complete());
    expect(error.reason).toBe("superseded");
    expect(error.deliveryKind).toBe("online");
    expect(error.logicalFrameId).toBe("frame-6");
    expect(error.logicalFrameOrdinal).toBe(6);
    expect(error.message).toBe(
      "ZCode conversation frame frame-6 (ordinal 6, online) was replaced before all its " +
        "fragments arrived: replaced by frame-7 (ordinal 7)",
    );
    const recovery = fragments(
      { deliveryKind: "recovery", logicalFrameId: "frame-8", logicalFrameOrdinal: 8 },
      { count: 1 },
    );
    expect(read(recovery[0])).toEqual(
      frameResult("recovery", { logicalFrameId: "frame-8", logicalFrameOrdinal: 8 }),
    );
  });

  it("lets a recovery frame replace an incomplete frame without reporting a loss", () => {
    const read = createV4FrameReader();
    const [first] = fragments({ logicalFrameId: "frame-6", logicalFrameOrdinal: 6 });
    expect(read(first)).toEqual({ status: "pending" });
    const [recovery] = fragments(
      { deliveryKind: "recovery", logicalFrameId: "frame-7-recovery" },
      { count: 1 },
    );
    expect(read(recovery)).toEqual(
      frameResult("recovery", { logicalFrameId: "frame-7-recovery", logicalFrameOrdinal: 7 }),
    );
  });
});
