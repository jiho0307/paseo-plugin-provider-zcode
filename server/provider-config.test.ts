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
  PLAN_MODE_CONTROL,
} from "./provider-fixtures";

describe("createZCodeProvider", () => {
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

  it("checks and keeps the thinking options a model takes from the catalogue", async () => {
    const fake = createFakeZCodeTransport();
    const metadata = { zcodeProviderId: "account:zai-individual-coding-plan" };
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({
        models: [
          { id: "GLM-5.3-Flash", label: "GLM-5.3-Flash", isDefault: true, metadata },
          { id: "GLM-5-Turbo", label: "GLM-5-Turbo", metadata },
        ],
        modes: [{ id: "build", label: "Build" }],
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ],
        defaultModel: "GLM-5.3-Flash",
        defaultMode: "build",
        defaultThinkingOption: "high",
      }),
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
      sessionId: "paseo-cfg",
      config: { ...DEFAULT_SESSION_CONFIG, model: "GLM-5.3-Flash", thinkingOption: "low" },
      history: "replay",
    });
    await flushMicrotasks();
    fake.calls.length = 0;
    events.length = 0;

    await connection.send({
      type: "session.configure",
      requestId: "switch",
      sessionId: "paseo-cfg",
      changes: { model: "GLM-5-Turbo" },
    });
    await flushMicrotasks();
    await connection.send({
      type: "session.configure",
      requestId: "bogus",
      sessionId: "paseo-cfg",
      changes: { thinkingOption: "max" },
    });
    await flushMicrotasks();

    expect(fake.calls.map(({ params }) => params)).toMatchObject([
      { type: "switchModelConfig", payload: { model: "GLM-5-Turbo", thought: "low" } },
    ]);
    expect(events.filter((event) => event.type === "request.failed")).toEqual([
      {
        type: "request.failed",
        requestId: "bogus",
        error: { message: 'Unsupported thinking option "max" for model GLM-5-Turbo' },
      },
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
          baseRevision: 0,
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
          baseRevision: 0,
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

  it("retries a stale ZCode switch and fails the request that ZCode rejects", async () => {
    const fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
      resolveCatalog: () => ({
        models: [{ id: "glm-5", label: "glm-5", metadata: { zcodeProviderId: "zai" } }],
        modes: DEFAULT_ZCODE_MODES,
      }),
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
      config: { ...DEFAULT_SESSION_CONFIG, mode: "build" },
      history: "replay",
    });
    await flushMicrotasks();
    events.length = 0;
    fake.calls.length = 0;
    fake.setCommandAcks("switchCollaborationMode", [
      { status: "stale", reasonCode: "proto.staleRevision", revisionAtDecision: 7 },
      { status: "noop", revisionAtDecision: 7 },
    ]);
    fake.setCommandAcks("switchModelConfig", [
      {
        status: "rejected",
        reasonCode: "proto.invalidPayload",
        message: "Invalid model",
        revisionAtDecision: 7,
      },
    ]);

    await connection.send({
      type: "session.configure",
      requestId: "cfg-mode",
      sessionId: "paseo-1",
      changes: { mode: "yolo" },
    });
    await flushMicrotasks();
    await connection.send({
      type: "session.configure",
      requestId: "cfg-model",
      sessionId: "paseo-1",
      changes: { model: "glm-5" },
    });
    await flushMicrotasks();

    expect(fake.calls.map(({ params }) => params)).toMatchObject([
      { type: "switchCollaborationMode", baseRevision: 0 },
      { type: "switchCollaborationMode", baseRevision: 7 },
      { type: "switchModelConfig", baseRevision: 0 },
    ]);
    expect(events).toEqual([
      {
        type: "session.config",
        sessionId: "paseo-1",
        config: {
          mode: "yolo",
          models: [{ id: "glm-5", label: "glm-5", metadata: { zcodeProviderId: "zai" } }],
          modes: DEFAULT_ZCODE_MODES,
          thinkingOptions: [],
          controls: [PLAN_MODE_CONTROL],
          providerOptions: { plan_mode: false },
        },
      },
      { type: "request.completed", requestId: "cfg-mode" },
      { type: "request.failed", requestId: "cfg-model", error: { message: "Invalid model" } },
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
