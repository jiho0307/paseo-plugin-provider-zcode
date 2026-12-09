import { setTimeout } from "node:timers/promises";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { QUEUE_DISCARD_KIND } from "../../shared/queue-discard";

export class PaseoTimelineUnavailableError extends Error {
  constructor() {
    super("Paseo agent timeline is unavailable");
    this.name = "PaseoTimelineUnavailableError";
  }
}

export async function publishQueueDiscard(
  paseo: PluginHookContext["paseo"],
  agentId: string,
  commandId: string,
): Promise<void> {
  const agent = paseo.agents.ref(agentId);
  const deadline = AbortSignal.timeout(10_000);
  while (true) {
    try {
      await agent.timeline.append({
        type: "plugin",
        id: `zcode-queue-discarded-${commandId}`,
        kind: QUEUE_DISCARD_KIND,
        version: 1,
        data: {},
      });
      return;
    } catch (error) {
      // shortcut: Paseo has no post-registration hook for reloads, use it when available.
      if (!(error instanceof Error) || !error.message.includes(`Unknown agent '${agentId}'`)) {
        throw error;
      }
      await setTimeout(250, undefined, { signal: deadline, ref: false });
    }
  }
}
