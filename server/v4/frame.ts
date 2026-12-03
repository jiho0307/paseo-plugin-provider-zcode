import { z } from "zod";

export const v4WireFrameSchema = z.discriminatedUnion("kind", [
  z.object({
    wireVersion: z.number(),
    kind: z.literal("complete"),
    deliveryKind: z.enum(["initial", "online", "recovery"]),
    logicalFrameId: z.string(),
    logicalFrameOrdinal: z.number(),
    topic: z.string(),
    subscriptionId: z.string(),
    frame: z.unknown(),
  }),
  z.object({
    wireVersion: z.number(),
    kind: z.literal("fragment"),
    deliveryKind: z.enum(["initial", "online", "recovery"]),
    logicalFrameId: z.string(),
    logicalFrameOrdinal: z.number(),
    topic: z.string(),
    subscriptionId: z.string(),
    fragmentIndex: z.number().int().nonnegative(),
    fragmentCount: z.number().int().positive(),
    dataBase64: z.string(),
  }),
]);
export function createV4FrameReader(): (rawFrame: unknown) => unknown {
  const fragments = new Map<string, Map<number, string>>();

  return (rawFrame) => {
    const parsed = v4WireFrameSchema.safeParse(rawFrame);
    if (!parsed.success) {
      return undefined;
    }
    const wire = parsed.data;
    if (wire.kind === "complete") {
      return wire.frame;
    }

    let bucket = fragments.get(wire.logicalFrameId);
    if (!bucket) {
      bucket = new Map<number, string>();
      fragments.set(wire.logicalFrameId, bucket);
    }
    bucket.set(wire.fragmentIndex, wire.dataBase64);
    if (bucket.size < wire.fragmentCount) {
      return undefined;
    }

    const chunks: Buffer[] = [];
    for (let i = 0; i < wire.fragmentCount; i += 1) {
      const piece = bucket.get(i);
      if (piece === undefined) {
        return undefined;
      }
      chunks.push(Buffer.from(piece, "base64"));
    }
    fragments.delete(wire.logicalFrameId);

    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return undefined;
    }
  };
}
