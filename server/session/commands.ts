import type { ProviderCommand, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { ZCodeTransport } from "../transport/stdio";
import type { ActiveSession } from "./state";

const workspacePresentationSchema = z.object({
  slashCommands: z.array(
    z.object({
      name: z.string().min(1),
      description: z.string(),
      inputHint: z.string().optional(),
    }),
  ),
});

const mentionNameSchema = z.string().regex(/^[^/\s]+$/);
const skillCatalogSchema = z.object({
  skills: z.array(
    z.object({
      name: mentionNameSchema,
      description: z.string(),
      path: z.string().min(1),
      scope: z.enum(["workspace", "plugin", "user"]),
      enabled: z.boolean(),
    }),
  ),
});
const skillPriority = { workspace: 0, plugin: 1, user: 2 };

function escapeMarkdown(value: string, special: RegExp): string {
  return value.replace(special, "\\$&");
}

export async function publishCommands(
  transport: ZCodeTransport,
  session: ActiveSession,
  emit: (event: ProviderEvent) => void,
  isLive: () => boolean = () => true,
): Promise<void> {
  const workspace = { workspacePath: session.workspacePath, workspaceKey: session.workspacePath };
  const params = { workspace, sessionId: session.zcodeSessionId };
  const timeoutMs = 5_000;
  const [presentation, skills] = await Promise.allSettled([
    transport.request(
      "workspace/readPresentation",
      { workspace },
      { resultSchema: workspacePresentationSchema, timeoutMs },
    ),
    transport.request("skills/referenceCatalog", params, {
      resultSchema: skillCatalogSchema,
      timeoutMs,
    }),
  ]);
  if (!isLive()) {
    return;
  }
  const commands = new Map<string, ProviderCommand>();
  const mentions = new Map<string, string>();
  if (presentation.status === "fulfilled") {
    for (const { name, description, inputHint } of presentation.value.slashCommands) {
      const argumentHint = inputHint?.replace(/^\/\S+\s*/, "");
      commands.set(name, { name, description, ...(argumentHint ? { argumentHint } : {}) });
    }
  }
  if (skills.status === "fulfilled") {
    const ordered = skills.value.skills.sort(
      (a, b) => skillPriority[a.scope] - skillPriority[b.scope],
    );
    for (const skill of ordered) {
      const name = `skill:${skill.name.toLowerCase()}`;
      if (!skill.enabled || commands.has(name)) continue;
      commands.set(name, { name, description: skill.description, kind: "skill" });
      const label = escapeMarkdown(skill.name, /[\\[\]]/g);
      const path = escapeMarkdown(skill.path, /[\\>]/g);
      mentions.set(name, `[$${label}](<${path}>)`);
    }
  }
  session.slashMentions = mentions;
  session.slashCommands = new Set(
    [...commands.values()]
      .filter((command) => command.kind !== "skill")
      .map((command) => command.name),
  );
  const sessionId = session.paseoSessionId;
  emit({ type: "session.commands", sessionId, commands: [...commands.values()] });
  if ([presentation, skills].some(({ status }) => status === "rejected")) {
    emit({
      type: "session.notice",
      sessionId,
      notice: {
        id: "zcode-slash-commands",
        severity: "warning",
        title: "Could not load all ZCode slash commands",
      },
    });
  }
}
