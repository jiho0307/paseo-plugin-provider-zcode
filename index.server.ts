import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createZCodeProvider } from "./server/provider";
import { publishQueueDiscard } from "./server/session/queue-discard-notice";
import { createQueuedInputs } from "./server/session/queued-inputs";
import { zaiUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  let paseo: PluginHookContext["paseo"] | undefined;
  const removeHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.provider === "zcode") paseo = context.paseo;
  });
  server.registerProvider(
    createZCodeProvider({
      queuedInputs: (agentId, sessionId) =>
        createQueuedInputs(agentId, sessionId, async (commandId) => {
          if (!paseo) throw new Error("Paseo agent timeline is unavailable");
          await publishQueueDiscard(paseo, agentId, commandId);
        }),
    }),
  );
  server.registerUsageSource(zaiUsageSource);
  return removeHook;
}
