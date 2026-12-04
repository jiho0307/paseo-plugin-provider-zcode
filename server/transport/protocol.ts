import { z } from "zod";

export const zcodeRequestIdSchema = z.union([z.number().int(), z.string().min(1)]);
export type ZCodeRequestId = z.infer<typeof zcodeRequestIdSchema>;

export const zcodeServerRequestSchema = z
  .object({
    id: zcodeRequestIdSchema,
    method: z.string().min(1),
    params: z.unknown().optional(),
    trace: z.unknown().optional(),
  })
  .strict();
export type ZCodeServerRequest = z.infer<typeof zcodeServerRequestSchema>;

export const zcodeNotificationSchema = z
  .object({
    method: z.string().min(1),
    params: z.unknown().optional(),
    trace: z.unknown().optional(),
  })
  .strict();
export type ZCodeNotification = z.infer<typeof zcodeNotificationSchema>;

export const zcodeResponseSchema = z
  .object({
    id: zcodeRequestIdSchema,
    result: z.unknown(),
  })
  .strict();
export type ZCodeResponse = z.infer<typeof zcodeResponseSchema>;

export const zcodeErrorResponseSchema = z
  .object({
    id: zcodeRequestIdSchema,
    error: z
      .object({
        code: z.number().int(),
        message: z.string().min(1),
        data: z.unknown().optional(),
      })
      .strict(),
  })
  .strict();
export type ZCodeErrorResponse = z.infer<typeof zcodeErrorResponseSchema>;

export type ZCodeIncomingMessage =
  | ZCodeServerRequest
  | ZCodeNotification
  | ZCodeResponse
  | ZCodeErrorResponse;

export function isServerRequest(message: ZCodeIncomingMessage): message is ZCodeServerRequest {
  return "id" in message && "method" in message;
}

export function isNotification(message: ZCodeIncomingMessage): message is ZCodeNotification {
  return !("id" in message) && "method" in message;
}

export function isErrorResponse(message: ZCodeIncomingMessage): message is ZCodeErrorResponse {
  return "id" in message && "error" in message;
}

export function isSuccessResponse(message: ZCodeIncomingMessage): message is ZCodeResponse {
  return "id" in message && "result" in message;
}

export type ZCodeMessageParseResult =
  | { success: true; message: ZCodeIncomingMessage }
  | { success: false; reason: string };

// The kind an object was meant for, told by its keys the way the guards above tell messages
// apart. Checking against that one schema says what is wrong where checking against all four
// leaves only "Invalid input". The schemas are strict, so a message one of them accepts carries
// exactly its keys and is always sent to that one: no line is accepted or rejected differently.
function zcodeMessageKindSchema(line: object): z.ZodType<ZCodeIncomingMessage> | undefined {
  if ("method" in line) {
    return "id" in line ? zcodeServerRequestSchema : zcodeNotificationSchema;
  }
  if ("id" in line) {
    return "error" in line ? zcodeErrorResponseSchema : zcodeResponseSchema;
  }
  return undefined;
}

// Zod's messages name keys, paths and types but never values, so the reason quotes no content.
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}

/**
 * Reads the protocol message in a line ZCode wrote. A line that is no message is described
 * instead, so that the transport can report it and fail the request it answered.
 */
export function parseZCodeMessage(line: unknown): ZCodeMessageParseResult {
  if (typeof line !== "object" || line === null) {
    return { success: false, reason: "not an object" };
  }
  const schema = zcodeMessageKindSchema(line);
  if (!schema) {
    return { success: false, reason: "neither a method nor an id" };
  }
  const parsed = schema.safeParse(line);
  if (parsed.success) {
    return { success: true, message: parsed.data };
  }
  return { success: false, reason: describeIssues(parsed.error) };
}
