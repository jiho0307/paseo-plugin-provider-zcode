import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createZCodeProvider } from "./server/provider";
import { createBackgroundWork } from "./server/session/background-work";
import {
  PaseoTimelineUnavailableError,
  publishQueueDiscard,
} from "./server/session/queue-discard-notice";
import { createQueuedInputs } from "./server/session/queued-inputs";
import { zaiUsageSource } from "./server/usage";
import { cancelBackgroundWork, watchBackgroundWork } from "./shared/background-work";

export default function contribute(server: PluginServerContext) {
  let paseo: PluginHookContext["paseo"] | undefined;
  const removeHook = server.addHook("agent.open.before", async (_event, context) => {
    paseo ??= context.paseo;
  });
  const backgroundWork = createBackgroundWork();
  server.handle(watchBackgroundWork, ({ agentId }, { push, signal }) => {
    if (signal.aborted) {
      return;
    }
    const stop = backgroundWork.watch(agentId, (items) => {
      void push(
        items.map(({ workId, title, kind, startedAt, cancellable, parked }) => ({
          workId,
          title,
          kind,
          startedAt,
          cancellable,
          parked,
        })),
      ).catch((error) => {
        if (!signal.aborted) console.warn("Could not publish ZCode background work", error);
      });
    });
    signal.addEventListener("abort", stop, { once: true });
  });
  server.handle(cancelBackgroundWork, async ({ agentId, workId }) => {
    await backgroundWork.cancel(agentId, workId);
    return {};
  });
  server.registerProvider(
    createZCodeProvider({
      backgroundWork,
      queuedInputs: (agentId, sessionId) =>
        createQueuedInputs(agentId, sessionId, async (commandId) => {
          if (!paseo) throw new PaseoTimelineUnavailableError();
          await publishQueueDiscard(paseo, agentId, commandId);
        }),
    }),
  );
  server.registerUsageSource(zaiUsageSource);
  return removeHook;
}
