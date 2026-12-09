import { z } from "zod";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

export function toJsonValue(value: unknown): JsonValue {
  const parsed = jsonValueSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  try {
    const serialized = JSON.parse(JSON.stringify(value));
    const reParsed = jsonValueSchema.safeParse(serialized);
    return reParsed.success ? reParsed.data : null;
  } catch {
    return null;
  }
}

export function parseJsonValue(text: string): JsonValue | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return toJsonValue(parsed);
  } catch {
    return undefined;
  }
}

export function toJsonRecord(value: unknown): Record<string, JsonValue> | undefined {
  const json = toJsonValue(value);
  if (json !== null && typeof json === "object" && !Array.isArray(json)) {
    return json;
  }
  return undefined;
}
