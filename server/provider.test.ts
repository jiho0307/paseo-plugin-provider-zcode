import type {
  ProviderConnection,
  ProviderEvent,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "./catalog";
import { createZCodeProvider } from "./provider";
import {
  createFakeTimers,
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  flushMicrotasks,
  keepBuiltinConfigInPlace,
  openConfiguredSession,
  PLAN_MODE_CONTROL,
  settingsFrame,
  snapshotFrame,
} from "./provider-fixtures";
import { ProviderConnectionClosedError, WORKSPACE_MCP_REOPEN_MS } from "./session/connection";
import { ZCodeRpcError } from "./transport/stdio";

describe("createZCodeProvider", () => {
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

  it("reports why ZCode rejected a permission answer", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.setPermissionAck({ status: "rejected", reasonCode: "interaction.notPending" });
    events.length = 0;

    await connection.send({
      type: "session.permission",
      sessionId: "paseo-1",
      permissionId: "perm-1",
      response: { behavior: "deny" },
    });
    await flushMicrotasks();

    expect(events).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "perm-err-perm-1",
          severity: "error",
          title: "Failed to resolve ZCode permission",
          description: "interaction.notPending",
        },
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

  const SCRATCH_REVIEW = {
    declarationDigest: "a".repeat(64),
    sourcePaths: ["/tmp/workspace/zcode.json"],
    display: '{\n  "command": "scratch",\n  "cwd": "/tmp/workspace",\n  "env": []\n}',
  };
  const TRUST_REQUEST = {
    type: "session.permission",
    sessionId: "paseo-1",
    request: {
      id: "zcode-workspace-mcp-trust",
      name: 'workspace MCP server "scratch-tools"',
      kind: "other",
      title: 'Trust workspace MCP server "scratch-tools" for this folder?',
      description:
        "Declared in /tmp/workspace/zcode.json. ZCode connects it in this folder only, from your next message.",
      detail: {
        type: "plain_text",
        label: "Declaration",
        text: 'scratch-tools (declared in /tmp/workspace/zcode.json)\n{\n  "command": "scratch",\n  "cwd": "/tmp/workspace",\n  "env": []\n}',
        icon: "wrench",
      },
      actions: [
        { id: "trust", label: "Trust for this folder", behavior: "allow", variant: "primary" },
        { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
      ],
    },
  } as const;

  async function openWithUntrustedServer(
    statuses: Record<string, unknown>,
    resume: boolean,
    timers = createFakeTimers(),
    options: {
      capabilities?: readonly string[];
      persist?: boolean;
      mcpServers?: Record<string, { type: "http"; url: string }>;
    } = {},
  ): Promise<{
    fake: ReturnType<typeof createFakeZCodeTransport>;
    connection: ProviderConnection;
    events: ProviderEvent[];
  }> {
    const fake = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    fake.setMcpStatuses(statuses);
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
      setTimer: timers.setTimer,
      loadMcpConfig: () => ({
        enabled: true,
        servers: [
          { name: "scratch-tools", scope: "workspace", command: "scratch", args: [], env: [] },
          { name: "other-tools", scope: "workspace", command: "other", args: [], env: [] },
        ],
        warnings: [],
      }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: options.capabilities ?? ["permission", "session.persistence", "prompt.message"],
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
        ...(options.persist !== undefined ? { persist: options.persist } : {}),
        mcpServers: options.mcpServers ?? {
          paseo: { type: "http", url: "http://127.0.0.1:6767/mcp" },
        },
      },
      ...(resume ? { persistence: { version: 1, data: { zcodeSessionId: "zcode-sess-1" } } } : {}),
      history: "replay",
    });
    await flushMicrotasks();
    return { fake, connection, events };
  }

  function answerTrust(
    connection: ProviderConnection,
    response: ProviderPermissionResponse,
  ): Promise<void> {
    return connection.send({
      type: "session.permission",
      sessionId: "paseo-1",
      permissionId: "zcode-workspace-mcp-trust",
      response,
    });
  }

  const TRUST_CALL = {
    method: "workspace/mcp/trust",
    params: {
      workspace: { workspacePath: "/tmp/workspace", workspaceKey: "/tmp/workspace" },
      serverName: "scratch-tools",
      declarationDigest: SCRATCH_REVIEW.declarationDigest,
      trusted: true,
    },
  };

  it("asks to trust the workspace MCP servers that wait for trust in ZCode, and names them in the notice", async () => {
    const { connection, events } = await openWithUntrustedServer(
      {
        "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW },
        "other-tools": { status: "disconnected" },
      },
      false,
    );

    expect(
      events.filter((event) => ["session.notice", "session.permission"].includes(event.type)),
    ).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-config",
          severity: "warning",
          title: "Some ZCode MCP servers were not attached",
          description:
            'Workspace MCP server "scratch-tools" was not attached because ZCode does not trust it for this folder yet. Trust it in the trust request of this session',
        },
      },
      TRUST_REQUEST,
    ]);
    await connection.close();
  });

  it("names a server ZCode reports without its declaration in the notice only", async () => {
    const { connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted" } },
      false,
    );

    expect(
      events.filter((event) => ["session.notice", "session.permission"].includes(event.type)),
    ).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-config",
          severity: "warning",
          title: "Some ZCode MCP servers were not attached",
          description:
            'Workspace MCP server "scratch-tools" was not attached because ZCode does not trust it for this folder yet. Approve it in ZCode, then reopen the session',
        },
      },
    ]);
    await connection.close();
  });

  const DISCARD_CALL = {
    method: "session/close",
    params: { sessionId: "zcode-sess-1", expectedPersistence: "deferred" },
  };
  const STOP_CALL = { method: "session/lifecycle/stop", params: { sessionId: "zcode-sess-1" } };

  it.each([
    ["a session without input", false, true, [DISCARD_CALL]],
    // ZCode stores a session from an input it shows no message of, such as `/compact`.
    ["a session ZCode stored without a user message", false, false, [DISCARD_CALL, STOP_CALL]],
    ["a session ZCode stored", true, true, [STOP_CALL]],
  ])(
    "trusts the workspace MCP servers from the request Paseo shows, then ends %s for ZCode to attach them",
    async (_, resume, discarded, endCalls) => {
      const { fake, connection, events } = await openWithUntrustedServer(
        { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
        resume,
      );
      fake.setSessionClosed(discarded);
      const before = events.length;

      await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
      await flushMicrotasks();

      expect(events.slice(before)).toEqual([
        {
          type: "session.permission_resolved",
          sessionId: "paseo-1",
          permissionId: "zcode-workspace-mcp-trust",
        },
        {
          type: "session.notice",
          sessionId: "paseo-1",
          notice: {
            id: "zcode-mcp-trust",
            severity: "info",
            title: 'Workspace MCP server "scratch-tools" is trusted for this folder',
            description:
              "The session was ended to attach it, and opens again with your next message",
          },
        },
        { type: "session.closed", sessionId: "paseo-1" },
      ]);
      expect(
        fake.calls.filter(({ method }) =>
          ["workspace/mcp/trust", "session/lifecycle/stop", "session/close"].includes(method),
        ),
      ).toEqual([TRUST_CALL, ...endCalls]);
      await connection.close();
    },
  );

  it("tells how to open again a session ZCode can only open once its process restarts", async () => {
    const fake = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    // What ZCode answers for a session whose runtime it failed to release.
    fake.setResumeError(
      new ZCodeRpcError(-32603, "Session runtime requires workspace process recovery", {
        name: "SessionLifecycleError",
        code: "recoveryRequired",
      }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
      launch: desktopLaunch(),
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "paseo-1",
      config: DEFAULT_SESSION_CONFIG,
      persistence: { version: 1, data: { zcodeSessionId: "zcode-sess-1" } },
      history: "replay",
    });
    await flushMicrotasks();

    expect(events.filter((event) => event.type === "request.failed")).toEqual([
      {
        type: "request.failed",
        requestId: "open",
        error: {
          message:
            "ZCode cannot open this session again until its process restarts, because it failed to release the session earlier. Reload the plugin with `paseo plugin reload paseo-plugin-provider-zcode` while no other ZCode agent is working, because the reload ends their sessions too.",
        },
      },
    ]);
    await connection.close();
  });

  it("stops a session ZCode stored from /compact alone for the servers it trusted", async () => {
    const { fake, connection } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      false,
      createFakeTimers(),
      { capabilities: ["permission", "session.persistence", "prompt.message", "prompt.command"] },
    );
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-1",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "" },
      },
    });
    await flushMicrotasks();

    await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();

    expect(
      fake.calls.filter(({ method }) =>
        ["workspace/mcp/trust", "session/lifecycle/stop", "session/close"].includes(method),
      ),
    ).toEqual([TRUST_CALL, STOP_CALL]);
    await connection.close();
  });

  it("ends a session ZCode is working in for the servers it trusted once its work is over", async () => {
    const timers = createFakeTimers();
    const { fake, connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      true,
      timers,
    );
    let seq = 1;
    const pendingCommands = (commandIds: string[]) =>
      settingsFrame((seq += 1), {
        op: "state.updated",
        patch: {
          pendingCommands: commandIds.map((commandId) => ({ commandId })),
        },
      });
    fake.emitNotification(pendingCommands(["cmd-2"]));
    const before = events.length;
    const reopenTimers = () =>
      timers.timers.filter(({ ms, cancelled }) => ms === WORKSPACE_MCP_REOPEN_MS && !cancelled);
    const closed = () => events.slice(before).filter((event) => event.type === "session.closed");

    await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();

    expect(events.slice(before)).toEqual([
      {
        type: "session.permission_resolved",
        sessionId: "paseo-1",
        permissionId: "zcode-workspace-mcp-trust",
      },
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-trust",
          severity: "info",
          title: 'Workspace MCP server "scratch-tools" is trusted for this folder',
          description:
            "ZCode is still working in this session. It attaches the server once that work ends, and the session opens again with your next message",
        },
      },
    ]);
    expect(reopenTimers().length).toBe(1);

    // Work that goes on, and a look while it does, both start the wait anew.
    const first = reopenTimers()[0];
    fake.emitNotification(pendingCommands(["cmd-3"]));
    expect(reopenTimers().map((timer) => timer !== first)).toEqual([true]);
    reopenTimers()[0].callback();
    await flushMicrotasks();
    expect(reopenTimers().map((timer) => timer !== first)).toEqual([true]);
    expect(closed()).toEqual([]);

    fake.emitNotification(pendingCommands([]));
    reopenTimers()[0].callback();
    await flushMicrotasks();

    expect(closed()).toEqual([{ type: "session.closed", sessionId: "paseo-1" }]);
    expect(fake.calls.filter(({ method }) => method === "session/lifecycle/stop")).toEqual([
      { method: "session/lifecycle/stop", params: { sessionId: "zcode-sess-1" } },
    ]);
    expect(timers.timers.every(({ cancelled }) => cancelled)).toBe(true);
    await connection.close();
  });

  it.each([
    [
      "workspace_mcp_declaration_changed",
      "Its declaration changed since the session opened. Reopen the session to review it",
    ],
    ["workspace_mcp_trust_unavailable", "ZCode could not record the trust. Try again later"],
    [undefined, "ZCode did not say why"],
  ])(
    "keeps the session open and reports a server ZCode refused to trust (%s)",
    async (reasonCode, why) => {
      const { fake, connection, events } = await openWithUntrustedServer(
        { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
        false,
      );
      fake.setMcpTrustResult({ accepted: false, reasonCode });
      const before = events.length;

      await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
      await flushMicrotasks();

      expect(events.slice(before)).toEqual([
        {
          type: "session.permission_resolved",
          sessionId: "paseo-1",
          permissionId: "zcode-workspace-mcp-trust",
        },
        {
          type: "session.notice",
          sessionId: "paseo-1",
          notice: {
            id: "zcode-mcp-trust-error",
            severity: "error",
            title: "ZCode did not trust these workspace MCP servers",
            description: `scratch-tools: ${why}`,
          },
        },
      ]);
      expect(fake.calls.filter(({ method }) => method === "session/lifecycle/stop")).toEqual([]);
      await connection.close();
    },
  );

  it("trusts nothing and resolves the request when the user denies", async () => {
    const { fake, connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      false,
    );
    const before = events.length;

    await answerTrust(connection, { behavior: "deny", selectedActionId: "deny" });
    await flushMicrotasks();

    expect(events.slice(before)).toEqual([
      {
        type: "session.permission_resolved",
        sessionId: "paseo-1",
        permissionId: "zcode-workspace-mcp-trust",
      },
    ]);
    expect(fake.calls.filter(({ method }) => method === "workspace/mcp/trust")).toEqual([]);
    await connection.close();
  });

  it.each([
    {
      closed: "the connection",
      async close({ connection }: Awaited<ReturnType<typeof openWithUntrustedServer>>) {
        await connection.close();
      },
    },
    {
      closed: "its transport",
      close({ fake }: Awaited<ReturnType<typeof openWithUntrustedServer>>) {
        fake.emitClose(new Error("process exited"));
      },
    },
  ])("cancels a pending workspace MCP reopen timer when $closed closes", async ({ close }) => {
    const timers = createFakeTimers();
    const opened = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      true,
      timers,
    );
    const { fake, connection } = opened;
    fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: { pendingCommands: [{ commandId: "cmd-2" }] },
      }),
    );
    await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();
    expect(
      timers.timers.some(({ ms, cancelled }) => ms === WORKSPACE_MCP_REOPEN_MS && !cancelled),
    ).toBe(true);

    await close(opened);

    expect(timers.timers.every(({ cancelled }) => cancelled)).toBe(true);
    await connection.close();
  });

  it("still ends an unstored session via reopen timer after an in-flight prompt fails without storing input", async () => {
    const timers = createFakeTimers();
    const { fake, connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      false,
      timers,
    );
    let releasePrompt!: () => void;
    fake.setBeforePromptAck(
      () =>
        new Promise<void>((resolve) => {
          releasePrompt = resolve;
        }),
    );
    fake.setPromptAck({ status: "rejected", message: "busy" });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello" }] },
      },
    });
    await flushMicrotasks();

    await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();

    const reopenTimers = () =>
      timers.timers.filter(({ ms, cancelled }) => ms === WORKSPACE_MCP_REOPEN_MS && !cancelled);
    expect(reopenTimers()).toHaveLength(1);
    expect(events.filter((event) => event.type === "session.closed")).toEqual([]);

    releasePrompt();
    await flushMicrotasks();
    reopenTimers()[0]?.callback();
    await flushMicrotasks();

    expect(events.filter((event) => event.type === "session.closed")).toEqual([
      { type: "session.closed", sessionId: "paseo-1" },
    ]);
    expect(fake.calls.filter(({ method }) => method === "session/close")).toEqual([
      {
        method: "session/close",
        params: { sessionId: "zcode-sess-1", expectedPersistence: "deferred" },
      },
    ]);
    expect(timers.timers.every(({ cancelled }) => cancelled)).toBe(true);
    await connection.close();
  });

  it("defers ending the session when phase is running or an accepted prompt is not yet projected", async () => {
    // Running phase without pendingCommands or activeWorks.
    const runningTimers = createFakeTimers();
    const running = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      true,
      runningTimers,
    );
    running.fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: { control: { phase: "running", activeWorks: [] } },
      }),
    );
    await answerTrust(running.connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();
    expect(running.events.filter((event) => event.type === "session.closed")).toEqual([]);
    expect(
      runningTimers.timers.filter(
        ({ ms, cancelled }) => ms === WORKSPACE_MCP_REOPEN_MS && !cancelled,
      ),
    ).toHaveLength(1);
    await running.connection.close();

    // Prompt accepted at revision 1, before ZCode sends revision 2.
    const admittedTimers = createFakeTimers();
    const admitted = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      true,
      admittedTimers,
    );
    admitted.fake.setPromptAck({ status: "accepted", revisionAtDecision: 1 });
    await admitted.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "m-admitted",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello" }] },
      },
    });
    await flushMicrotasks();

    await answerTrust(admitted.connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();
    expect(admitted.events.filter((event) => event.type === "session.closed")).toEqual([]);
    const reopenTimers = () =>
      admittedTimers.timers.filter(
        ({ ms, cancelled }) => ms === WORKSPACE_MCP_REOPEN_MS && !cancelled,
      );
    expect(reopenTimers()).toHaveLength(1);
    // Firing before revision advances keeps the session open.
    reopenTimers()[0]?.callback();
    await flushMicrotasks();
    expect(admitted.events.filter((event) => event.type === "session.closed")).toEqual([]);

    // Once ZCode advances revision and finishes work, firing the timer ends the session.
    admitted.fake.emitNotification(
      settingsFrame(2, {
        op: "state.updated",
        patch: { revision: 2, control: { phase: "completedSuccess", activeWorks: [] } },
      }),
    );
    reopenTimers()[0]?.callback();
    await flushMicrotasks();
    expect(admitted.events.filter((event) => event.type === "session.closed")).toEqual([
      { type: "session.closed", sessionId: "paseo-1" },
    ]);
    await admitted.connection.close();
  });

  it("ignores workspace MCP trust completion if the session closed while trust was in flight", async () => {
    const { fake, connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      true,
    );
    let releaseTrust!: () => void;
    fake.setBeforeMcpTrust(
      () =>
        new Promise<void>((resolve) => {
          releaseTrust = resolve;
        }),
    );

    await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();

    await connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-1",
    });
    await flushMicrotasks();
    const afterClose = events.length;

    releaseTrust();
    await flushMicrotasks();

    expect(events.slice(afterClose)).toEqual([]);
    expect(fake.calls.filter(({ method }) => method === "session/lifecycle/stop")).toEqual([]);
    await connection.close();
  });

  it.each([
    ["persist is false", { persist: false }],
    ["session.persistence is not negotiated", { capabilities: ["permission", "prompt.message"] }],
  ])("trusts workspace MCP servers without ending the session when %s", async (_, options) => {
    const timers = createFakeTimers();
    const { fake, connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      false,
      timers,
      options,
    );
    const before = events.length;

    await answerTrust(connection, { behavior: "allow", selectedActionId: "trust" });
    await flushMicrotasks();

    expect(events.slice(before)).toEqual([
      {
        type: "session.permission_resolved",
        sessionId: "paseo-1",
        permissionId: "zcode-workspace-mcp-trust",
      },
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-trust",
          severity: "info",
          title: 'Workspace MCP server "scratch-tools" is trusted for this folder',
          description: "ZCode attaches it in the next session opened in this folder",
        },
      },
    ]);
    expect(
      fake.calls.filter(({ method }) =>
        ["workspace/mcp/trust", "session/lifecycle/stop", "session/close"].includes(method),
      ),
    ).toEqual([TRUST_CALL]);
    expect(timers.timers).toEqual([]);
    await connection.close();
  });

  it("checks untrusted workspace MCP servers even when Paseo attaches no MCP servers", async () => {
    const { fake, connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      false,
      createFakeTimers(),
      { mcpServers: {} },
    );

    expect(fake.calls[0]).toEqual({
      method: "session/create",
      params: {
        workspace: { workspacePath: "/tmp/workspace", workspaceKey: "/tmp/workspace" },
        mode: "build",
        persistence: "deferred",
        toolDenylist: ["CronCreate", "CronUpdate", "CronDelete", "CronList"],
      },
    });
    expect(
      events.filter((event) => ["session.notice", "session.permission"].includes(event.type)),
    ).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-config",
          severity: "warning",
          title: "Some ZCode MCP servers were not attached",
          description:
            'Workspace MCP server "scratch-tools" was not attached because ZCode does not trust it for this folder yet. Trust it in the trust request of this session',
        },
      },
      TRUST_REQUEST,
    ]);
    await connection.close();
  });

  it("reports untrusted workspace MCP servers in the notice only when permission capability is not negotiated", async () => {
    const { connection, events } = await openWithUntrustedServer(
      { "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW } },
      false,
      createFakeTimers(),
      { capabilities: ["session.persistence", "prompt.message"] },
    );

    expect(
      events.filter((event) => ["session.notice", "session.permission"].includes(event.type)),
    ).toEqual([
      {
        type: "session.notice",
        sessionId: "paseo-1",
        notice: {
          id: "zcode-mcp-config",
          severity: "warning",
          title: "Some ZCode MCP servers were not attached",
          description:
            'Workspace MCP server "scratch-tools" was not attached because ZCode does not trust it for this folder yet. Approve it in ZCode, then reopen the session',
        },
      },
    ]);
    await connection.close();
  });

  it("finishes checking workspace MCP trust before emitting session.opened", async () => {
    const fake = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    fake.setMcpStatuses({
      "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW },
    });
    let releaseMcpList!: () => void;
    fake.setBeforeMcpList(
      () =>
        new Promise<void>((resolve) => {
          releaseMcpList = resolve;
        }),
    );
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({ models: [], modes: DEFAULT_ZCODE_MODES }),
      loadMcpConfig: () => ({
        enabled: true,
        servers: [
          { name: "scratch-tools", scope: "workspace", command: "scratch", args: [], env: [] },
        ],
        warnings: [],
      }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["permission", "session.persistence", "prompt.message"],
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

    expect(events).toEqual([]);

    releaseMcpList();
    await flushMicrotasks();
    expect(events.map((event) => event.type)).toEqual([
      "session.opened",
      "session.notice",
      "session.config",
      "session.ready",
      "request.completed",
      "session.permission",
    ]);
    await connection.close();
  });
});
