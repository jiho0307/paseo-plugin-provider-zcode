import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const agentInput = z.object({ agentId: z.string().min(1) });
const workItem = z.object({
  workId: z.string().min(1),
  title: z.string(),
  kind: z.enum(["bash", "subagent", "workflow"]),
  startedAt: z.number(),
  cancellable: z.boolean().optional(),
  parked: z.boolean().optional(),
});

export const watchBackgroundWork = defineSubscription({
  name: "background-work.watch",
  input: agentInput,
  event: z.array(workItem),
});

export const cancelBackgroundWork = defineRpc({
  name: "background-work.cancel",
  input: agentInput.extend({ workId: z.string().min(1) }),
  output: z.object({}),
});
