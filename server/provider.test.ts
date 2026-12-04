import type {
  ProviderEvent,
  ProviderInput,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_ZCODE_MODES } from "./catalog";
import { DEFAULT_ZCODE_COMMAND } from "./launch";
import { createZCodeProvider, UnsupportedProviderProtocolError } from "./provider";
import { createBackgroundWork } from "./session/background-work";
import { ProviderConnectionClosedError } from "./session/connection";
import type { ZCodeNotification, ZCodeServerRequest } from "./transport/protocol";
import type { ZCodeTransport } from "./transport/stdio";

interface RecordedRpc {
  method: string;
  params: unknown;
}

function createFakeZCodeTransport(initialFrame?: ZCodeNotification) {
  const calls: RecordedRpc[] = [];
  const notificationListeners: Array<(notification: ZCodeNotification) => void> = [];
  const closeListeners: Array<(error?: Error) => void> = [];
  let closed = false;
  let nextInitialFrame = initialFrame;
  let recoveryFrame: ZCodeNotification | undefined;
  let permissionAck: unknown = { status: "accepted" };
  let cancelAck: unknown = { status: "accepted" };
  let promptAck: unknown = { status: "accepted", commandId: "cmd-next" };
  let commandQuery: unknown = { results: [] };
  let beforeAttachmentChunk: (() => Promise<void>) | undefined;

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
            ? (params as { type?: unknown }).type
            : undefined;
        if (type === "createSession") {
          result = {
            status: "accepted",
            commandId: "cmd-1",
            result: { type: "createSession", sessionId: "zcode-sess-1" },
          };
        } else if (type === "sendText" || type === "sendGoalCommand") {
          result = promptAck;
        } else if (type === "cancelBackgroundWork") {
          result = cancelAck;
        } else if (type === "resolveInteraction") {
          result = permissionAck;
        } else {
          result = { status: "accepted", commandId: "cmd-next" };
        }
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
    notify() {},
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
      closed = true;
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
    setPromptAck(ack: unknown) {
      promptAck = ack;
    },
    setCommandQuery(result: unknown) {
      commandQuery = result;
    },
    setCancelAck(ack: unknown) {
      cancelAck = ack;
    },
    setPermissionAck(ack: unknown) {
      permissionAck = ack;
    },
    isClosed: () => closed,
    emitClose(error?: Error) {
      for (const listener of Array.from(closeListeners)) {
        listener(error);
      }
    },
  };
}

const DEFAULT_SESSION_CONFIG: ProviderSessionConfig = {
  cwd: "/tmp/workspace",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const PLAN_MODE_CONTROL = {
  type: "toggle",
  key: "plan_mode",
  label: "Plan mode",
  description: "Plan before editing.",
  icon: "ListTodo",
  defaultValue: false,
};

function conversationFrame(
  topic: string,
  deliveryKind: "initial" | "online" | "recovery",
  ordinal: number,
  fromSeq: number,
  toSeq: number,
  payload: Record<string, unknown>,
): ZCodeNotification {
  return {
    method: "v4/conversation/frame",
    params: {
      wireVersion: 3,
      kind: "complete",
      deliveryKind,
      logicalFrameId: `f-${ordinal}`,
      logicalFrameOrdinal: ordinal,
      topic,
      subscriptionId: "sub-1",
      frame: {
        topic,
        subscriptionId: "sub-1",
        fromSeq,
        toSeq,
        sentAt: 1_700_000_000_000,
        payload,
      },
    },
  };
}

function conversationSnapshot(
  seq: number,
  window: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    sessionId: "zcode-sess-1",
    logEpoch: "epoch-1",
    seq,
    revision: seq,
    control: { phase: "completedSuccess" },
    rows: { window },
  };
}

// setImmediate runs after every pending promise continuation, however deep the await chain is.
async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("createZCodeProvider", () => {
  it("registers ZCode metadata and the default app-server command", () => {
    const provider = createZCodeProvider();

    expect(provider.id).toBe("zcode");
    expect(provider.label).toBe("ZCode");
    expect(provider.icon).toBe("icon.svg");
    expect(provider.command).toEqual(DEFAULT_ZCODE_COMMAND);
    expect(provider.docsUrl).toBe(
      "https://github.com/jiho0307/paseo-plugin-provider-zcode#requirements",
    );
  });

  it("reports an unreadable built-in configuration from the effective launch", async () => {
    const configPath = "/custom/zcode-builtin.json";
    const provider = createZCodeProvider({
      async accessBuiltinConfig(path) {
        expect(path).toBe(configPath);
        return Promise.reject(new Error("File is unreadable"));
      },
    });

    await expect(
      provider.status?.({
        launch: {
          command: DEFAULT_ZCODE_COMMAND[0],
          args: [],
          env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: ` ${configPath} ` },
        },
      }),
    ).resolves.toEqual({
      available: false,
      diagnostic: `Cannot read ZCode built-in provider configuration: ${configPath}`,
    });
  });

  it("inspects the CLI version using the resolved launch and its environment", async () => {
    const signal = new AbortController().signal;
    const provider = createZCodeProvider({
      async runVersionCommand(command, args, options) {
        expect(command).toBe("/custom/node");
        expect(args).toEqual(["/custom/zcode.cjs", "--version"]);
        expect(options).toMatchObject({
          env: { PATH: "/custom/bin", ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/provider.json" },
          signal,
        });
        return { stdout: "0.18.3\n", stderr: "" };
      },
    });

    await expect(
      provider.installation?.inspect?.({
        launch: {
          resolved: true,
          command: "/custom/node",
          args: ["/custom/zcode.cjs", "app-server", "--stdio"],
          env: { PATH: "/custom/bin", ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/custom/provider.json" },
        },
        signal,
      }),
    ).resolves.toEqual({ status: "installed", version: "0.18.3" });
  });

  it("reports an unresolved CLI as not installed", async () => {
    const provider = createZCodeProvider({
      async runVersionCommand() {
        throw new Error("An unresolved CLI cannot be probed");
      },
    });

    await expect(
      provider.installation?.inspect?.({
        launch: { resolved: false, command: "zcode", args: [], env: {} },
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ status: "not_installed" });
  });

  it("shares one catalogue key across targets for the same launch", async () => {
    const provider = createZCodeProvider();
    const launch = {
      command: "/custom/node",
      args: ["/custom/zcode.cjs", "app-server", "--stdio"],
      env: { PATH: "/custom/bin", ZCODE_CREDENTIAL_SECRET: "secret-a" },
    };
    const reorderedLaunch = {
      ...launch,
      env: { ZCODE_CREDENTIAL_SECRET: "secret-a", PATH: "/custom/bin" },
    };

    const globalKey = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    const workspaceKey = await provider.getCatalogCacheKey?.({
      scope: "workspace",
      cwd: "/repo",
      force: true,
      launch: reorderedLaunch,
    });
    const otherSecretKey = await provider.getCatalogCacheKey?.({
      scope: "global",
      launch: { ...launch, env: { ...launch.env, ZCODE_CREDENTIAL_SECRET: "secret-b" } },
    });

    expect(globalKey).toMatch(/^[0-9a-f]{64}$/);
    expect(workspaceKey).toBe(globalKey);
    expect(otherSecretKey).not.toBe(globalKey);
    expect(globalKey).not.toContain("secret-a");
  });

  it("keeps target-specific catalogue caching without a launch", async () => {
    const provider = createZCodeProvider();

    await expect(provider.getCatalogCacheKey?.({ scope: "global" })).resolves.toBeUndefined();
  });

  it("uses the current revision for discovery on a connection with an older runtime", async () => {
    const { transport } = createFakeZCodeTransport();
    const launch = { command: "/fixture/zcode", args: [], env: {} };
    const oldPath = "/fixture/bundled.json";
    const newPath = "/fixture/cache.json";
    let selection = { path: oldPath, revision: 47 };
    const provider = createZCodeProvider({
      selectBuiltinConfig: () => selection,
      createTransport(runtimeLaunch) {
        expect(runtimeLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(oldPath);
        return transport;
      },
      async prepareTransport(_transport, runtimeLaunch) {
        expect(runtimeLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(oldPath);
      },
      resolveCatalog(catalogLaunch) {
        expect(catalogLaunch.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(newPath);
        return { models: [], modes: [] };
      },
    });
    const oldKey = await provider.getCatalogCacheKey?.({ scope: "global", launch });
    const connection = await provider.connect({ versions: [1], capabilities: [], launch });
    try {
      selection = { path: oldPath, revision: 50 };
      const newRevisionKey = await provider.getCatalogCacheKey?.({ scope: "global", launch });
      expect(newRevisionKey).not.toBe(oldKey);
      selection = { path: newPath, revision: 50 };
      expect(await provider.getCatalogCacheKey?.({ scope: "global", launch })).not.toBe(
        newRevisionKey,
      );
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      await connection.send({ type: "catalog", requestId: "refreshed" });
      await flushMicrotasks();
      expect(events).toEqual([
        { type: "catalog", requestId: "refreshed", catalog: { models: [], modes: [] } },
        { type: "request.completed", requestId: "refreshed" },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("rejects connect when protocol version 1 is not offered", async () => {
    const provider = createZCodeProvider();

    await expect(
      provider.connect({
        versions: [2],
        capabilities: ["prompt.message"],
        launch: {
          command: DEFAULT_ZCODE_COMMAND[0],
          args: DEFAULT_ZCODE_COMMAND.slice(1),
          env: {},
        },
      }),
    ).rejects.toThrow(UnsupportedProviderProtocolError);
  });

  it("lists matching ZCode sessions in activity order with reusable persistence", async () => {
    const topic = "sessions-index/" + DEFAULT_SESSION_CONFIG.cwd;
    const activity = 1_700_000_000_000;
    const fake = createFakeZCodeTransport({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "initial",
        logicalFrameOrdinal: 1,
        topic,
        subscriptionId: "sub-1",
        frame: {
          topic,
          subscriptionId: "sub-1",
          payload: {
            kind: "snapshot",
            snapshot: {
              protocolVersion: 1,
              workspaceId: DEFAULT_SESSION_CONFIG.cwd,
              sessions: [
                { sessionId: "older", title: "Fix older", lastActivityAt: activity - 1 },
                { sessionId: "matching", title: "Fix listing", lastActivityAt: activity },
                { sessionId: "other", title: "Other", lastActivityAt: activity + 1 },
              ],
            },
          },
        },
      },
    });
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "sessions",
      requestId: "list",
      cwd: DEFAULT_SESSION_CONFIG.cwd,
      query: " FIX ",
      limit: 1,
    });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "sessions",
        requestId: "list",
        sessions: [
          {
            persistence: {
              version: 1,
              data: { zcodeSessionId: "matching", workspacePath: DEFAULT_SESSION_CONFIG.cwd },
            },
            cwd: DEFAULT_SESSION_CONFIG.cwd,
            title: "Fix listing",
            updatedAt: "2023-11-14T22:13:20.000Z",
          },
        ],
      },
      { type: "request.completed", requestId: "list" },
    ]);
    expect(fake.calls.map((call) => call.method)).toEqual([
      "v4/conversation/subscribe",
      "v4/conversation/unsubscribe",
    ]);

    await connection.close();
  });

  it.each([
    {
      args: "  ship the feature  ",
      objective: "ship the feature",
      ack: { status: "accepted" },
      result: { type: "turn", turnId: "goal-1" },
    },
    {
      args: "replace ship the fix",
      objective: "ship the fix",
      ack: { status: "accepted", result: { type: "inputAccepted", delivery: "queue" } },
      result: { type: "turn", turnId: "goal-1" },
    },
    {
      args: "ship the fix",
      objective: "ship the fix",
      ack: {
        status: "rejected",
        reasonCode: "guard.planGoalMutuallyExclusive",
        message: "Plan is active",
      },
      result: {
        type: "failed",
        error: { code: "guard.planGoalMutuallyExclusive", message: "Plan is active" },
      },
    },
    ...["", "replace"].map((args) => ({
      args,
      objective: "",
      ack: { status: "accepted" },
      result: { type: "failed", error: { message: "Usage: /goal [replace] <objective>" } },
    })),
  ])("routes /goal [$args]", async ({ args, objective, ack, result }) => {
    const fake = createFakeZCodeTransport();
    fake.setPromptAck(ack);
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    const callsBeforePrompt = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "goal-1",
        delivery: "auto",
        input: { type: "command", name: "goal", arguments: args },
      },
    });
    await flushMicrotasks();

    expect(fake.calls.slice(callsBeforePrompt)).toMatchObject(
      [objective].filter(Boolean).map((text) => ({
        method: "v4/command",
        params: {
          commandId: "goal-1",
          type: "sendGoalCommand",
          payload: { text, displayText: `/goal ${args.trim()}`, planEnabled: false },
        },
      })),
    );
    expect(events.at(-1)).toEqual({
      type: "session.prompt_result",
      sessionId: "paseo-1",
      clientMessageId: "goal-1",
      result,
    });
  });

  it.each([
    {
      action: "pause",
      status: "active",
      requests: [{ type: "pauseGoal", payload: {}, baseRevision: 2, baseLogEpoch: "epoch-1" }],
      notices: [],
      result: { type: "completed" },
    },
    {
      action: "resume",
      status: "paused",
      requests: [{ type: "resumeGoal", payload: {}, baseRevision: 2, baseLogEpoch: "epoch-1" }],
      notices: [],
      result: { type: "turn", turnId: "goal-control" },
    },
    {
      action: "show",
      status: "paused",
      requests: [],
      notices: [{ title: "Goal (paused)", description: "Ship the fix" }],
      result: { type: "completed" },
    },
    {
      action: "clear",
      status: "paused",
      requests: [],
      notices: [],
      result: { type: "failed", error: { message: "Clearing goals is not supported by ZCode V4" } },
    },
  ])("handles /goal $action", async ({ action, status, requests, notices, result }) => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: { revision: 2, goal: { objective: "Ship the fix", status } },
      }),
    );
    const callsBeforePrompt = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "goal-control",
        delivery: "auto",
        input: { type: "command", name: "goal", arguments: action },
      },
    });
    await flushMicrotasks();

    expect(fake.calls.slice(callsBeforePrompt)).toMatchObject(
      requests.map((params) => ({
        method: "v4/command",
        params: { commandId: "goal-control", ...params },
      })),
    );
    expect(
      events.filter((event) => event.type === "session.notice").map((event) => event.notice),
    ).toMatchObject(notices);
    expect(events.at(-1)).toEqual({
      type: "session.prompt_result",
      sessionId: "paseo-1",
      clientMessageId: "goal-control",
      result,
    });
  });

  it("streams running background work and cancels it in its owning session", async () => {
    const { fake, connection, backgroundWork } = await openConfiguredSession({
      ...DEFAULT_SESSION_CONFIG,
      env: { PASEO_AGENT_ID: "agent-1" },
    });
    const snapshots: unknown[] = [];
    const stop = backgroundWork.watch("agent-1", (items) => snapshots.push(items));
    const work = {
      workId: "work-1",
      kind: "bash",
      title: "Wait for output",
      startedAt: 1000,
      cancellable: true,
    };
    fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: { backgroundWorks: [{ ...work, status: "running" }] },
      }),
    );
    expect(snapshots).toEqual([[], [{ ...work, status: "running" }]]);
    fake.setCancelAck({
      status: "failed",
      reasonCode: "fault.command.backgroundWorkCancelRejected.not_running",
    });
    await expect(backgroundWork.cancel("agent-1", work.workId)).rejects.toThrow(
      "fault.command.backgroundWorkCancelRejected.not_running",
    );
    fake.setCancelAck({ status: "accepted" });
    await backgroundWork.cancel("agent-1", work.workId);
    expect(fake.calls.at(-1)).toMatchObject({
      method: "v4/command",
      params: {
        sessionId: "zcode-sess-1",
        type: "cancelBackgroundWork",
        payload: { workId: "work-1" },
      },
    });
    fake.emitNotification(
      settingsFrame(3, {
        op: "state.updated",
        patch: { backgroundWorks: [{ ...work, status: "resultPending" }] },
      }),
    );
    expect(snapshots.at(-1)).toEqual([]);
    await expect(backgroundWork.cancel("agent-1", work.workId)).rejects.toThrow("running");
    fake.emitNotification(
      settingsFrame(4, {
        op: "state.updated",
        patch: { backgroundWorks: [{ ...work, status: "running" }] },
      }),
    );
    await connection.close();
    expect(snapshots.at(-1)).toEqual([]);
    stop();
  });

  it.each([
    { work: "nothing", patch: {}, canStop: true },
    {
      work: "an active compaction",
      patch: { control: { phase: "completedSuccess", activeWorks: [{ kind: "compact" }] } },
      canStop: false,
    },
    {
      work: "a running background command",
      patch: {
        backgroundWorks: [
          { workId: "w-1", kind: "bash", title: "Wait", startedAt: 1000, status: "running" },
        ],
      },
      canStop: false,
    },
    {
      work: "a delivered background result",
      patch: {
        backgroundWorks: [
          { workId: "w-1", kind: "bash", title: "Wait", startedAt: 1000, status: "resultPending" },
        ],
      },
      canStop: true,
    },
    {
      work: "a held queue",
      patch: { queue: { items: [{ queueItemId: "q-1" }], autoDrain: false } },
      canStop: false,
    },
    {
      work: "a pending command",
      patch: { pendingCommands: [{ commandId: "cmd-2" }] },
      canStop: false,
    },
    {
      work: "an active goal",
      patch: { goal: { objective: "Ship", status: "active" } },
      canStop: false,
    },
    {
      work: "a verifying goal",
      patch: { goal: { objective: "Ship", status: "verifying" } },
      canStop: false,
    },
    {
      work: "a paused goal",
      patch: { goal: { objective: "Ship", status: "paused" } },
      canStop: true,
    },
  ])("answers whether the runtime can stop with $work", async ({ patch, canStop }) => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.emitNotification(settingsFrame(2, { op: "state.updated", patch }));

    await connection.send({
      type: "session.can_stop_runtime",
      requestId: "can-stop",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();

    expect(events.at(-1)).toEqual({
      type: "session.can_stop_runtime",
      requestId: "can-stop",
      sessionId: "paseo-1",
      canStop,
    });
    await connection.close();
  });

  it("publishes ZCode commands and skills and sends native skill mentions", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls.find(({ method }) => method === "workspace/readPresentation")).toEqual({
      method: "workspace/readPresentation",
      params: { workspace: { workspacePath: "/tmp/workspace", workspaceKey: "/tmp/workspace" } },
    });
    expect(events.find(({ type }) => type === "session.commands")).toEqual({
      type: "session.commands",
      sessionId: "paseo-1",
      commands: [
        { name: "compact", description: "Compact context" },
        { name: "init", description: "Initialize workspace", argumentHint: "[notes]" },
        { name: "skill:review", description: "Review changes", kind: "skill" },
      ],
    });
    expect(events.at(-2)?.type).toBe("session.ready");

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "slash-1",
        delivery: "auto",
        input: { type: "command", name: "init", arguments: "notes" },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.at(-1)?.params).toMatchObject({
      type: "sendText",
      payload: {
        text: "/init notes",
        toolDisallowlist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
      },
    });

    for (const { input, text } of [
      {
        input: { type: "command" as const, name: "skill:review", arguments: "notes" },
        text: "[$review](</workspace/review (local)/SKILL.md>) notes",
      },
      {
        input: {
          type: "message" as const,
          content: [{ type: "text" as const, text: "Use /skill:review here" }],
        },
        text: "Use [$review](</workspace/review (local)/SKILL.md>) here",
      },
    ]) {
      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-1",
        prompt: { clientMessageId: "mention-" + text, delivery: "auto", input },
      });
      await flushMicrotasks();
      expect(fake.calls.at(-1)?.params).toMatchObject({ type: "sendText", payload: { text } });
    }

    events.length = 0;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "slash-compact-1",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "" },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.at(-1)?.params).toMatchObject({
      commandId: "slash-compact-1",
      type: "compact",
      payload: {},
    });
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "slash-compact-1",
        result: { type: "turn", turnId: "slash-compact-1" },
      },
    ]);

    events.length = 0;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "slash-compact-2",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "keep errors" },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.at(-1)?.params).toMatchObject({
      commandId: "slash-compact-2",
      type: "compact",
      payload: {},
    });
    expect(events).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-compact-instructions",
          severity: "warning",
          title: "Compaction instructions are not supported by ZCode V4",
          description: "Running /compact without custom instructions.",
        },
      },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "slash-compact-2",
        result: { type: "turn", turnId: "slash-compact-2" },
      },
    ]);
    await connection.close();
  });

  function snapshotFrame(seq: number, phase: string, turnState: string, commandId = "img-1") {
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

  function settingsFrame(seq: number, ...deltas: unknown[]): ZCodeNotification {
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

  async function openConfiguredSession(config: ProviderSessionConfig, resume = false) {
    const fake = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const backgroundWork = createBackgroundWork();
    const provider = createZCodeProvider({
      backgroundWork,
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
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
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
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

  it("resumes a ZCode queue once after the interrupted turn ends", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.emitNotification(snapshotFrame(2, "running", "running", "active-1"));
    fake.setPromptAck({
      status: "accepted",
      commandId: "queued-1",
      result: { type: "inputAccepted", delivery: "queue", inputId: "queued-1" },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "queued-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Queued message" }] },
      },
    });
    await flushMicrotasks();
    const callsBeforeStop = fake.calls.length;

    await connection.send({
      type: "session.interrupt",
      requestId: "stop",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();
    expect(fake.calls.slice(callsBeforeStop).map(({ params }) => params)).toMatchObject([
      { type: "stop" },
    ]);

    const queue = { items: [{ inputId: "queued-1" }], autoDrain: false, pauseReason: "stopped" };
    const patch = { control: { phase: "completedInterrupted" }, queue, revision: 3 };
    fake.emitNotification(settingsFrame(3, { op: "state.updated", patch }));
    fake.emitNotification(settingsFrame(4, { op: "state.updated", patch: { queue } }));
    await flushMicrotasks();

    expect(fake.calls.slice(callsBeforeStop).map(({ params }) => params)).toMatchObject([
      { type: "stop" },
      {
        type: "setAutoDrain",
        baseRevision: 3,
        baseLogEpoch: "epoch-1",
        payload: { autoDrain: true },
      },
    ]);
    fake.emitNotification(snapshotFrame(5, "running", "running", "queued-1"));
    fake.emitNotification(snapshotFrame(6, "completedSuccess", "completed", "queued-1"));
    expect(
      events.filter(
        (event) => event.type === "session.turn" || event.type === "session.prompt_result",
      ),
    ).toEqual([
      { type: "session.turn", sessionId: "paseo-1", turnId: "active-1", state: "started" },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "queued-1",
        result: { type: "turn", turnId: "queued-1" },
      },
      { type: "session.turn", sessionId: "paseo-1", turnId: "active-1", state: "canceled" },
      { type: "session.turn", sessionId: "paseo-1", turnId: "queued-1", state: "started" },
      { type: "session.turn", sessionId: "paseo-1", turnId: "queued-1", state: "completed" },
    ]);
  });

  it.each([
    { origin: "backgroundResult", items: [{ inputId: "queued-1" }], autoDrain: true, resume: true },
    { origin: "backgroundResult", items: [], autoDrain: true, resume: false },
    {
      origin: "backgroundResult",
      items: [{ inputId: "queued-1" }],
      autoDrain: false,
      resume: false,
    },
    { origin: "userInput", items: [{ inputId: "queued-1" }], autoDrain: true, resume: false },
  ])(
    "reevaluates automatic queue draining after $origin (resume=$resume)",
    async ({ origin, items, autoDrain, resume }) => {
      const { fake, connection } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
      const callCount = fake.calls.length;
      const queue = { items, autoDrain };
      const running = { phase: "running" };
      const finished = { phase: "completedSuccess" };
      const first = { rowId: 1, kind: "turnHeader", origin };
      const second = {
        rowId: 2,
        kind: "turnHeader",
        origin,
        originMeta: { backgroundSource: "bash", workId: "work-2", title: "Second · Third" },
      };
      fake.emitNotification(
        settingsFrame(
          2,
          { op: "row.appended", row: { ...first, state: "running" } },
          { op: "state.updated", patch: { control: running, revision: 2 } },
        ),
      );
      fake.emitNotification(
        settingsFrame(
          3,
          { op: "row.upserted", row: { ...first, state: "completedSuccess" } },
          { op: "state.updated", patch: { control: finished, queue, revision: 3 } },
          { op: "row.appended", row: { ...second, state: "running" } },
          { op: "state.updated", patch: { control: running, revision: 4 } },
        ),
      );
      expect(fake.calls.slice(callCount)).toEqual([]);

      const completion = settingsFrame(
        4,
        { op: "row.upserted", row: { ...second, state: "completedSuccess" } },
        { op: "state.updated", patch: { control: finished, revision: 5 } },
      );
      fake.emitNotification(completion);
      fake.emitNotification(completion);
      fake.emitNotification(
        settingsFrame(5, { op: "state.updated", patch: { queue, revision: 6 } }),
      );
      await flushMicrotasks();

      expect(fake.calls.slice(callCount).map(({ params }) => params)).toMatchObject(
        resume
          ? [
              {
                type: "setAutoDrain",
                baseRevision: 5,
                baseLogEpoch: "epoch-1",
                payload: { autoDrain: true },
              },
            ]
          : [],
      );
      await connection.close();
    },
  );

  it.each([false, true])(
    "applies an initial title once and preserves resumed titles (resume=%s)",
    async (resume) => {
      const { fake, connection } = await openConfiguredSession(
        {
          ...DEFAULT_SESSION_CONFIG,
          title: "Paseo title",
        },
        resume,
      );
      const renameCalls = () =>
        fake.calls.filter(
          ({ params }) =>
            typeof params === "object" &&
            params !== null &&
            "type" in params &&
            params.type === "renameSession",
        );
      expect(renameCalls()).toEqual([]);
      fake.emitNotification(
        settingsFrame(2, {
          op: "row.appended",
          row: { kind: "userInput", rowId: 1, text: "Hello", origin: "realUser" },
        }),
      );
      fake.emitNotification(
        settingsFrame(3, {
          op: "row.appended",
          row: { kind: "userInput", rowId: 2, text: "Again", origin: "realUser" },
        }),
      );
      await flushMicrotasks();
      expect(renameCalls()).toEqual(
        resume
          ? []
          : [
              {
                method: "v4/command",
                params: expect.objectContaining({
                  sessionId: "zcode-sess-1",
                  type: "renameSession",
                  payload: { title: "Paseo title" },
                }),
              },
            ],
      );
      await connection.close();
    },
  );

  it.each([
    ["probe.server", "read.status", "accepted", true, false],
    ["probe.server", "read.status", "rejected", true, true],
    ["probe_server", "read.status", "accepted", false, true],
    ["probe.server", "read_status", "accepted", false, true],
    [undefined, undefined, "accepted", false, true],
  ])(
    "matches MCP preapproval against the original names (%s, %s, %s)",
    async (server, tool, status, preapproved, showPermission) => {
      const { fake, connection, events } = await openConfiguredSession({
        ...DEFAULT_SESSION_CONFIG,
        toolPolicy: { preapproved: [{ kind: "mcp", server: "probe.server", tool: "read.status" }] },
      });
      expect(connection.capabilities).toContain("permission.tool_policy");
      fake.setPermissionAck({ status });
      const toolName = "mcp__probe_server__read_status";
      const interaction = {
        interactionId: "perm-1",
        kind: "permission",
        payload: {
          kind: "permission",
          toolCallId: "call-1",
          toolName,
          summary: "Approve the MCP call",
          options: [
            { optionId: "allowAlways", label: "Always" },
            { optionId: "allowOnce", label: "Once" },
          ],
        },
      };
      fake.emitNotification(
        settingsFrame(
          2,
          {
            op: "row.upserted",
            row: {
              kind: "toolCall",
              rowId: 1,
              toolCallId: "call-1",
              toolName,
              status: "pendingApproval",
              approvalInteractionId: "perm-1",
              display:
                server === undefined
                  ? undefined
                  : { kind: "mcp_tool", serverName: server, toolName: tool },
            },
          },
          { op: "state.updated", patch: { pendingInteractions: [interaction] } },
        ),
      );
      fake.emitNotification(
        settingsFrame(3, { op: "state.updated", patch: { pendingInteractions: [interaction] } }),
      );
      await flushMicrotasks();
      fake.emitNotification(
        settingsFrame(4, { op: "state.updated", patch: { pendingInteractions: [] } }),
      );
      expect(
        fake.calls.filter(
          ({ params }) =>
            typeof params === "object" &&
            params !== null &&
            "type" in params &&
            params.type === "resolveInteraction",
        ),
      ).toEqual(
        preapproved
          ? [
              {
                method: "v4/command",
                params: expect.objectContaining({
                  sessionId: "zcode-sess-1",
                  type: "resolveInteraction",
                  payload: {
                    interactionId: "perm-1",
                    answer: { action: "accept", optionId: "allowOnce" },
                  },
                }),
              },
            ]
          : [],
      );
      expect(
        events
          .filter(
            ({ type }) => type === "session.permission" || type === "session.permission_resolved",
          )
          .map(({ type }) => type),
      ).toEqual(showPermission ? ["session.permission", "session.permission_resolved"] : []);
      await connection.close();
    },
  );

  async function openImageSession() {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.image", "prompt.steer"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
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

  const IMAGE_PROMPT = {
    type: "session.prompt",
    sessionId: "paseo-1",
    prompt: {
      clientMessageId: "img-1",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          {
            type: "uploaded_file",
            id: "up-1",
            fileName: "notes.pdf",
            mimeType: "application/pdf",
            size: 42,
            path: "/uploads/notes.pdf",
          },
        ],
      },
    },
  } satisfies ProviderInput;

  it("uploads an inline image in chunks and sends its ref alongside an uploaded file", async () => {
    const { fake, connection } = await openImageSession();
    const data = Buffer.alloc(512 * 1024 + 1, 42);
    const content = IMAGE_PROMPT.prompt.input.content;
    const callCount = fake.calls.length;

    await connection.send({
      ...IMAGE_PROMPT,
      prompt: {
        ...IMAGE_PROMPT.prompt,
        input: {
          type: "message",
          content: [
            content[0],
            { type: "image", data: data.toString("base64"), mimeType: "image/png" },
            content[2],
          ],
        },
      },
    });
    await flushMicrotasks();

    const subscription = fake.calls.find(({ method }) => method === "v4/conversation/subscribe");
    const { connectionId } = z.object({ connectionId: z.string() }).parse(subscription?.params);
    const { uploadId } = z.object({ uploadId: z.uuid() }).parse(fake.calls[callCount]?.params);
    const upload = { connectionId, uploadId, sessionId: "zcode-sess-1" };
    expect(fake.calls.slice(callCount)).toEqual([
      {
        method: "v4/attachment/begin",
        params: {
          ...upload,
          fileName: "image.png",
          mime: "image/png",
          totalBytes: data.length,
          totalChunks: 2,
          checksum: `sha256:${createHash("sha256").update(data).digest("hex")}`,
        },
      },
      {
        method: "v4/attachment/chunk",
        params: {
          ...upload,
          chunkIndex: 0,
          dataBase64: data.subarray(0, -1).toString("base64"),
        },
      },
      {
        method: "v4/attachment/chunk",
        params: {
          ...upload,
          chunkIndex: 1,
          dataBase64: "Kg==",
        },
      },
      { method: "v4/attachment/commit", params: upload },
      {
        method: "v4/command",
        params: expect.objectContaining({
          type: "sendText",
          payload: {
            text: "What is this?",
            mode: "build",
            planEnabled: false,
            toolDisallowlist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
            attachments: [
              {
                ref: "zcode-artifact://attachment/image-1",
                fileName: "image.png",
                mime: "image/png",
                bytes: data.length,
              },
              {
                ref: "/uploads/notes.pdf",
                fileName: "notes.pdf",
                mime: "application/pdf",
                bytes: 42,
              },
            ],
          },
        }),
      },
    ]);
    await connection.close();
  });

  it.each(["accepted", "duplicate"])("returns the active turn for a %s guide", async (status) => {
    const { fake, connection } = await openImageSession();
    expect(connection.capabilities).toEqual(["prompt.message", "prompt.image", "prompt.steer"]);
    fake.emitNotification(snapshotFrame(1, "running", "running", "active-1"));
    fake.setPromptAck({ status, commandId: "guide-1" });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "guide-1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Keep going" }] },
      },
    });
    await flushMicrotasks();

    expect(fake.calls.at(-1)?.params).toMatchObject({
      commandId: "guide-1",
      type: "sendText",
      payload: { text: "Keep going", requestedDelivery: "guide" },
    });
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "guide-1",
        result: { type: "steer", turnId: "active-1" },
      },
    ]);
    await connection.close();
  });

  it("declines steer without an active turn before uploading attachments", async () => {
    const { fake, connection } = await openImageSession();
    const callCount = fake.calls.length;
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      ...IMAGE_PROMPT,
      prompt: { ...IMAGE_PROMPT.prompt, delivery: "steer" },
    });
    await flushMicrotasks();

    expect(fake.calls).toHaveLength(callCount);
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "img-1",
        result: { type: "failed", error: { message: "No active ZCode turn to steer" } },
      },
    ]);
    await connection.close();
  });

  it("sends the committed image ref when ZCode queues a steer", async () => {
    const { fake, connection } = await openImageSession();
    fake.emitNotification(snapshotFrame(1, "running", "running", "active-1"));
    fake.setPromptAck({
      status: "accepted",
      commandId: "img-1",
      result: { type: "inputAccepted", delivery: "queue", inputId: "img-1" },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      ...IMAGE_PROMPT,
      prompt: { ...IMAGE_PROMPT.prompt, delivery: "steer" },
    });
    await flushMicrotasks();

    expect(fake.calls.at(-1)?.params).toMatchObject({
      commandId: "img-1",
      type: "sendText",
      payload: {
        requestedDelivery: "guide",
        attachments: [
          {
            ref: "zcode-artifact://attachment/image-1",
            fileName: "image.png",
            mime: "image/png",
            bytes: 5,
          },
          { ref: "/uploads/notes.pdf", fileName: "notes.pdf", mime: "application/pdf", bytes: 42 },
        ],
      },
    });
    expect(events).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "guide.attachmentsUnsupported",
          severity: "warning",
          title: "ZCode queued the message with attachments",
          description: "ZCode will process it in a separate turn.",
        },
      },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "img-1",
        result: { type: "steer", turnId: "active-1" },
      },
    ]);

    await connection.close();
  });

  it("reports confirmed queue loss once when a ZCode session reopens", async () => {
    const ids = new Set<string>();
    const warnings: string[] = [];
    let fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: [] }),
      queuedInputs: () => ({
        async list() {
          return [...ids];
        },
        async record(id: string) {
          ids.add(id);
        },
        async remove(id: string) {
          ids.delete(id);
        },
        async warn(id: string) {
          warnings.push(id);
        },
      }),
    });
    const connect = () =>
      provider.connect({
        versions: [1],
        capabilities: ["prompt.message", "session.persistence"],
        launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
      });
    const open: Extract<ProviderInput, { type: "session.open" }> = {
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: {
        ...DEFAULT_SESSION_CONFIG,
        env: { PASEO_AGENT_ID: "agent-1" },
      },
      history: "skip",
    };
    const connection = await connect();
    await connection.send(open);
    await flushMicrotasks();
    fake.setPromptAck({ status: "accepted", result: { type: "inputAccepted", delivery: "queue" } });
    for (const id of ["live", "promoted", "discarded", "cancelled", "unknown"]) {
      await connection.send({
        type: "session.prompt",
        sessionId: open.sessionId,
        prompt: {
          clientMessageId: id,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "queued input" }] },
        },
      });
      await flushMicrotasks();
    }
    expect([...ids]).toEqual(["live", "promoted", "discarded", "cancelled", "unknown"]);
    fake.emitNotification(snapshotFrame(1, "running", "running", "live"));
    await flushMicrotasks();
    expect([...ids]).toEqual(["promoted", "discarded", "cancelled", "unknown"]);
    expect(warnings).toEqual([]);
    await connection.close();

    fake = createFakeZCodeTransport();
    const key = (commandId: string) => ({ sessionId: "zcode-sess-1", commandId });
    fake.setCommandQuery({
      results: [
        { key: key("promoted"), result: "unknown", turn: { turnId: "turn-1" } },
        {
          key: key("discarded"),
          result: {
            commandId: "discarded",
            status: "failed",
            reasonCode: "fault.command.inputDiscardedOnRestart",
            result: { type: "inputDisposition", delivery: "queue" },
          },
        },
        {
          key: key("cancelled"),
          result: {
            commandId: "cancelled",
            status: "failed",
            reasonCode: "fault.command.inputCancelled",
          },
        },
        { key: key("unknown"), result: "unknown" },
      ],
    });
    const resumed = await connect();
    await resumed.send({
      ...open,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-sess-1" } },
    });
    await flushMicrotasks();

    expect(fake.calls.filter(({ method }) => method === "v4/commands/query")).toEqual([
      {
        method: "v4/commands/query",
        params: { commands: ["promoted", "discarded", "cancelled", "unknown"].map(key) },
      },
    ]);
    expect(fake.calls.filter(({ method }) => method === "v4/command")).toEqual([]);
    expect(warnings).toEqual(["discarded"]);
    expect([...ids]).toEqual(["unknown"]);
    await resumed.close();
  });

  it("renders text-based attachments into sendText payload text", async () => {
    const { fake, connection } = await openImageSession();

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "att-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Please address these." },
            {
              type: "forge_change_request",
              mimeType: "application/paseo-forge-change-request",
              forge: "gitlab",
              number: 12,
              title: "Fix retry",
              url: "https://gitlab.com/org/repo/-/merge_requests/12",
              baseRefName: "main",
              headRefName: "fix/retry",
            },
            {
              type: "github_issue",
              mimeType: "application/github-issue",
              number: 34,
              title: "Retry hangs",
              url: "https://github.com/org/repo/issues/34",
            },
            {
              type: "review",
              mimeType: "application/paseo-review",
              cwd: "/tmp/repo",
              mode: "uncommitted",
              comments: [
                {
                  filePath: "src/retry.ts",
                  side: "new",
                  lineNumber: 10,
                  body: "Handle timeout here.",
                  context: {
                    hunkHeader: "@@ -9,2 +9,2 @@",
                    targetLine: {
                      oldLineNumber: null,
                      newLineNumber: 10,
                      type: "add",
                      content: "await retry();",
                    },
                    lines: [
                      {
                        oldLineNumber: null,
                        newLineNumber: 10,
                        type: "add",
                        content: "await retry();",
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    });
    await flushMicrotasks();

    expect(fake.calls.at(-1)?.params).toEqual({
      clientId: expect.any(String),
      issuedAt: expect.any(Number),
      sessionId: "zcode-sess-1",
      type: "sendText",
      commandId: "att-1",
      payload: {
        toolDisallowlist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
        text: [
          "Please address these.",
          [
            "GitLab MR !12: Fix retry",
            "https://gitlab.com/org/repo/-/merge_requests/12",
            "Base: main",
            "Head: fix/retry",
          ].join("\n"),
          ["GitHub Issue #34: Retry hangs", "https://github.com/org/repo/issues/34"].join("\n"),
          [
            "Paseo review attachment (uncommitted)",
            "CWD: /tmp/repo",
            "",
            "Comment 1: src/retry.ts:new:10",
            "Handle timeout here.",
            "@@ -9,2 +9,2 @@",
            ">  - 10 +await retry();",
          ].join("\n"),
        ].join("\n\n"),
        mode: "build",
        planEnabled: false,
      },
    });
    await connection.close();
  });

  it("aborts a failed image upload and reports the original error without sending a prompt", async () => {
    const { fake, connection } = await openImageSession();
    fake.setBeforeAttachmentChunk(async () => {
      throw new Error("upload rejected");
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const callCount = fake.calls.length;

    await connection.send(IMAGE_PROMPT);
    await flushMicrotasks();

    expect(fake.calls.slice(callCount).map(({ method }) => method)).toEqual([
      "v4/attachment/begin",
      "v4/attachment/chunk",
      "v4/attachment/abort",
    ]);
    expect(fake.calls.at(-1)?.params).toEqual({
      connectionId: expect.stringMatching(/^paseo-conn-/),
      uploadId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sessionId: "zcode-sess-1",
    });
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "img-1",
        result: { type: "failed", error: { message: "upload rejected" } },
      },
    ]);
    await connection.close();
  });

  it("aborts the upload without committing or sending the prompt when the session closes", async () => {
    const { fake, connection } = await openImageSession();
    const chunk = Promise.withResolvers<void>();
    fake.setBeforeAttachmentChunk(() => chunk.promise);
    const callCount = fake.calls.length;

    await connection.send(IMAGE_PROMPT);
    await flushMicrotasks();
    await connection.send({ type: "session.close", sessionId: "paseo-1", requestId: "close" });
    await flushMicrotasks();
    chunk.resolve();
    await flushMicrotasks();

    expect(fake.calls.slice(callCount).map(({ method }) => method)).toEqual([
      "v4/attachment/begin",
      "v4/attachment/chunk",
      "v4/conversation/unsubscribe",
      "v4/attachment/abort",
    ]);
    await connection.close();
  });

  it("aborts an image upload when the prompt is interrupted", async () => {
    const { fake, connection } = await openImageSession();
    const chunk = Promise.withResolvers<void>();
    fake.setBeforeAttachmentChunk(() => chunk.promise);
    const callCount = fake.calls.length;
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send(IMAGE_PROMPT);
    await flushMicrotasks();
    await connection.send({ type: "session.interrupt", sessionId: "paseo-1", requestId: "stop" });
    await flushMicrotasks();
    chunk.resolve();
    await flushMicrotasks();

    expect(fake.calls.slice(callCount).map(({ method }) => method)).toEqual([
      "v4/attachment/begin",
      "v4/attachment/chunk",
      "v4/command",
      "v4/attachment/abort",
    ]);
    expect(fake.calls[callCount + 2]?.params).toMatchObject({ type: "stop" });
    expect(events).toEqual([
      { type: "request.completed", requestId: "stop" },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "img-1",
        result: { type: "failed", error: { message: "ZCode prompt was interrupted" } },
      },
    ]);
    await connection.close();
  });

  it("opens a fresh V4 session, streams deltas, handles interrupt, and closes cleanly", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({
        models: [
          {
            id: "GLM-5.3-Flash",
            label: "GLM-5.3-Flash",
            isDefault: true,
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max" },
            ],
            defaultThinkingOptionId: "high",
            metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
          },
        ],
        modes: [
          { id: "plan", label: "Plan" },
          { id: "build", label: "Build" },
          { id: "yolo", label: "Yolo", isUnattended: true },
        ],
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
          { id: "max", label: "Max" },
        ],
        defaultModel: "GLM-5.3-Flash",
        defaultMode: "build",
        defaultThinkingOption: "high",
      }),
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });

    await connection.send({
      type: "session.open",
      requestId: "req-open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "session.opened",
        requestId: "req-open",
        sessionId: "paseo-1",
        capabilities: ["prompt.message", "session.persistence"],
        restoration: "core",
        persistence: {
          version: 1,
          data: { zcodeSessionId: "zcode-sess-1", workspacePath: "/tmp/workspace" },
        },
        cwd: "/tmp/workspace",
      },
      {
        type: "session.config",
        sessionId: "paseo-1",
        config: {
          model: "GLM-5.3-Flash",
          mode: "build",
          thinkingOption: "high",
          models: [
            {
              id: "GLM-5.3-Flash",
              label: "GLM-5.3-Flash",
              isDefault: true,
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
                { id: "max", label: "Max" },
              ],
              defaultThinkingOptionId: "high",
              metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
            },
          ],
          modes: [
            { id: "plan", label: "Plan" },
            { id: "build", label: "Build" },
            { id: "yolo", label: "Yolo", isUnattended: true },
          ],
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
          controls: [PLAN_MODE_CONTROL],
          providerOptions: { plan_mode: false },
        },
      },
      {
        type: "session.ready",
        requestId: "req-open",
        sessionId: "paseo-1",
      },
      {
        type: "request.completed",
        requestId: "req-open",
      },
    ]);

    events.length = 0;

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "msg-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "text", text: "Hello!" }],
        },
      },
    });
    await flushMicrotasks();

    fake.emitNotification({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "f-1",
        logicalFrameOrdinal: 1,
        topic: "conversation/zcode-sess-1",
        subscriptionId: "sub-1",
        frame: {
          topic: "conversation/zcode-sess-1",
          subscriptionId: "sub-1",
          fromSeq: 0,
          toSeq: 1,
          sentAt: 1_700_000_000_000,
          payload: {
            kind: "snapshot",
            snapshot: {
              protocolVersion: 1,
              sessionId: "zcode-sess-1",
              logEpoch: "epoch-1",
              seq: 1,
              revision: 1,
              control: { phase: "running" },
              pendingInteractions: [],
              rows: {
                window: [
                  { rowId: 0, kind: "turnHeader", sourceCommandId: "msg-1", state: "running" },
                  { rowId: 1, kind: "assistantText", text: "Hi!", state: "streaming" },
                ],
              },
            },
          },
        },
      },
    });

    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "msg-1",
        result: { type: "turn", turnId: "msg-1" },
      },
      {
        type: "session.turn",
        sessionId: "paseo-1",
        turnId: "msg-1",
        state: "started",
      },
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Hi!" },
      },
    ]);

    events.length = 0;
    fake.setPromptAck({
      commandId: "msg-2",
      status: "failed",
      reasonCode: "modelUnavailable",
      message: "Model missing from provider registry",
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "msg-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello again!" }] },
      },
    });
    await flushMicrotasks();
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "msg-2",
        result: {
          type: "failed",
          error: { code: "modelUnavailable", message: "Model missing from provider registry" },
        },
      },
    ]);

    events.length = 0;
    await connection.send({
      type: "session.interrupt",
      requestId: "req-stop",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();

    expect(events).toEqual([{ type: "request.completed", requestId: "req-stop" }]);
    expect(fake.calls.some((call) => call.method === "v4/command")).toBe(true);

    events.length = 0;
    await connection.send({
      type: "session.close",
      requestId: "req-close",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();

    expect(events).toEqual([
      { type: "session.closed", sessionId: "paseo-1" },
      { type: "request.completed", requestId: "req-close" },
    ]);

    await connection.close();
    expect(fake.isClosed()).toBe(true);

    await expect(
      connection.send({
        type: "session.close",
        requestId: "req-after-close",
        sessionId: "paseo-1",
      }),
    ).rejects.toThrow(ProviderConnectionClosedError);
  });

  it("fails the open when a frame buffered while opening is corrupt, and leaves the conversation free to open again", async () => {
    const topic = "conversation/zcode-sess-1";
    const frameNotification = (payload: Record<string, unknown>): ZCodeNotification => ({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "frame-1",
        logicalFrameOrdinal: 1,
        topic,
        subscriptionId: "sub-1",
        frame: {
          topic,
          subscriptionId: "sub-1",
          fromSeq: 0,
          toSeq: 1,
          sentAt: 1_700_000_000_000,
          payload,
        },
      },
    });
    const fake = createFakeZCodeTransport(frameNotification({ kind: "deltbs", deltas: [] }));
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(events.map((event) => event.type)).toEqual([
      "session.opened",
      "session.config",
      "request.failed",
    ]);
    expect(events[2]).toEqual({
      type: "request.failed",
      requestId: "open-1",
      error: {
        message:
          "ZCode conversation frame frame-1 (ordinal 1, initial) does not match the V4 " +
          "conversation frame schema: " +
          "{\"payload\":[\"Invalid discriminator value. Expected 'snapshot' | 'deltas'\"]}",
      },
    });
    expect(fake.calls.map(({ method }) => method)).toEqual([
      "v4/command",
      "v4/conversation/subscribe",
      "v4/conversation/unsubscribe",
    ]);

    fake.setInitialFrame(
      frameNotification({
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          sessionId: "zcode-sess-1",
          logEpoch: "epoch-1",
          seq: 1,
          revision: 1,
          control: { phase: "draft" },
          rows: { window: [] },
        },
      }),
    );
    events.length = 0;
    await connection.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "paseo-2",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();

    expect(events.map((event) => event.type)).toEqual([
      "session.opened",
      "session.config",
      "session.ready",
      "request.completed",
    ]);
    await connection.close();
  });

  it("resynchronizes after a lost frame and continues without replaying rows Paseo already has", async () => {
    const topic = "conversation/zcode-sess-1";
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const fake = createFakeZCodeTransport(
      conversationFrame(topic, "initial", 1, 0, 1, {
        kind: "snapshot",
        snapshot: conversationSnapshot(1, [user]),
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    events.length = 0;

    fake.emitNotification(
      conversationFrame(topic, "online", 2, 1, 2, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: notice }],
      }),
    );
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: {
          id: "zcode-row-2",
          type: "notification",
          level: "info",
          message: "Using zai/GLM-5.3-Flash",
        },
      },
    ]);
    events.length = 0;

    // Frame 3 never arrives, so the next frame does not continue the applied state.
    fake.setRecoveryFrame(
      conversationFrame(topic, "recovery", 5, 0, 5, {
        kind: "snapshot",
        snapshot: conversationSnapshot(5, [
          user,
          notice,
          { rowId: 3, kind: "assistantText", text: "Done" },
        ]),
      }),
    );
    fake.emitNotification(
      conversationFrame(topic, "online", 4, 4, 5, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: { rowId: 3, kind: "assistantText", text: "Done" } }],
      }),
    );
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Done" },
      },
    ]);
    expect(fake.calls.at(-1)).toEqual({
      method: "v4/conversation/resync",
      params: {
        topic,
        connectionId: expect.stringMatching(/^paseo-conn-[0-9a-f-]{36}$/),
        subscriptionId: "sub-1",
        base: null,
        forceSnapshot: true,
      },
    });
    events.length = 0;

    fake.emitNotification(
      conversationFrame(topic, "online", 6, 5, 6, {
        kind: "deltas",
        deltas: [{ op: "row.delta", rowId: 3, path: "text", append: "!" }],
      }),
    );
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Done!" },
      },
    ]);
    await connection.close();
  });

  it("sends the next prompt only after a session that gave up resynchronizing catches up", async () => {
    const topic = "conversation/zcode-sess-1";
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const answer = { rowId: 3, kind: "assistantText", text: "Missed answer" };
    // Passes the wire layer but not the conversation frame schema, like a frame whose bytes changed.
    const corrupt = { kind: "deltbs", deltas: [] };
    const fake = createFakeZCodeTransport(
      conversationFrame(topic, "initial", 1, 0, 1, {
        kind: "snapshot",
        snapshot: conversationSnapshot(1, [user]),
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    fake.emitNotification(
      conversationFrame(topic, "online", 2, 1, 2, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: notice }],
      }),
    );
    events.length = 0;

    // Every resync answers with a corrupt snapshot, until the plugin gives up on them.
    fake.emitNotification(
      conversationFrame(topic, "online", 4, 4, 5, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: answer }],
      }),
    );
    fake.emitNotification(conversationFrame(topic, "recovery", 5, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 6, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 7, 0, 0, corrupt));
    expect(fake.calls.filter((call) => call.method === "v4/conversation/resync")).toHaveLength(3);
    expect(events.map((event) => event.type)).toEqual(["session.notice"]);
    events.length = 0;

    const callsBeforePrompt = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Continue" }] },
      },
    });
    await flushMicrotasks();
    // ZCode would run the prompt, but none of it would reach the timeline until it catches up.
    expect(fake.calls.slice(callsBeforePrompt).map((call) => call.method)).toEqual([
      "v4/conversation/resync",
    ]);
    expect(events).toEqual([]);

    fake.emitNotification(
      conversationFrame(topic, "recovery", 8, 0, 5, {
        kind: "snapshot",
        snapshot: conversationSnapshot(5, [user, notice, answer]),
      }),
    );
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: { id: "zcode-row-3", type: "assistant_message", text: "Missed answer" },
      },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "m-2",
        result: { type: "turn", turnId: "m-2" },
      },
    ]);
    expect(fake.calls.slice(callsBeforePrompt)).toEqual([
      {
        method: "v4/conversation/resync",
        params: {
          topic,
          connectionId: expect.stringMatching(/^paseo-conn-[0-9a-f-]{36}$/),
          subscriptionId: "sub-1",
          base: null,
          forceSnapshot: true,
        },
      },
      {
        method: "v4/command",
        params: expect.objectContaining({
          type: "sendText",
          payload: expect.objectContaining({ text: "Continue" }),
        }),
      },
    ]);
    await connection.close();
  });

  it("keeps a prompt from ZCode when the resync it asked for fails", async () => {
    const topic = "conversation/zcode-sess-1";
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const answer = { rowId: 3, kind: "assistantText", text: "Missed answer" };
    const corrupt = { kind: "deltbs", deltas: [] };
    const fake = createFakeZCodeTransport(
      conversationFrame(topic, "initial", 1, 0, 1, {
        kind: "snapshot",
        snapshot: conversationSnapshot(1, [user]),
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    fake.emitNotification(
      conversationFrame(topic, "online", 2, 1, 2, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: notice }],
      }),
    );
    fake.emitNotification(
      conversationFrame(topic, "online", 4, 4, 5, {
        kind: "deltas",
        deltas: [{ op: "row.appended", row: answer }],
      }),
    );
    fake.emitNotification(conversationFrame(topic, "recovery", 5, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 6, 0, 0, corrupt));
    fake.emitNotification(conversationFrame(topic, "recovery", 7, 0, 0, corrupt));
    events.length = 0;

    const callsBeforePrompt = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Continue" }] },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.slice(callsBeforePrompt).map((call) => call.method)).toEqual([
      "v4/conversation/resync",
    ]);

    fake.emitNotification(conversationFrame(topic, "recovery", 8, 0, 0, corrupt));
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "m-2",
        result: {
          type: "failed",
          error: {
            message:
              "The message was not sent because the ZCode conversation could not be " +
              "resynchronized: ZCode conversation frame f-8 (ordinal 8, recovery) does not match " +
              'the V4 conversation frame schema: {"payload":["Invalid discriminator value. ' +
              "Expected 'snapshot' | 'deltas'\"]}",
          },
        },
      },
    ]);
    expect(fake.calls.slice(callsBeforePrompt).map((call) => call.method)).toEqual([
      "v4/conversation/resync",
    ]);
    await connection.close();
  });

  it("resumes an existing ZCode session from persistence without calling createSession", async () => {
    const fake = createFakeZCodeTransport({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "initial",
        logicalFrameOrdinal: 1,
        topic: "conversation/zcode-existing-99",
        subscriptionId: "sub-1",
        frame: {
          topic: "conversation/zcode-existing-99",
          subscriptionId: "sub-1",
          fromSeq: 0,
          toSeq: 1,
          sentAt: 1_700_000_000_000,
          payload: {
            kind: "snapshot",
            snapshot: {
              protocolVersion: 1,
              sessionId: "zcode-existing-99",
              logEpoch: "epoch-1",
              seq: 1,
              revision: 1,
              control: { phase: "completedSuccess" },
              rows: {
                firstRowId: 1,
                window: [{ kind: "userInput", rowId: 2, text: "Recent message" }],
              },
              usage: {
                contextWindow: { usedTokens: 125, maxTokens: 1_000_000 },
                cumulative: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 20 },
              },
            },
          },
        },
      },
    });
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({
        models: [
          {
            id: "GLM-5.3-Flash",
            label: "GLM-5.3-Flash",
            isDefault: true,
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
              { id: "max", label: "Max" },
            ],
            defaultThinkingOptionId: "high",
            metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
          },
        ],
        modes: [
          { id: "plan", label: "Plan" },
          { id: "build", label: "Build" },
          { id: "yolo", label: "Yolo", isUnattended: true },
        ],
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
          { id: "max", label: "Max" },
        ],
        defaultModel: "GLM-5.3-Flash",
        defaultMode: "build",
        defaultThinkingOption: "high",
      }),
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "req-resume",
      sessionId: "paseo-resumed",
      config: DEFAULT_SESSION_CONFIG,
      persistence: {
        version: 1,
        data: { zcodeSessionId: "zcode-existing-99", workspacePath: "/tmp/workspace" },
      },
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls.map((call) => call.method)).toEqual([
      "v4/conversation/subscribe",
      "v4/conversation/rowsRange",
    ]);
    expect(fake.calls[0]?.params).toMatchObject({
      topic: "conversation/zcode-existing-99",
      clientMode: "desktop-continuous",
    });
    expect(fake.calls[1]?.params).toMatchObject({
      sessionId: "zcode-existing-99",
      beforeRowId: 2,
    });
    expect(
      events
        .filter((event) => event.type === "timeline.item" || event.type === "session.ready")
        .map((event) => (event.type === "timeline.item" ? event.item : event.type)),
    ).toEqual([
      { id: "zcode-row-1", type: "user_message", text: "Older message" },
      { id: "zcode-row-2", type: "user_message", text: "Recent message" },
      "session.ready",
    ]);
    expect(events.filter((event) => event.type === "session.usage")).toEqual([
      {
        type: "session.usage",
        sessionId: "paseo-resumed",
        usage: {
          inputTokens: 100,
          outputTokens: 25,
          cachedInputTokens: 20,
          contextWindowUsedTokens: 125,
          contextWindowMaxTokens: 1_000_000,
        },
      },
    ]);

    await connection.close();
  });

  it("responds to catalog requests with ZCode modes and models", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({
        models: [{ id: "glm-5", label: "glm-5", isDefault: true }],
        modes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
        defaultModel: "glm-5",
        defaultMode: "build",
      }),
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });

    await connection.send({ type: "catalog", requestId: "req-cat" });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "catalog",
        requestId: "req-cat",
        catalog: {
          models: [{ id: "glm-5", label: "glm-5", isDefault: true }],
          modes: [
            { id: "build", label: "Build" },
            { id: "plan", label: "Plan" },
          ],
          defaultModel: "glm-5",
          defaultMode: "build",
        },
      },
      { type: "request.completed", requestId: "req-cat" },
    ]);

    await connection.close();
  });

  it("passes model, mode, and thinkingOption on open/prompt and handles session.configure", async () => {
    const fake = createFakeZCodeTransport();
    const catalog = {
      models: [
        {
          id: "GLM-5.3-Flash",
          label: "GLM-5.3-Flash",
          isDefault: true,
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
          defaultThinkingOptionId: "high",
          metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
        },
        {
          id: "GLM-5-Turbo",
          label: "GLM-5-Turbo",
          thinkingOptions: [
            { id: "disabled", label: "Disabled" },
            { id: "enabled", label: "Enabled", isDefault: true },
          ],
          defaultThinkingOptionId: "enabled",
          metadata: { zcodeProviderId: "account:zai-individual-coding-plan" },
        },
      ],
      modes: [
        { id: "plan", label: "Plan" },
        { id: "build", label: "Build" },
        { id: "edit", label: "Edit" },
        { id: "guarded", label: "Guarded" },
        { id: "yolo", label: "Yolo", isUnattended: true },
      ],
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
        { id: "max", label: "Max" },
      ],
      defaultModel: "GLM-5.3-Flash",
      defaultMode: "build",
      defaultThinkingOption: "high",
    };

    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => catalog,
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.configure", "permission"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    expect(connection.capabilities).toEqual([
      "prompt.message",
      "session.persistence",
      "session.configure",
      "permission",
    ]);

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => {
      events.push(event);
    });

    await connection.send({
      type: "session.open",
      requestId: "req-open",
      sessionId: "paseo-cfg",
      config: {
        ...DEFAULT_SESSION_CONFIG,
        model: "GLM-5.3-Flash",
        mode: "guarded",
        thinkingOption: "max",
        providerOptions: { plan_mode: true },
      },
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls[0]).toMatchObject({
      method: "v4/command",
      params: {
        type: "createSession",
        payload: {
          workspaceId: "/tmp/workspace",
          cwd: "/tmp/workspace",
          config: {
            provider: "account:zai-individual-coding-plan",
            model: "GLM-5.3-Flash",
            thought: "max",
            mode: "guarded",
            planEnabled: true,
            modelSelection: {
              providerId: "account:zai-individual-coding-plan",
              modelId: "GLM-5.3-Flash",
              options: { reasoningLevel: "max" },
            },
          },
        },
      },
    });

    events.length = 0;
    fake.calls.length = 0;

    await connection.send({
      type: "session.configure",
      requestId: "req-cfg-1",
      sessionId: "paseo-cfg",
      changes: {
        model: "GLM-5-Turbo",
        mode: "yolo",
        providerOptions: { plan_mode: false },
      },
    });
    await flushMicrotasks();

    expect(fake.calls).toMatchObject([
      {
        method: "v4/command",
        params: {
          sessionId: "zcode-sess-1",
          type: "switchModelConfig",
          payload: {
            provider: "account:zai-individual-coding-plan",
            model: "GLM-5-Turbo",
            thought: "enabled",
          },
        },
      },
      {
        method: "v4/command",
        params: {
          sessionId: "zcode-sess-1",
          type: "switchCollaborationMode",
          payload: {
            mode: "yolo",
          },
        },
      },
    ]);

    expect(events).toEqual([
      {
        type: "session.config",
        sessionId: "paseo-cfg",
        config: {
          model: "GLM-5-Turbo",
          mode: "yolo",
          thinkingOption: "enabled",
          models: catalog.models,
          modes: catalog.modes,
          thinkingOptions: [
            { id: "disabled", label: "Disabled" },
            { id: "enabled", label: "Enabled", isDefault: true },
          ],
          controls: [PLAN_MODE_CONTROL],
          providerOptions: { plan_mode: false },
        },
      },
      { type: "request.completed", requestId: "req-cfg-1" },
    ]);

    fake.calls.length = 0;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-cfg",
      prompt: {
        clientMessageId: "msg-cfg-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "text", text: "Ping" }],
        },
      },
    });
    await flushMicrotasks();

    expect(fake.calls[0]).toMatchObject({
      method: "v4/command",
      params: {
        sessionId: "zcode-sess-1",
        type: "sendText",
        payload: {
          text: "Ping",
          mode: "yolo",
          planEnabled: false,
          modelSelection: {
            providerId: "account:zai-individual-coding-plan",
            modelId: "GLM-5-Turbo",
            options: { reasoningLevel: "enabled" },
          },
        },
      },
    });

    await connection.close();
  });

  it("creates sessions with Paseo MCP servers merged with ZCode's own servers", async () => {
    const fake = createFakeZCodeTransport();
    const loadedFor: string[] = [];
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
      loadMcpConfig: (cwd) => {
        loadedFor.push(cwd);
        return {
          enabled: true,
          servers: [{ name: "files", scope: "user", command: "fs-mcp", args: [], env: [] }],
          warnings: ["Ignored /x/zcode.json: invalid JSON"],
        };
      },
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: {
        ...DEFAULT_SESSION_CONFIG,
        mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:6767/mcp" } },
      },
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls[0]).toMatchObject({
      method: "v4/command",
      params: {
        type: "createSession",
        payload: {
          mcpServers: [
            { name: "paseo", type: "http", url: "http://127.0.0.1:6767/mcp", headers: [] },
            { name: "files", scope: "user", command: "fs-mcp", args: [], env: [] },
          ],
        },
      },
    });
    expect(loadedFor).toEqual(["/tmp/workspace"]);
    expect(events.filter((event) => event.type === "session.notice")).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-config",
          severity: "warning",
          title: "Some ZCode MCP servers were not attached",
          description: "Ignored /x/zcode.json: invalid JSON",
        },
      },
    ]);
    await connection.close();
  });

  it("rejects unknown provider options without changing the session", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "replay",
    });
    await flushMicrotasks();
    events.length = 0;

    await connection.send({
      type: "session.configure",
      requestId: "cfg",
      sessionId: "paseo-1",
      changes: { providerOptions: { plan_mode: true, fast: true } },
    });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "request.failed",
        requestId: "cfg",
        error: { message: "Unsupported ZCode option: fast" },
      },
    ]);
    await connection.close();
  });

  it("follows plan mode changes that ZCode tools make", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
      launch: { command: DEFAULT_ZCODE_COMMAND[0], args: [], env: {} },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: { ...DEFAULT_SESSION_CONFIG, mode: "guarded" },
      history: "replay",
    });
    await flushMicrotasks();
    events.length = 0;

    function emitConfigFrame(toSeq: number, config: Record<string, unknown>): void {
      fake.emitNotification({
        method: "v4/conversation/frame",
        params: {
          wireVersion: 3,
          kind: "complete",
          deliveryKind: "online",
          logicalFrameId: `f-${toSeq}`,
          logicalFrameOrdinal: toSeq,
          topic: "conversation/zcode-sess-1",
          subscriptionId: "sub-1",
          frame: {
            topic: "conversation/zcode-sess-1",
            subscriptionId: "sub-1",
            fromSeq: toSeq - 1,
            toSeq,
            sentAt: 1_700_000_000_000,
            payload: { kind: "deltas", deltas: [{ op: "state.updated", patch: { config } }] },
          },
        },
      });
    }

    // ZCode delivers the initial snapshot before any deltas; deltas without it are a gap.
    fake.emitNotification({
      method: "v4/conversation/frame",
      params: {
        wireVersion: 3,
        kind: "complete",
        deliveryKind: "initial",
        logicalFrameId: "f-1",
        logicalFrameOrdinal: 1,
        topic: "conversation/zcode-sess-1",
        subscriptionId: "sub-1",
        frame: {
          topic: "conversation/zcode-sess-1",
          subscriptionId: "sub-1",
          fromSeq: 0,
          toSeq: 1,
          sentAt: 1_700_000_000_000,
          payload: {
            kind: "snapshot",
            snapshot: {
              protocolVersion: 1,
              sessionId: "zcode-sess-1",
              logEpoch: "epoch-1",
              seq: 1,
              revision: 1,
              control: { phase: "draft" },
              rows: { window: [] },
            },
          },
        },
      },
    });
    expect(events).toEqual([]);

    emitConfigFrame(2, { mode: "guarded", planEnabled: false });
    emitConfigFrame(3, {
      mode: "guarded",
      planEnabled: true,
      planTransition: { toolCallId: "tc-enter", planEnabled: true },
    });

    expect(events).toEqual([
      {
        type: "session.config",
        sessionId: "paseo-1",
        config: {
          mode: "guarded",
          models: [],
          modes: DEFAULT_ZCODE_MODES,
          thinkingOptions: [],
          controls: [PLAN_MODE_CONTROL],
          providerOptions: { plan_mode: true },
        },
      },
    ]);
    await connection.close();
  });
});
