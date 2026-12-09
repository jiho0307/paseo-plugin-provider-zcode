import { describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_CONFIG,
  flushMicrotasks,
  openConfiguredSession,
  settingsFrame,
} from "./provider-fixtures";

describe("createZCodeProvider", () => {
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
      patch: {
        queue: { items: [{ queueItemId: "q-1", dispatch: { state: "queued" } }], autoDrain: false },
      },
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
});
