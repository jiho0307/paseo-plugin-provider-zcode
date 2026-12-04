import { isDeepStrictEqual } from "node:util";
import type { V4BackgroundWork } from "../v4/conversation-frame";

type Listener = (works: readonly V4BackgroundWork[]) => void;

interface LiveWork {
  items: readonly V4BackgroundWork[];
  cancel(workId: string): Promise<void>;
}

class BackgroundWorkUnavailableError extends Error {
  constructor() {
    super("This ZCode background task is no longer running or cannot be stopped.");
    this.name = "BackgroundWorkUnavailableError";
  }
}

export function createBackgroundWork() {
  const sessions = new Map<string, LiveWork>();
  const listeners = new Map<string, Set<Listener>>();

  function publish(agentId: string, items: readonly V4BackgroundWork[]) {
    for (const listener of listeners.get(agentId) ?? []) listener(items);
  }

  return {
    watch(agentId: string, listener: Listener) {
      const current = listeners.get(agentId) ?? new Set<Listener>();
      listeners.set(agentId, current);
      current.add(listener);
      listener(sessions.get(agentId)?.items ?? []);
      return () => {
        current.delete(listener);
        if (current.size === 0) listeners.delete(agentId);
      };
    },
    track(agentId: string, items: readonly V4BackgroundWork[], cancel: LiveWork["cancel"]) {
      const session = { items, cancel };
      sessions.set(agentId, session);
      publish(agentId, items);
      return {
        update(next: readonly V4BackgroundWork[]) {
          if (sessions.get(agentId) !== session || isDeepStrictEqual(session.items, next)) return;
          session.items = next;
          publish(agentId, next);
        },
        close() {
          if (sessions.get(agentId) !== session) return;
          sessions.delete(agentId);
          publish(agentId, []);
        },
      };
    },
    async cancel(agentId: string, workId: string) {
      const session = sessions.get(agentId);
      if (!session?.items.some((work) => work.workId === workId && work.cancellable)) {
        throw new BackgroundWorkUnavailableError();
      }
      await session.cancel(workId);
    },
  };
}
