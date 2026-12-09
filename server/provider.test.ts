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
  PLAN_MODE_CONTROL,
  settingsFrame,
} from "./provider-fixtures";
import { ProviderConnectionClosedError } from "./session/connection";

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
});
