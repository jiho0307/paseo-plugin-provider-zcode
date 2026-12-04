import { describe, expect, it } from "vitest";
import { ZCodeFrameError } from "./frame";
import { createV4SessionProjection } from "./projection";
import { completeFrame, snapshot } from "./projection-fixtures";
import { conversationRowSchema } from "./rows";
import { rowToTimelineItem } from "./timeline";

function applyError(
  projection: ReturnType<typeof createV4SessionProjection>,
  rawFrame: unknown,
): ZCodeFrameError {
  // Capturing is the only way to assert every field of the typed error.
  try {
    projection.applyWireFrame(rawFrame);
  } catch (error) {
    if (error instanceof ZCodeFrameError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the projection to reject the frame");
}

describe("V4 projection frames", () => {
  it("rejects a frame that passed assembly but does not match the conversation frame schema", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, []) }),
    );
    const error = applyError(projection, {
      wireVersion: 3,
      kind: "complete",
      deliveryKind: "online",
      logicalFrameId: "frame-2",
      logicalFrameOrdinal: 2,
      topic: "conversation/z-sess-1",
      subscriptionId: "sub-1",
      frame: {
        topic: "conversation/z-sess-1",
        subscriptionId: "sub-1",
        fromSeq: 1,
        toSeq: 2,
        sentAt: 1_700_000_000_000,
        payload: { kind: "deltbs", deltas: [] },
      },
    });
    expect(error.reason).toBe("invalidPayload");
    expect(error.deliveryKind).toBe("online");
    expect(error.logicalFrameId).toBe("frame-2");
    expect(error.logicalFrameOrdinal).toBe(2);
    expect(error.message).toContain(
      "ZCode conversation frame frame-2 (ordinal 2, online) does not match the V4 " +
        "conversation frame schema",
    );
    expect(projection.getState().seq).toBe(1);
  });

  it("rejects deltas that skip seq and keeps the applied state until a snapshot replaces it", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 1, {
        kind: "snapshot",
        snapshot: snapshot(1, [{ rowId: 1, kind: "assistantText", text: "Hello" }], {
          phase: "running",
        }),
      }),
    );
    const error = applyError(
      projection,
      completeFrame("sub-1", 3, 4, {
        kind: "deltas",
        deltas: [{ op: "row.delta", rowId: 1, path: "text", append: "!" }],
      }),
    );
    expect(error).toMatchObject({
      name: "ZCodeFrameGapError",
      reason: "seqGap",
      deliveryKind: "online",
      logicalFrameId: "frame-4",
      logicalFrameOrdinal: 4,
      fromSeq: 3,
      seq: 1,
    });
    expect(error.message).toBe(
      "ZCode conversation frame frame-4 (ordinal 4, online) does not follow the applied " +
        "conversation state: its deltas start at seq 3 but the applied state ends at seq 1",
    );
    expect(projection.getState().seq).toBe(1);
    // The snapshot carries the text the lost frames held, so it extends what was emitted.
    expect(
      projection.applyWireFrame(
        completeFrame(
          "sub-1",
          0,
          5,
          {
            kind: "snapshot",
            snapshot: snapshot(5, [{ rowId: 1, kind: "assistantText", text: "Hello there" }], {
              phase: "running",
            }),
          },
          "recovery",
        ),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-1", type: "assistant_message", text: "Hello there" },
      },
    ]);
    expect(projection.getState().seq).toBe(5);
  });

  it("rejects deltas that arrive before any snapshot", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    const error = applyError(
      projection,
      completeFrame("sub-1", 0, 1, { kind: "deltas", deltas: [] }),
    );
    expect(error).toMatchObject({ reason: "seqGap", fromSeq: 0, seq: null });
    expect(error.message).toBe(
      "ZCode conversation frame frame-1 (ordinal 1, initial) does not follow the applied " +
        "conversation state: its deltas start at seq 0 but no snapshot was applied",
    );
    expect(projection.getState().seq).toBe(0);
  });

  it("drops late and duplicate deltas without reporting a gap", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    projection.applyWireFrame(
      completeFrame("sub-1", 0, 2, { kind: "snapshot", snapshot: snapshot(2, []) }),
    );
    // ZCode numbers frames independently of seq, so a late frame can carry a higher ordinal.
    const late = {
      wireVersion: 3,
      kind: "complete",
      deliveryKind: "online",
      logicalFrameId: "frame-3",
      logicalFrameOrdinal: 3,
      topic: "conversation/z-sess-1",
      subscriptionId: "sub-1",
      frame: {
        topic: "conversation/z-sess-1",
        subscriptionId: "sub-1",
        fromSeq: 1,
        toSeq: 2,
        sentAt: 1_700_000_000_000,
        payload: { kind: "deltas", deltas: [] },
      },
    };
    expect(projection.applyWireFrame(late)).toEqual([]);
    expect(projection.getState().seq).toBe(2);
  });

  it("emits only the rows that a replacement snapshot adds or changes", () => {
    const projection = createV4SessionProjection("paseo-sess-1");
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const notice = {
      rowId: 2,
      kind: "timelineMarker",
      marker: { type: "modelChange", toProvider: "zai", toModel: "GLM-5.3-Flash" },
    };
    const compaction = {
      rowId: 3,
      kind: "timelineMarker",
      marker: { type: "compact", origin: "auto", status: "running" },
    };
    const answer = { rowId: 4, kind: "assistantText", text: "Hi", state: "complete" };
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, {
          kind: "snapshot",
          snapshot: snapshot(1, [user, notice, compaction, answer]),
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-1", type: "user_message", text: "Hello" },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: rowToTimelineItem(conversationRowSchema.parse(notice)),
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: {
          id: "zcode-row-3",
          type: "compaction",
          status: "loading",
          trigger: "auto",
        },
      },
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-4", type: "assistant_message", text: "Hi" },
      },
    ]);

    const call = conversationRowSchema.parse({
      rowId: 5,
      kind: "toolCall",
      toolCallId: "call-1",
      toolName: "Read",
      status: "success",
      inputText: '{"path":"a.ts"}',
    });
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 3, {
          kind: "snapshot",
          snapshot: snapshot(3, [user, notice, compaction, { ...answer, text: "Hi there" }, call]),
        }),
      ),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        item: { id: "zcode-row-4", type: "assistant_message", text: "Hi there" },
      },
      { type: "timeline.item", sessionId: "paseo-sess-1", item: rowToTimelineItem(call) },
    ]);
  });

  it("keeps rows of a replacement snapshot unemitted when the initial history was skipped", () => {
    const projection = createV4SessionProjection("paseo-sess-1", false);
    const user = { rowId: 1, kind: "userInput", text: "Hello", origin: "realUser" };
    const answer = { rowId: 2, kind: "assistantText", text: "Hi", state: "complete" };
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 0, 1, { kind: "snapshot", snapshot: snapshot(1, [user, answer]) }),
      ),
    ).toEqual([]);
    expect(
      projection.applyWireFrame(
        completeFrame("sub-1", 1, 2, {
          kind: "snapshot",
          snapshot: snapshot(2, [user, answer]),
        }),
      ),
    ).toEqual([]);
  });
});
