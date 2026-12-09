import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "./catalog";
import { createZCodeProvider } from "./provider";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  flushMicrotasks,
  keepBuiltinConfigInPlace,
  openConfiguredSession,
  openImageSession,
  settingsFrame,
  snapshotFrame,
} from "./provider-fixtures";
import { ProviderConnectionClosedError } from "./session/connection";

const PLAN_MODE_CONTROL = {
  type: "toggle",
  key: "plan_mode",
  label: "Plan mode",
  description: "Plan before editing.",
  icon: "ListTodo",
  defaultValue: false,
};

describe("createZCodeProvider", () => {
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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence"],
      launch: desktopLaunch(),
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

  it("lists the local ZCode sessions of all directories when no directory is named", async () => {
    const activity = 1_700_000_000_000;
    const fake = createFakeZCodeTransport();
    fake.setStoredSessions([
      {
        sessionId: "older",
        title: "Fix older",
        updatedAt: activity - 1,
        workspace: { workspacePath: "/work/a", workspaceKey: "a" },
      },
      {
        sessionId: "matching",
        title: "Listing",
        updatedAt: activity,
        workspace: { workspacePath: "/work/fix", workspaceKey: "fix" },
      },
      {
        sessionId: "remote",
        title: "Fix remote",
        updatedAt: activity + 1,
        workspace: { workspacePath: "/remote", workspaceKey: "r", remoteSessionId: "ssh-1" },
      },
    ]);
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({ type: "sessions", requestId: "list", query: "fix", limit: 1 });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "sessions",
        requestId: "list",
        sessions: [
          {
            persistence: {
              version: 1,
              data: { zcodeSessionId: "matching", workspacePath: "/work/fix" },
            },
            cwd: "/work/fix",
            title: "Listing",
            updatedAt: "2023-11-14T22:13:20.000Z",
          },
        ],
      },
      { type: "request.completed", requestId: "list" },
    ]);
    expect(fake.calls).toEqual([{ method: "session/list", params: { limit: 200 } }]);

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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command"],
      launch: desktopLaunch(),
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

  function goalCommand(params: { type: string; payload: object }) {
    return {
      method: "v4/command",
      params: { commandId: "goal-control", baseRevision: 2, baseLogEpoch: "epoch-1", ...params },
    };
  }

  it.each([
    {
      action: "pause",
      status: "active",
      requests: [goalCommand({ type: "pauseGoal", payload: {} })],
      notices: [],
      result: { type: "completed" },
    },
    {
      action: "resume",
      status: "paused",
      requests: [goalCommand({ type: "resumeGoal", payload: {} })],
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
      requests: [
        {
          method: "session/goal",
          params: { sessionId: "zcode-sess-1", inputId: "goal-control", action: "clear" },
        },
      ],
      notices: [],
      result: { type: "completed" },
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

    expect(fake.calls.slice(callsBeforePrompt)).toMatchObject(requests);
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

  it("refuses /goal clear without asking ZCode when no goal is set", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    const callsBeforePrompt = fake.calls.length;

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "goal-control",
        delivery: "auto",
        input: { type: "command", name: "goal", arguments: "clear" },
      },
    });
    await flushMicrotasks();

    expect(fake.calls.slice(callsBeforePrompt)).toEqual([]);
    expect(events.at(-1)).toEqual({
      type: "session.prompt_result",
      sessionId: "paseo-1",
      clientMessageId: "goal-control",
      result: { type: "failed", error: { message: "No ZCode goal is set" } },
    });
  });

  it("refuses /goal clear while a V4 turn is running and surfaces non-cleared responses", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: {
          revision: 2,
          control: { phase: "running", activeWorks: [] },
          goal: { objective: "Ship the fix", status: "active" },
        },
      }),
    );
    const callsWhileRunning = fake.calls.length;

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "goal-clear-busy",
        delivery: "auto",
        input: { type: "command", name: "goal", arguments: "clear" },
      },
    });
    await flushMicrotasks();

    expect(fake.calls.slice(callsWhileRunning)).toEqual([]);
    expect(events.at(-1)).toEqual({
      type: "session.prompt_result",
      sessionId: "paseo-1",
      clientMessageId: "goal-clear-busy",
      result: {
        type: "failed",
        error: { message: "Clearing a ZCode goal requires an idle session" },
      },
    });

    // Once idle, clearing an active goal is allowed, and non-cleared responses fail explicitly.
    fake.emitNotification(
      settingsFrame(3, {
        op: "state.updated",
        patch: { revision: 3, control: { phase: "completedSuccess", activeWorks: [] } },
      }),
    );
    fake.setGoalResponse("No goal to clear.");

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "goal-clear-race",
        delivery: "auto",
        input: { type: "command", name: "goal", arguments: "clear" },
      },
    });
    await flushMicrotasks();

    expect(events.at(-1)).toEqual({
      type: "session.prompt_result",
      sessionId: "paseo-1",
      clientMessageId: "goal-clear-race",
      result: { type: "failed", error: { message: "No goal to clear." } },
    });
    await connection.close();
  });

  it("allows file-path and non-command steers while refusing direct command steers", async () => {
    const fake = createFakeZCodeTransport(snapshotFrame(1, "running", "running"));
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command", "prompt.steer"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-steer",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      history: "skip",
    });
    await flushMicrotasks();
    const callsBefore = fake.calls.length;

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "steer-path",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "/compact/foo.ts" }] },
      },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "steer-leading-space",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "  /compact" }] },
      },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "steer-direct-cmd",
        delivery: "steer",
        input: { type: "command", name: "compact", arguments: "" },
      },
    });
    await flushMicrotasks();

    const sent = fake.calls.slice(callsBefore);
    expect(sent).toHaveLength(2);
    expect(events.filter((event) => event.type === "session.prompt_result")).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "steer-direct-cmd",
        result: {
          type: "failed",
          error: {
            message:
              "ZCode runs /compact only between turns. Interrupt the turn first, or send the command after it ends.",
          },
        },
      },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "steer-path",
        result: { type: "steer", turnId: "img-1" },
      },
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "steer-leading-space",
        result: { type: "steer", turnId: "img-1" },
      },
    ]);
    await connection.close();
  });

  it("excludes persisted remote/WSL workspaces encoded with remote: prefix from cross-directory listing", async () => {
    const fake = createFakeZCodeTransport();
    fake.setStoredSessions([
      {
        sessionId: "local-1",
        title: "Local",
        updatedAt: 200,
        workspace: { workspacePath: "/work/local" },
      },
      {
        sessionId: "wsl-legacy",
        title: "WSL Legacy",
        updatedAt: 300,
        workspace: { workspacePath: "remote:wsl:Ubuntu:/home/dev" },
      },
      {
        sessionId: "ssh-stored",
        title: "SSH Stored",
        updatedAt: 400,
        workspace: {
          workspacePath: "/home/remote",
          workspaceIdentity: "remote:ssh:host:/home/remote",
        },
      },
    ]);
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({ type: "sessions", requestId: "list-all" });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "sessions",
        requestId: "list-all",
        sessions: [
          {
            persistence: {
              version: 1,
              data: { zcodeSessionId: "local-1", workspacePath: "/work/local" },
            },
            cwd: "/work/local",
            title: "Local",
            updatedAt: new Date(200).toISOString(),
          },
        ],
      },
      { type: "request.completed", requestId: "list-all" },
    ]);
    await connection.close();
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

  it("keeps a background subagent that waits for its own background work among the running work", async () => {
    const { fake, connection, backgroundWork } = await openConfiguredSession({
      ...DEFAULT_SESSION_CONFIG,
      env: { PASEO_AGENT_ID: "agent-1" },
    });
    const snapshots: unknown[] = [];
    const stop = backgroundWork.watch("agent-1", (items) => snapshots.push(items));
    const parked = {
      workId: "work-1",
      kind: "subagent",
      title: "Build the site",
      startedAt: 1000,
      cancellable: true,
      status: "running",
      parked: true,
    };

    fake.emitNotification(
      settingsFrame(2, { op: "state.updated", patch: { backgroundWorks: [parked] } }),
    );

    expect(snapshots).toEqual([[], [parked]]);
    await connection.close();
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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command"],
      launch: desktopLaunch(),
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

    fake.emitNotification(snapshotFrame(1, "completedSuccess", "completed"));
    events.length = 0;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "slash-compact-2",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "  keep errors  " },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.at(-1)).toEqual({
      method: "session/compact",
      params: {
        sessionId: "zcode-sess-1",
        inputId: "slash-compact-2",
        instructions: "keep errors",
      },
    });
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "slash-compact-2",
        result: { type: "turn", turnId: "slash-compact-2" },
      },
    ]);

    fake.emitNotification(snapshotFrame(2, "running", "running", "active-1"));
    events.length = 0;
    const callsBeforeBusyCompact = fake.calls.length;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "slash-compact-busy",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "keep errors" },
      },
    });
    await flushMicrotasks();
    expect(fake.calls).toHaveLength(callsBeforeBusyCompact);
    expect(events).toEqual([
      {
        type: "session.prompt_result",
        sessionId: "paseo-1",
        clientMessageId: "slash-compact-busy",
        result: {
          type: "failed",
          error: { message: "Compaction with instructions requires an idle ZCode session" },
        },
      },
    ]);
    await connection.close();
  });

  it("rejects custom compaction until a submitted prompt is reflected in V4 state", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    const pendingAck = Promise.withResolvers<void>();
    fake.setBeforePromptAck(() => pendingAck.promise);
    fake.setPromptAck({ status: "accepted", revisionAtDecision: 1 });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "earlier",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Earlier prompt" }] },
      },
    });
    await flushMicrotasks();
    expect(fake.calls.at(-1)?.params).toMatchObject({ type: "sendText" });

    function sendCompact(clientMessageId: string) {
      return connection.send({
        type: "session.prompt",
        sessionId: "paseo-1",
        prompt: {
          clientMessageId,
          delivery: "auto",
          input: { type: "command", name: "compact", arguments: "Keep errors" },
        },
      });
    }

    await sendCompact("before-ack");
    await flushMicrotasks();
    pendingAck.resolve();
    await flushMicrotasks();
    await sendCompact("after-ack");
    await flushMicrotasks();
    fake.emitNotification(snapshotFrame(2, "completedSuccess", "completedSuccess", "earlier"));
    fake.emitNotification(
      settingsFrame(3, {
        op: "state.updated",
        patch: { pendingCommands: [{ commandId: "queued" }] },
      }),
    );
    await sendCompact("queued");
    await flushMicrotasks();
    fake.emitNotification(
      settingsFrame(4, { op: "state.updated", patch: { pendingCommands: [] } }),
    );
    fake.setCompactState("already_running");
    await sendCompact("duplicate");
    await flushMicrotasks();

    expect(fake.calls.filter((call) => call.method === "session/compact")).toEqual([
      {
        method: "session/compact",
        params: { sessionId: "zcode-sess-1", inputId: "duplicate", instructions: "Keep errors" },
      },
    ]);
    const requiresIdle = "Compaction with instructions requires an idle ZCode session";
    const promptResult = { type: "session.prompt_result", sessionId: "paseo-1" };
    expect(events.filter((event) => event.type === "session.prompt_result")).toEqual([
      {
        ...promptResult,
        clientMessageId: "before-ack",
        result: { type: "failed", error: { message: requiresIdle } },
      },
      {
        ...promptResult,
        clientMessageId: "earlier",
        result: { type: "turn", turnId: "earlier" },
      },
      {
        ...promptResult,
        clientMessageId: "after-ack",
        result: { type: "failed", error: { message: requiresIdle } },
      },
      {
        ...promptResult,
        clientMessageId: "queued",
        result: { type: "failed", error: { message: requiresIdle } },
      },
      {
        ...promptResult,
        clientMessageId: "duplicate",
        result: { type: "failed", error: { message: "ZCode compaction is already running" } },
      },
    ]);
    await connection.close();
  });

  it("refuses a slash command that arrives as the text of a steer, instead of passing it to the turn", async () => {
    // Paseo asks for commands and steer together; the commands are what the steer is checked against.
    const fake = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: [] }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command", "prompt.steer"],
      launch: desktopLaunch(),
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
    fake.emitNotification(snapshotFrame(2, "running", "running", "turn-1"));
    const callsBefore = fake.calls.length;
    const steer = (clientMessageId: string, text: string) =>
      connection.send({
        type: "session.prompt",
        sessionId: "paseo-1",
        prompt: {
          clientMessageId,
          delivery: "steer",
          input: { type: "message", content: [{ type: "text", text }] },
        },
      });

    await steer("compact", "/compact keep only the last exchange");
    await steer("init", "/init add tests");
    await steer("unannounced", "/unannounced argument");
    await steer("skill", "/skill:deploy the steps");
    await steer("prose", "Explain what /compact does");
    await flushMicrotasks();

    const betweenTurns = (command: string) =>
      `ZCode runs /${command} only between turns. Interrupt the turn first, or send the command after it ends.`;
    const result = { type: "session.prompt_result", sessionId: "paseo-1" };
    expect(events.filter((event) => event.type === "session.prompt_result")).toEqual([
      {
        ...result,
        clientMessageId: "compact",
        result: { type: "failed", error: { message: betweenTurns("compact") } },
      },
      {
        ...result,
        clientMessageId: "init",
        result: { type: "failed", error: { message: betweenTurns("init") } },
      },
      { ...result, clientMessageId: "unannounced", result: { type: "steer", turnId: "turn-1" } },
      { ...result, clientMessageId: "skill", result: { type: "steer", turnId: "turn-1" } },
      { ...result, clientMessageId: "prose", result: { type: "steer", turnId: "turn-1" } },
    ]);
    expect(fake.calls.slice(callsBefore).map(({ params }) => params)).toMatchObject([
      { type: "sendText", payload: { text: "/unannounced argument", requestedDelivery: "guide" } },
      {
        type: "sendText",
        payload: { text: "/skill:deploy the steps", requestedDelivery: "guide" },
      },
      {
        type: "sendText",
        payload: { text: "Explain what /compact does", requestedDelivery: "guide" },
      },
    ]);
    await connection.close();
  });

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

  const REASON = "Approve the MCP call";
  it.each([
    ["probe.server", "read.status", "accepted", true, []],
    [
      "probe.server",
      "read.status",
      "rejected",
      true,
      [{ mcp: { server: "probe.server", tool: "read.status" }, description: REASON }],
    ],
    [
      "probe_server",
      "read.status",
      "accepted",
      false,
      [{ mcp: { server: "probe_server", tool: "read.status" }, description: REASON }],
    ],
    [
      "probe.server",
      "read_status",
      "accepted",
      false,
      [{ mcp: { server: "probe.server", tool: "read_status" }, description: REASON }],
    ],
    [undefined, undefined, "accepted", false, [{ mcp: undefined, description: undefined }]],
  ])(
    "matches MCP preapproval against the original names (%s, %s, %s)",
    async (server, tool, status, preapproved, shown) => {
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
          summary: REASON,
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
      ).toEqual(shown.flatMap(() => ["session.permission", "session.permission_resolved"]));
      // Paseo titles an MCP request by its tool, so ZCode's reason has to show as the description.
      expect(
        events.flatMap((event) =>
          event.type === "session.permission"
            ? [{ mcp: event.request.mcp, description: event.request.description }]
            : [],
        ),
      ).toEqual(shown);
      await connection.close();
    },
  );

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

  it("opens a fresh V4 session, streams deltas, handles interrupt, and closes cleanly", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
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
      launch: desktopLaunch(),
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

  it("resumes an existing ZCode session with merged MCP servers before replaying V4 history", async () => {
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
      loadMcpConfig: () => ({
        enabled: true,
        servers: [{ name: "files", scope: "user", command: "fs-mcp", args: [], env: [] }],
        warnings: [],
      }),
      pinBuiltinConfig: keepBuiltinConfigInPlace,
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
      launch: desktopLaunch(),
    });

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "req-resume",
      sessionId: "paseo-resumed",
      config: {
        ...DEFAULT_SESSION_CONFIG,
        mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:6767/mcp" } },
      },
      persistence: {
        version: 1,
        data: { zcodeSessionId: "zcode-existing-99", workspacePath: "/tmp/workspace" },
      },
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls.map((call) => call.method)).toEqual([
      "session/resume",
      "v4/conversation/subscribe",
      "v4/conversation/rowsRange",
    ]);
    expect(fake.calls[0]?.params).toEqual({
      sessionId: "zcode-existing-99",
      mcpServers: [
        { name: "paseo", type: "http", url: "http://127.0.0.1:6767/mcp", headers: [] },
        { name: "files", scope: "user", command: "fs-mcp", args: [], env: [] },
      ],
      toolDenylist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
    });
    expect(fake.calls[1]?.params).toMatchObject({
      topic: "conversation/zcode-existing-99",
      clientMode: "desktop-continuous",
    });
    expect(fake.calls[2]?.params).toMatchObject({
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

  it("resumes a saved session without MCP servers so ZCode keeps the Cron tools hidden", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: desktopLaunch(),
    });
    await connection.send({
      type: "session.open",
      requestId: "req-resume",
      sessionId: "paseo-resumed",
      config: DEFAULT_SESSION_CONFIG,
      persistence: {
        version: 1,
        data: { zcodeSessionId: "zcode-existing-7", workspacePath: "/tmp/workspace" },
      },
      history: "skip",
    });
    await flushMicrotasks();

    expect(fake.calls.slice(0, 2)).toEqual([
      {
        method: "session/resume",
        params: {
          sessionId: "zcode-existing-7",
          toolDenylist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
        },
      },
      {
        method: "v4/conversation/subscribe",
        params: {
          topic: "conversation/zcode-existing-7",
          connectionId: expect.any(String),
          clientMode: "desktop-continuous",
        },
      },
    ]);

    await connection.close();
  });

  it("discards a session closed before its first input and opens a new one for its handle", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    await connection.send({ type: "session.close", requestId: "close", sessionId: "paseo-1" });
    await flushMicrotasks();

    expect(fake.calls.slice(-2)).toEqual([
      {
        method: "v4/conversation/unsubscribe",
        params: {
          topic: "conversation/zcode-sess-1",
          connectionId: expect.any(String),
          subscriptionId: "sub-1",
        },
      },
      {
        method: "session/close",
        params: { sessionId: "zcode-sess-1", expectedPersistence: "deferred" },
      },
    ]);
    expect(events.slice(-2)).toEqual([
      { type: "session.closed", sessionId: "paseo-1" },
      { type: "request.completed", requestId: "close" },
    ]);

    const before = fake.calls.length;
    await connection.send({
      type: "session.open",
      requestId: "reopen",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-sess-1" } },
      history: "replay",
    });
    await flushMicrotasks();

    expect(fake.calls[before]?.method).toBe("session/create");
    await connection.close();
  });

  it("keeps a stored session in ZCode when Paseo closes it", async () => {
    const { fake, connection } = await openConfiguredSession(DEFAULT_SESSION_CONFIG, true);
    await connection.send({ type: "session.close", requestId: "close", sessionId: "paseo-1" });
    await flushMicrotasks();

    expect(fake.calls.map(({ method }) => method)).toEqual([
      "session/resume",
      "v4/conversation/subscribe",
      "workspace/readPresentation",
      "skills/referenceCatalog",
      "v4/conversation/unsubscribe",
    ]);
    await connection.close();
  });

  it("responds to catalog requests with ZCode modes and models", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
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
      launch: desktopLaunch(),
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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => catalog,
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.configure", "permission"],
      launch: desktopLaunch(),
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

    expect(fake.calls[0]).toEqual({
      method: "session/create",
      params: {
        workspace: { workspacePath: "/tmp/workspace", workspaceKey: "/tmp/workspace" },
        mode: "guarded",
        model: {
          providerId: "account:zai-individual-coding-plan",
          modelId: "GLM-5.3-Flash",
          options: { reasoningLevel: "max" },
        },
        thoughtLevel: "max",
        persistence: "deferred",
        toolDenylist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
      },
    });
    expect(
      events.find((event) => event.type === "session.config" && event.sessionId === "paseo-cfg"),
    ).toMatchObject({ config: { providerOptions: { plan_mode: true } } });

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
          toolDisallowlist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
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
      launch: desktopLaunch(),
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

    expect(fake.calls[0]).toEqual({
      method: "session/create",
      params: {
        workspace: { workspacePath: "/tmp/workspace", workspaceKey: "/tmp/workspace" },
        mode: "build",
        persistence: "deferred",
        mcpServers: [
          { name: "paseo", type: "http", url: "http://127.0.0.1:6767/mcp", headers: [] },
          { name: "files", scope: "user", command: "fs-mcp", args: [], env: [] },
        ],
        toolDenylist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
      launch: desktopLaunch(),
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
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.configure"],
      launch: desktopLaunch(),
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
