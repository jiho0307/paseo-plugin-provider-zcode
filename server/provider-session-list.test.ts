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
} from "./provider-fixtures";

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
});
