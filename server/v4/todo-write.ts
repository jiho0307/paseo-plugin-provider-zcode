import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { V4ToolCallRow } from "./rows";

const todoEntrySchema = z.object({
  content: z.string().optional(),
  text: z.string().optional(),
  status: z.string().optional(),
  id: z.string().optional(),
  activeForm: z.string().optional(),
});

const todoCollectionSchema = z.object({
  todos: z.array(todoEntrySchema),
});

type TodoTimelineItems = Extract<ProviderTimelineItem, { type: "todo" }>["items"];

export function isTodoWriteToolName(toolName: string): boolean {
  return toolName.toLowerCase().replace(/[_\s-]/g, "") === "todowrite";
}

function normalizeTodoStatus(status: string | undefined): "pending" | "in_progress" | "completed" {
  const normalized = status?.trim().replace(/-/g, "_").toLowerCase();
  if (normalized === "completed") {
    return "completed";
  }
  if (normalized === "in_progress" || normalized === "inprogress") {
    return "in_progress";
  }
  return "pending";
}

function parseJsonObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseTodoItemsFromPayload(value: unknown): TodoTimelineItems | null {
  let candidate: unknown = value;
  if (typeof candidate === "string") {
    candidate = parseJsonObject(candidate);
  } else if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
    const direct = todoCollectionSchema.safeParse(candidate);
    if (direct.success) {
      return toTodoTimelineItems(direct.data.todos);
    }
    const textField = "text" in candidate ? candidate.text : undefined;
    if (typeof textField === "string") {
      candidate = parseJsonObject(textField);
    }
  }

  const parsed = todoCollectionSchema.safeParse(candidate);
  return parsed.success ? toTodoTimelineItems(parsed.data.todos) : null;
}

function toTodoTimelineItems(
  entries: readonly z.infer<typeof todoEntrySchema>[],
): TodoTimelineItems {
  const items: TodoTimelineItems = [];
  for (const entry of entries) {
    const text = (entry.content ?? entry.text ?? "").trim();
    if (text.length === 0) {
      continue;
    }
    const status = normalizeTodoStatus(entry.status);
    const id = entry.id?.trim();
    const activeForm = entry.activeForm?.trim();
    items.push({
      ...(id ? { id } : {}),
      text,
      status,
      completed: status === "completed",
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return items;
}

export function mapTodoWriteRow(row: V4ToolCallRow, id: string): ProviderTimelineItem | null {
  if (row.status !== "success") {
    return null;
  }
  const items = parseTodoItemsFromPayload(row.input) ?? parseTodoItemsFromPayload(row.output);
  if (items === null) {
    return null;
  }
  return { id, type: "todo", items };
}
