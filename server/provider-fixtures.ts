import type {
  ProviderEvent,
  ProviderLaunch,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type { BuiltinConfig } from "./builtin-config";
import { z } from "zod";
import { withBuiltinProviderConfigEnv } from "./launch";
import { localZCodeInstallSources, searchZCodeInstallation } from "./install";
import { createZCodeProvider } from "./provider";
import { createBackgroundWork } from "./session/background-work";
import type { ZCodeNotification, ZCodeServerRequest } from "./transport/protocol";
import type { ZCodeTransport } from "./transport/stdio";

interface RecordedRpc {
  method: string;
  params: unknown;
}

export function createFakeZCodeTransport(initialFrame?: ZCodeNotification) {
  const calls: RecordedRpc[] = [];
  const notificationListeners: Array<(notification: ZCodeNotification) => void> = [];
  const closeListeners: Array<(error?: Error) => void> = [];
  let closed = false;
  let nextInitialFrame = initialFrame;
  let recoveryFrame: ZCodeNotification | undefined;
  // ZCode decides every command at a revision and reports it on the ack.
  const ackOf = (ack: object) => ({ commandId: "cmd-next", revisionAtDecision: 0, ...ack });
  let permissionAck = ackOf({ status: "accepted" });
  let cancelAck = ackOf({ status: "accepted" });
  let storedSessions: unknown[] = [];
  let promptAck = ackOf({ status: "accepted" });
  let compactState: "accepted" | "already_running" = "accepted";
  let goalResponse = "Goal cleared.";
  let commandQuery: unknown = { results: [] };
  let mcpStatuses: Record<string, unknown> = {};
  let mcpTrustResult: unknown = { accepted: true };
  let sessionClosed = true;
  let resumeError: Error | undefined;
  let beforePromptAck: (() => Promise<void>) | undefined;
  let beforeAttachmentChunk: (() => Promise<void>) | undefined;
  let beforeMcpList: (() => Promise<void>) | undefined;
  let beforeMcpTrust: (() => Promise<void>) | undefined;
  const commandAcks = new Map<unknown, unknown[]>();

  const transport: ZCodeTransport = {
    async request(
      method: string,
      params?: unknown,
      options?: { resultSchema?: { parse: (v: unknown) => unknown } },
    ) {
      calls.push({ method, params });
      let result: unknown = {};
      if (method === "v4/command") {
        const type =
          typeof params === "object" && params !== null && "type" in params
            ? params.type
            : undefined;
        if (type === "sendText" || type === "sendGoalCommand") {
          await beforePromptAck?.();
          result = promptAck;
        } else if (type === "cancelBackgroundWork") {
          result = cancelAck;
        } else if (type === "resolveInteraction") {
          result = permissionAck;
        } else {
          result = commandAcks.get(type)?.shift() ?? {
            status: "accepted",
            commandId: "cmd-next",
            revisionAtDecision: 0,
          };
        }
      } else if (method === "session/create") {
        result = { session: { sessionId: "zcode-sess-1" } };
      } else if (method === "session/list") {
        result = { sessions: storedSessions };
      } else if (method === "session/goal") {
        result = { response: goalResponse, snapshot: {} };
      } else if (method === "session/compact") {
        result = { compact: { state: compactState } };
      } else if (method === "session/close") {
        result = { closed: sessionClosed };
      } else if (method === "session/resume") {
        if (resumeError) {
          throw resumeError;
        }
        const { sessionId } = z.object({ sessionId: z.string() }).parse(params);
        result = { session: { sessionId } };
      } else if (method === "v4/attachment/begin") {
        const { uploadId } = z.object({ uploadId: z.string() }).parse(params);
        result = { uploadId, state: "staging", nextChunkIndex: 0 };
      } else if (method === "v4/attachment/chunk") {
        const { uploadId, chunkIndex } = z
          .object({ uploadId: z.string(), chunkIndex: z.number() })
          .parse(params);
        await beforeAttachmentChunk?.();
        result = { uploadId, nextChunkIndex: chunkIndex + 1 };
      } else if (method === "v4/attachment/commit") {
        result = { ref: "zcode-artifact://attachment/image-1" };
      } else if (method === "v4/commands/query") {
        result = commandQuery;
      } else if (method === "mcp/list") {
        await beforeMcpList?.();
        result = { statuses: mcpStatuses };
      } else if (method === "workspace/mcp/trust") {
        await beforeMcpTrust?.();
        result = mcpTrustResult;
      } else if (method === "session/lifecycle/stop") {
        result = { completed: true };
      } else if (method === "v4/conversation/rowsRange") {
        result = {
          rows: [{ kind: "userInput", rowId: 1, text: "Older message" }],
          atRevision: 1,
          atLogEpoch: "epoch-1",
          hasMore: false,
        };
      } else if (method === "workspace/readPresentation") {
        result = {
          slashCommands: [
            { name: "compact", description: "Compact context", inputHint: "/compact" },
            { name: "init", description: "Initialize workspace", inputHint: "/init [notes]" },
          ],
        };
      } else if (method === "skills/referenceCatalog") {
        result = {
          skills: [
            {
              name: "review",
              description: "User review",
              path: "/user/SKILL.md",
              scope: "user",
              enabled: true,
            },
            {
              name: "review",
              description: "Review changes",
              path: "/workspace/review (local)/SKILL.md",
              scope: "workspace",
              enabled: true,
            },
          ],
        };
      } else if (method === "v4/conversation/subscribe") {
        if (nextInitialFrame) {
          emitNotification(nextInitialFrame);
        }
        result = {
          ack: {
            subscriptionId: "sub-1",
            mode: "snapshot",
            logEpoch: "epoch-1",
          },
        };
      } else if (method === "v4/conversation/resync") {
        if (recoveryFrame) {
          emitNotification(recoveryFrame);
        }
        const { subscriptionId } = z.object({ subscriptionId: z.string() }).parse(params);
        result = { ack: { subscriptionId, mode: "snapshot", logEpoch: "epoch-1" } };
      }
      return options?.resultSchema ? options.resultSchema.parse(result) : result;
    },
    respond() {},
    respondError() {},
    onNotification(listener) {
      notificationListeners.push(listener);
      return () => {
        const idx = notificationListeners.indexOf(listener);
        if (idx >= 0) {
          notificationListeners.splice(idx, 1);
        }
      };
    },
    onServerRequest(_listener: (request: ZCodeServerRequest) => void) {
      return () => {};
    },
    onStderr() {
      return () => {};
    },
    onClose(listener) {
      closeListeners.push(listener);
      return () => {};
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const listener of Array.from(closeListeners)) {
        listener();
      }
    },
  };

  function emitNotification(notification: ZCodeNotification): void {
    for (const listener of Array.from(notificationListeners)) {
      listener(notification);
    }
  }

  return {
    transport,
    calls,
    emitNotification,
    setInitialFrame(frame: ZCodeNotification | undefined) {
      nextInitialFrame = frame;
    },
    setRecoveryFrame(frame: ZCodeNotification) {
      recoveryFrame = frame;
    },
    setBeforeAttachmentChunk(hook: () => Promise<void>) {
      beforeAttachmentChunk = hook;
    },
    setBeforeMcpList(hook: () => Promise<void>) {
      beforeMcpList = hook;
    },
    setBeforeMcpTrust(hook: () => Promise<void>) {
      beforeMcpTrust = hook;
    },
    setPromptAck(ack: object) {
      promptAck = ackOf(ack);
    },
    setBeforePromptAck(hook: () => Promise<void>) {
      beforePromptAck = hook;
    },
    setCompactState(state: "accepted" | "already_running") {
      compactState = state;
    },
    setGoalResponse(response: string) {
      goalResponse = response;
    },
    setCommandQuery(result: unknown) {
      commandQuery = result;
    },
    setMcpStatuses(statuses: Record<string, unknown>) {
      mcpStatuses = statuses;
    },
    setMcpTrustResult(result: unknown) {
      mcpTrustResult = result;
    },
    /** What `session/close` answers: false where ZCode had already stored the session. */
    setSessionClosed(closed: boolean) {
      sessionClosed = closed;
    },
    setResumeError(error: Error) {
      resumeError = error;
    },
    setStoredSessions(sessions: unknown[]) {
      storedSessions = sessions;
    },
    setCancelAck(ack: object) {
      cancelAck = ackOf(ack);
    },
    setPermissionAck(ack: object) {
      permissionAck = ackOf(ack);
    },
    /** Acks to answer the next commands of a type with, in order, before the default accept. */
    setCommandAcks(type: string, acks: unknown[]) {
      commandAcks.set(type, [...acks]);
    },
    isClosed: () => closed,
    emitClose(error?: Error) {
      for (const listener of Array.from(closeListeners)) {
        listener(error);
      }
    },
  };
}

export const PLAN_MODE_CONTROL = {
  type: "toggle",
  key: "plan_mode",
  label: "Plan mode",
  description: "Plan before editing.",
  icon: "ListTodo",
  defaultValue: false,
};

export const DEFAULT_SESSION_CONFIG: ProviderSessionConfig = {
  cwd: "/tmp/workspace",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

// setImmediate runs after every pending promise continuation, however deep the await chain is.
export async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** The timers a connection arms, which a test runs where a clock would. */
export function createFakeTimers() {
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timers,
    setTimer(callback: () => void, ms: number) {
      const timer = { callback, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
}

export function snapshotFrame(seq: number, phase: string, turnState: string, commandId = "img-1") {
  return {
    method: "v4/conversation/frame",
    params: {
      wireVersion: 3,
      kind: "complete",
      deliveryKind: "initial",
      logicalFrameId: `f-${seq}`,
      logicalFrameOrdinal: seq,
      topic: "conversation/zcode-sess-1",
      subscriptionId: "sub-1",
      frame: {
        topic: "conversation/zcode-sess-1",
        subscriptionId: "sub-1",
        fromSeq: seq - 1,
        toSeq: seq,
        sentAt: 1_700_000_000_000,
        payload: {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            sessionId: "zcode-sess-1",
            logEpoch: "epoch-1",
            seq,
            revision: seq,
            control: { phase },
            pendingInteractions: [],
            rows: {
              window: [
                { rowId: 0, kind: "turnHeader", sourceCommandId: commandId, state: turnState },
              ],
            },
          },
        },
      },
    },
  };
}

export function settingsFrame(seq: number, ...deltas: unknown[]): ZCodeNotification {
  const snapshot = snapshotFrame(seq, "draft", "running");
  return {
    ...snapshot,
    params: {
      ...snapshot.params,
      deliveryKind: "online",
      frame: {
        ...snapshot.params.frame,
        payload: { kind: "deltas", deltas },
      },
    },
  };
}

/** A Desktop launch whose entry sits in the AUR layout, so path derivation needs no real install. */
export function desktopLaunch(): ProviderLaunch {
  return {
    command: "/runtime/node",
    args: ["/usr/lib/zcode/glm/zcode.cjs", "app-server", "--stdio"],
    env: {},
  };
}

/** The launch that runs the ZCode Desktop installed on this machine, for the e2e tests. */
export function localDesktopLaunch(): ProviderLaunch {
  const { installation } = searchZCodeInstallation(localZCodeInstallSources());
  if (!installation) throw new Error("ZCode Desktop is not installed on this machine");
  return {
    command: process.execPath,
    args: [installation.entry, "app-server", "--stdio"],
    env: {},
  };
}

/** Answers connect() as pinBuiltinConfig does when there is no cache to pin, so no file is written. */
export function keepBuiltinConfigInPlace(launch: ProviderLaunch, config: BuiltinConfig) {
  return { launch: withBuiltinProviderConfigEnv(launch, config), dispose() {} };
}

export async function openConfiguredSession(config: ProviderSessionConfig, resume = false) {
  const fake = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
  const backgroundWork = createBackgroundWork();
  const provider = createZCodeProvider({
    backgroundWork,
    createTransport: () => fake.transport,
    prepareTransport: async () => {},
    pinBuiltinConfig: keepBuiltinConfigInPlace,
    resolveCatalog: () => ({ models: [], modes: [] }),
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: [
      "permission",
      "permission.tool_policy",
      "session.persistence",
      "session.can_stop_runtime",
      "prompt.message",
      "prompt.command",
    ],
    launch: desktopLaunch(),
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open",
    sessionId: "paseo-1",
    config,
    ...(resume ? { persistence: { version: 1, data: { zcodeSessionId: "zcode-sess-1" } } } : {}),
    history: "replay",
  });
  await flushMicrotasks();
  return { fake, connection, events, backgroundWork };
}

export async function openImageSession() {
  const fake = createFakeZCodeTransport();
  const provider = createZCodeProvider({
    createTransport: () => fake.transport,
    prepareTransport: async () => {},
    pinBuiltinConfig: keepBuiltinConfigInPlace,
    resolveCatalog: () => ({ models: [], modes: [] }),
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.image", "prompt.steer"],
    launch: desktopLaunch(),
  });
  await connection.send({
    type: "session.open",
    requestId: "open",
    sessionId: "paseo-1",
    config: DEFAULT_SESSION_CONFIG,
    history: "replay",
  });
  await flushMicrotasks();
  return { fake, connection };
}
