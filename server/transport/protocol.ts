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

export const zcodeIncomingMessageSchema = z.union([
  zcodeServerRequestSchema,
  zcodeNotificationSchema,
  zcodeResponseSchema,
  zcodeErrorResponseSchema,
]);
export type ZCodeIncomingMessage = z.infer<typeof zcodeIncomingMessageSchema>;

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
