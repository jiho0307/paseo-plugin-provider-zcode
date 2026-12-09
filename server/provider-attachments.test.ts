import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { flushMicrotasks, openImageSession, snapshotFrame } from "./provider-fixtures";

describe("ZCode provider attachments", () => {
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
      "session/close",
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
});
