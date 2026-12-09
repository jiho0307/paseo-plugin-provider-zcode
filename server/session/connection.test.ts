import { describe, expect, it } from "vitest";
import type { ZCodeNotification } from "../transport/protocol";
import { ZCodeTransportClosedError } from "../transport/stdio";
import {
  createFakeZCodeTransport,
  DEFAULT_SESSION_CONFIG,
  flushMicrotasks,
  settingsFrame,
  snapshotFrame,
} from "../provider-fixtures";
import {
  connect,
  lines,
  openRequest,
  persistenceOf,
  providerWithProcesses,
  type Process,
} from "./connection-fixtures";

const ENDED = new ZCodeTransportClosedError("ZCode process exited with signal SIGKILL");

const FIRST_SESSION_OPENED = [
  "session.opened paseo-1",
  "session.config paseo-1",
  "session.commands paseo-1",
  "session.ready paseo-1",
  "completed open-1",
];

function sessionsIndexFrame(cwd: string, title: string): ZCodeNotification {
  const topic = `sessions-index/${cwd}`;
  return {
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
            workspaceId: cwd,
            sessions: [{ sessionId: "zcode-sess-1", title, lastActivityAt: 1_700_000_000_000 }],
          },
        },
      },
    },
  };
}

describe("a connection whose ZCode process ended", () => {
  it("reports its sessions closed with the reason", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider, started } = providerWithProcesses([first]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();

    first.emitClose(ENDED);

    expect(lines(events)).toEqual([
      ...FIRST_SESSION_OPENED,
      "session.closed paseo-1: ZCode process exited with signal SIGKILL",
    ]);
    expect(started).toEqual([first]);
    await connection.close();
  });

  it("reports the tool calls that were running as canceled before it reports the session closed", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider } = providerWithProcesses([first]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitNotification(
      settingsFrame(
        2,
        { op: "row.appended", row: { rowId: 1, kind: "turnHeader", state: "running" } },
        { op: "state.updated", patch: { control: { phase: "running" }, revision: 2 } },
      ),
    );
    first.emitNotification(
      settingsFrame(3, {
        op: "row.appended",
        row: {
          rowId: 2,
          kind: "toolCall",
          toolCallId: "tc-1",
          toolName: "Bash",
          status: "running",
        },
      }),
    );
    const beforeEnd = events.length;

    first.emitClose(ENDED);

    // Paseo merges an item into the card of the turn it is shown in, and the closed report
    // ends that turn there.
    expect(events.slice(beforeEnd)).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-1",
        item: {
          id: "zcode-row-2",
          type: "tool_call",
          callId: "tc-1",
          name: "Bash",
          status: "canceled",
          error: null,
          detail: { type: "shell", command: "" },
          metadata: { zcodeStatus: "cancelled" },
        },
      },
      { type: "session.closed", sessionId: "paseo-1", error: { message: ENDED.message } },
    ]);
    await connection.close();
  });

  it("starts a new ZCode process to open a session after the last one ended", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const second = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider, started } = providerWithProcesses([first, second]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);

    await connection.send(openRequest("open-2", "paseo-2", persistenceOf(events)));
    await flushMicrotasks();

    expect(lines(events)).toEqual([
      ...FIRST_SESSION_OPENED,
      "session.closed paseo-1: ZCode process exited with signal SIGKILL",
      "session.opened paseo-2",
      "session.config paseo-2",
      "session.commands paseo-2",
      "session.ready paseo-2",
      "completed open-2",
    ]);
    const methods = (process: Process) => process.calls.map(({ method }) => method);
    expect(methods(first)).toEqual([
      "session/create",
      "v4/conversation/subscribe",
      "workspace/readPresentation",
      "skills/referenceCatalog",
    ]);
    expect(methods(second)).toEqual([
      "session/resume",
      "v4/conversation/subscribe",
      "workspace/readPresentation",
      "skills/referenceCatalog",
    ]);
    expect(started).toEqual([first, second]);

    await connection.close();
    expect(second.isClosed()).toBe(true);
  });

  it("answers a request that needs no ZCode process without starting one", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const { provider, started } = providerWithProcesses([first]);
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);
    const closed = events.length;

    await connection.send({ type: "catalog", requestId: "catalog-1" });
    await flushMicrotasks();

    expect(events.slice(closed)).toEqual([
      { type: "catalog", requestId: "catalog-1", catalog: { models: [], modes: [] } },
      { type: "request.completed", requestId: "catalog-1" },
    ]);
    expect(first.calls).toHaveLength(4);
    expect(started).toEqual([first]);

    await connection.close();
  });

  it("fails the requests that waited for a ZCode process that could not start, and starts again for the next request", async () => {
    const processes = [
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
    ];
    let preparations = 0;
    const { provider, started } = providerWithProcesses(processes, {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          throw new Error("ZCode did not accept the account configuration");
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    processes[0]?.emitClose(ENDED);

    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();
    await connection.send(openRequest("open-3", "paseo-3"));
    await flushMicrotasks();

    expect(lines(events).slice(-6)).toEqual([
      "failed open-2: ZCode did not accept the account configuration",
      "session.opened paseo-3",
      "session.config paseo-3",
      "session.commands paseo-3",
      "session.ready paseo-3",
      "completed open-3",
    ]);
    expect(processes.map((process) => process.isClosed())).toEqual([false, true, false]);
    expect(started).toEqual(processes);

    await connection.close();
  });

  it("reports a process that could not be stopped after its start failed with that failure", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const second = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const unstoppable = {
      ...second,
      transport: {
        ...second.transport,
        // As the real transport does: the close is reported, then stopping the process fails.
        async close() {
          await second.transport.close();
          throw new Error("taskkill failed");
        },
      },
    };
    let preparations = 0;
    const { provider } = providerWithProcesses([first, unstoppable], {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          throw new Error("ZCode did not accept the account configuration");
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);

    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();

    expect(lines(events).slice(-1)).toEqual([
      "failed open-2: ZCode did not accept the account configuration; the ZCode process could not be stopped afterwards: taskkill failed",
    ]);
    await expect(connection.close()).rejects.toThrow("taskkill failed");
  });

  it("starts one ZCode process for the requests that arrive while one is starting", async () => {
    const first = createFakeZCodeTransport(snapshotFrame(1, "draft", "running"));
    const second = createFakeZCodeTransport(
      sessionsIndexFrame(DEFAULT_SESSION_CONFIG.cwd, "Fix listing"),
    );
    const prepared = Promise.withResolvers<void>();
    let preparations = 0;
    const { provider, started } = providerWithProcesses([first, second], {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          await prepared.promise;
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    first.emitClose(ENDED);

    await connection.send({
      type: "sessions",
      requestId: "list-1",
      cwd: DEFAULT_SESSION_CONFIG.cwd,
    });
    await connection.send({
      type: "sessions",
      requestId: "list-2",
      cwd: DEFAULT_SESSION_CONFIG.cwd,
    });
    await flushMicrotasks();
    expect(started).toEqual([first, second]);
    expect(second.calls).toEqual([]);

    prepared.resolve();
    await flushMicrotasks();

    expect(lines(events).slice(-4)).toEqual([
      "sessions list-1: Fix listing",
      "completed list-1",
      "sessions list-2: Fix listing",
      "completed list-2",
    ]);
    // Both listings subscribe before either has its snapshot and unsubscribes.
    expect(second.calls.map(({ method }) => method)).toEqual([
      "v4/conversation/subscribe",
      "v4/conversation/subscribe",
      "v4/conversation/unsubscribe",
      "v4/conversation/unsubscribe",
    ]);
    expect(preparations).toBe(2);

    await connection.close();
  });

  it("fails the requests that waited for a ZCode process that ended while it was starting, and starts again for the next request", async () => {
    const processes = [
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
    ];
    const prepared = Promise.withResolvers<void>();
    let preparations = 0;
    const { provider, started } = providerWithProcesses(processes, {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          await prepared.promise;
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    processes[0]?.emitClose(ENDED);
    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();

    processes[1]?.emitClose(new ZCodeTransportClosedError("ZCode process exited with code 1"));
    prepared.resolve();
    await flushMicrotasks();
    expect(lines(events).slice(-1)).toEqual(["failed open-2: ZCode process exited with code 1"]);

    await connection.send(openRequest("open-3", "paseo-3"));
    await flushMicrotasks();

    expect(lines(events).slice(-5)).toEqual([
      "session.opened paseo-3",
      "session.config paseo-3",
      "session.commands paseo-3",
      "session.ready paseo-3",
      "completed open-3",
    ]);
    expect(started).toEqual(processes);

    await connection.close();
  });

  it("closes a ZCode process that was still starting when the connection closed", async () => {
    const processes = [
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
      createFakeZCodeTransport(snapshotFrame(1, "draft", "running")),
    ];
    const prepared = Promise.withResolvers<void>();
    let preparations = 0;
    const { provider } = providerWithProcesses(processes, {
      prepareTransport: async () => {
        preparations += 1;
        if (preparations === 2) {
          await prepared.promise;
        }
      },
    });
    const { connection, events } = await connect(provider);
    await connection.send(openRequest("open-1", "paseo-1"));
    await flushMicrotasks();
    processes[0]?.emitClose(ENDED);
    await connection.send(openRequest("open-2", "paseo-2"));
    await flushMicrotasks();

    const closing = connection.close();
    prepared.resolve();
    await closing;

    expect(processes.map((process) => process.isClosed())).toEqual([false, true]);
    expect(lines(events).slice(-1)).toEqual([
      "session.closed paseo-1: ZCode process exited with signal SIGKILL",
    ]);
  });
});
