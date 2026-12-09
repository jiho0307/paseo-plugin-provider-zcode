import type {
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  keepBuiltinConfigInPlace,
} from "../provider-fixtures";
import { createZCodeProvider, type ZCodeProviderDependencies } from "../provider";

export type Process = ReturnType<typeof createFakeZCodeTransport>;

/** A provider whose connection takes one fake ZCode process from `processes` per start, in order. */
export function providerWithProcesses(
  processes: Process[],
  deps: Pick<ZCodeProviderDependencies, "prepareTransport" | "idleSessionMs" | "setTimer"> = {},
) {
  const waiting = [...processes];
  const started: Process[] = [];
  const provider = createZCodeProvider({
    createTransport: () => {
      const next = waiting.shift();
      if (!next) {
        throw new Error("The connection started a ZCode process the test did not provide");
      }
      started.push(next);
      return next.transport;
    },
    prepareTransport: async () => {},
    ...deps,
    pinBuiltinConfig: keepBuiltinConfigInPlace,
    resolveCatalog: () => ({ models: [], modes: [] }),
  });
  return { provider, started };
}

export const CAPABILITIES = [
  "permission",
  "session.persistence",
  "session.list",
  "prompt.message",
  "prompt.command",
];

export async function connect(
  provider: ReturnType<typeof createZCodeProvider>,
  capabilities: readonly string[] = CAPABILITIES,
) {
  const connection = await provider.connect({
    versions: [1],
    capabilities,
    launch: desktopLaunch(),
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return { connection, events };
}

export function openRequest(
  requestId: string,
  sessionId: string,
  persistence?: ProviderPersistence,
): Extract<ProviderInput, { type: "session.open" }> {
  return {
    type: "session.open",
    requestId,
    sessionId,
    config: DEFAULT_SESSION_CONFIG,
    ...(persistence ? { persistence } : {}),
    history: "skip",
  };
}

/** What Paseo keeps of an opened session, to open it again. */
export function persistenceOf(events: ProviderEvent[]): ProviderPersistence | undefined {
  const opened = events.find((event) => event.type === "session.opened");
  return opened?.type === "session.opened" ? opened.persistence : undefined;
}

/** What Paseo is told, one line per event, with what tells the tests of a restart apart. */
export function lines(events: ProviderEvent[]): string[] {
  return events.map((event) => {
    switch (event.type) {
      case "session.opened":
      case "session.config":
      case "session.commands":
      case "session.ready":
        return `${event.type} ${event.sessionId}`;
      case "session.closed":
        return `${event.type} ${event.sessionId}${event.error ? `: ${event.error.message}` : ""}`;
      case "request.completed":
        return `completed ${event.requestId}`;
      case "request.failed":
        return `failed ${event.requestId}: ${event.error.message}`;
      case "sessions":
        return `sessions ${event.requestId}: ${event.sessions.map((session) => session.title).join(", ")}`;
      default:
        return event.type;
    }
  });
}
