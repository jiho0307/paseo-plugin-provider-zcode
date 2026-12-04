import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { contributeBackgroundWork } from "./client/background-work";
import { QueueDiscard } from "./client/queue-discard";
import { QUEUE_DISCARD_KIND } from "./shared/queue-discard";

export default function contribute(client: PluginClientContext) {
  client.addTimelineRenderer({
    kind: QUEUE_DISCARD_KIND,
    version: 1,
    schema: z.object({}),
    Component: QueueDiscard,
  });
  return contributeBackgroundWork(client);
}
