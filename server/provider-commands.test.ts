import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";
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

describe("createZCodeProvider", () => {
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

  it("resends a stale /goal resume at the revision ZCode reports", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: { revision: 2, goal: { objective: "Ship the fix", status: "paused" } },
      }),
    );
    fake.setCommandAcks("resumeGoal", [
      { status: "stale", reasonCode: "proto.staleRevision", revisionAtDecision: 5 },
      { status: "accepted", revisionAtDecision: 5 },
    ]);
    const callsBeforePrompt = fake.calls.length;

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "goal-control",
        delivery: "auto",
        input: { type: "command", name: "goal", arguments: "resume" },
      },
    });
    await flushMicrotasks();

    // ZCode does not remember a stale verdict, so the resend keeps the command ID.
    expect(fake.calls.slice(callsBeforePrompt).map(({ params }) => params)).toMatchObject([
      { commandId: "goal-control", type: "resumeGoal", baseRevision: 2 },
      { commandId: "goal-control", type: "resumeGoal", baseRevision: 5 },
    ]);
    expect(events.at(-1)).toEqual({
      type: "session.prompt_result",
      sessionId: "paseo-1",
      clientMessageId: "goal-control",
      result: { type: "turn", turnId: "goal-control" },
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

  it.each([true, false])(
    "denies the permissions blocking a steer only when Paseo asks (%s)",
    async (clearPendingPermissions) => {
      const { fake, connection } = await openImageSession();
      fake.emitNotification(snapshotFrame(1, "running", "running", "active-1"));
      fake.emitNotification(
        settingsFrame(2, {
          op: "state.updated",
          patch: {
            pendingInteractions: [
              {
                interactionId: "perm-1",
                kind: "permission",
                payload: {
                  kind: "permission",
                  toolCallId: "call-1",
                  toolName: "Bash",
                  summary: "Run ls",
                  options: [
                    { optionId: "allowOnce", label: "Allow" },
                    { optionId: "rejectOnce", label: "Reject", kind: "reject_once" },
                  ],
                },
              },
            ],
          },
        }),
      );
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      const callsBefore = fake.calls.length;

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-1",
        prompt: {
          clientMessageId: "guide-1",
          delivery: "steer",
          clearPendingPermissions,
          input: { type: "message", content: [{ type: "text", text: "Do X instead" }] },
        },
      });
      await flushMicrotasks();

      expect(
        fake.calls
          .slice(callsBefore)
          .map(({ params }) => z.object({ type: z.string(), payload: z.unknown() }).parse(params)),
      ).toEqual([
        expect.objectContaining({ type: "sendText" }),
        ...(clearPendingPermissions
          ? [
              {
                type: "resolveInteraction",
                payload: {
                  interactionId: "perm-1",
                  answer: { optionId: "rejectOnce", action: "decline" },
                },
              },
            ]
          : []),
      ]);
      expect(events).toEqual([
        {
          type: "session.prompt_result",
          sessionId: "paseo-1",
          clientMessageId: "guide-1",
          result: { type: "steer", turnId: "active-1" },
        },
      ]);
      await connection.close();
    },
  );
});
