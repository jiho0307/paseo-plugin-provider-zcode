import type { ProviderInput } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { createZCodeProvider } from "./provider";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  desktopLaunch,
  flushMicrotasks,
  keepBuiltinConfigInPlace,
  openConfiguredSession,
  settingsFrame,
  snapshotFrame,
} from "./provider-fixtures";

describe("ZCode provider queue", () => {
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
      { type: "setAutoDrain", baseRevision: 3, payload: { autoDrain: true } },
    ]);
    // setAutoDrain does not target a row, and ZCode rejects a null log epoch.
    expect(fake.calls.at(-1)?.params).not.toHaveProperty("baseLogEpoch");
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

  it("fails an interrupt that ZCode rejects", async () => {
    const { fake, connection, events } = await openConfiguredSession(DEFAULT_SESSION_CONFIG);
    fake.setCommandAcks("stop", [
      { status: "rejected", reasonCode: "proto.sessionNotFound", revisionAtDecision: 0 },
    ]);
    events.length = 0;

    await connection.send({ type: "session.interrupt", requestId: "stop", sessionId: "paseo-1" });
    await flushMicrotasks();

    expect(events).toEqual([
      { type: "request.failed", requestId: "stop", error: { message: "proto.sessionNotFound" } },
    ]);
    await connection.close();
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
        resume ? [{ type: "setAutoDrain", baseRevision: 5, payload: { autoDrain: true } }] : [],
      );
      await connection.close();
    },
  );

  it("reports confirmed queue loss once when a ZCode session reopens", async () => {
    const ids = new Set<string>();
    const warnings: string[] = [];
    let fake = createFakeZCodeTransport();
    const provider = createZCodeProvider({
      createTransport: () => fake.transport,
      prepareTransport: async () => {},
      pinBuiltinConfig: keepBuiltinConfigInPlace,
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
        launch: desktopLaunch(),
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
    for (const id of [
      "live",
      "live-steer",
      "promoted",
      "inline-steered",
      "discarded",
      "steered",
      "cancelled",
      "unknown",
    ]) {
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
    expect([...ids]).toEqual([
      "live",
      "live-steer",
      "promoted",
      "inline-steered",
      "discarded",
      "steered",
      "cancelled",
      "unknown",
    ]);
    fake.emitNotification(snapshotFrame(1, "running", "running", "live"));
    fake.emitNotification(
      settingsFrame(2, {
        op: "row.appended",
        row: {
          kind: "userInput",
          rowId: 2,
          text: "steer",
          origin: "realUser",
          sourceCommandId: "live-steer",
        },
      }),
    );
    await flushMicrotasks();
    expect([...ids]).toEqual([
      "promoted",
      "inline-steered",
      "discarded",
      "steered",
      "cancelled",
      "unknown",
    ]);
    expect(warnings).toEqual([]);
    await connection.close();

    fake = createFakeZCodeTransport();
    const key = (commandId: string) => ({ sessionId: "zcode-sess-1", commandId });
    fake.setCommandQuery({
      results: [
        { key: key("promoted"), result: "unknown", turn: { turnId: "turn-1" } },
        {
          key: key("inline-steered"),
          result: { commandId: "inline-steered", status: "accepted" },
        },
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
          key: key("steered"),
          result: {
            commandId: "steered",
            status: "failed",
            reasonCode: "fault.command.inputDiscardedOnRestart",
            result: { type: "inputDisposition", delivery: "guide" },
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
        params: {
          commands: [
            "promoted",
            "inline-steered",
            "discarded",
            "steered",
            "cancelled",
            "unknown",
          ].map(key),
        },
      },
    ]);
    expect(fake.calls.filter(({ method }) => method === "v4/command")).toEqual([]);
    expect(warnings).toEqual(["discarded", "steered"]);
    expect([...ids]).toEqual(["unknown"]);
    await resumed.close();
  });
});
