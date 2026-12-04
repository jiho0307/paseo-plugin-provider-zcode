import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;

const imageMimeSchema = z
  .string()
  .max(255)
  .regex(/^image\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/i);
const commitResultSchema = z.object({ ref: z.string().startsWith("zcode-artifact://") });

export interface ZCodeAttachmentRef {
  ref: string;
  fileName: string;
  mime: string;
  bytes: number;
}

class InvalidImageAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidImageAttachmentError";
  }
}

export async function uploadImage(
  transport: ZCodeTransport,
  connectionId: string,
  sessionId: string,
  data: string,
  mimeType: string,
  ensurePromptActive: () => void,
): Promise<ZCodeAttachmentRef> {
  const mime = imageMimeSchema.parse(mimeType);
  if (Buffer.byteLength(data, "base64") > MAX_ATTACHMENT_BYTES) {
    throw new InvalidImageAttachmentError("ZCode image attachments are limited to 20 MiB");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== data) {
    throw new InvalidImageAttachmentError("ZCode image attachment must contain valid base64");
  }

  const fileName = `image.${mime.slice("image/".length).split("+")[0].toLowerCase()}`;
  const totalChunks = Math.ceil(bytes.length / CHUNK_BYTES);
  const uploadId = randomUUID();
  const upload = { connectionId, sessionId, uploadId };
  const timeoutMs = 15_000;

  ensurePromptActive();
  try {
    await transport.request(
      "v4/attachment/begin",
      {
        ...upload,
        fileName,
        mime,
        totalBytes: bytes.length,
        totalChunks,
        checksum: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      },
      {
        resultSchema: z.object({
          uploadId: z.literal(uploadId),
          state: z.literal("staging"),
          nextChunkIndex: z.literal(0),
        }),
        timeoutMs,
      },
    );

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      ensurePromptActive();
      const offset = chunkIndex * CHUNK_BYTES;
      await transport.request(
        "v4/attachment/chunk",
        {
          ...upload,
          chunkIndex,
          dataBase64: bytes.subarray(offset, offset + CHUNK_BYTES).toString("base64"),
        },
        {
          resultSchema: z.object({
            uploadId: z.literal(uploadId),
            nextChunkIndex: z.literal(chunkIndex + 1),
          }),
          timeoutMs,
        },
      );
    }

    ensurePromptActive();
    const { ref } = await transport.request("v4/attachment/commit", upload, {
      resultSchema: commitResultSchema,
      timeoutMs,
    });
    return { ref, fileName, mime, bytes: bytes.length };
  } catch (error) {
    // A failed RPC may have reached ZCode. Abort any staged upload and preserve the original error.
    await transport.request("v4/attachment/abort", upload, { timeoutMs }).catch(() => {});
    throw error;
  }
}
