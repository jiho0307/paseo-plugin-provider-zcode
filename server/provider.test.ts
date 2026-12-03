import { describe, expect, it } from "vitest";
import {
  createZCodeNativeProvider,
  DEFAULT_ZCODE_COMMAND,
  ProviderConnectionClosedError,
  UnsupportedProviderProtocolError,
  ZCODE_NATIVE_PROVIDER_ID,
} from "./provider";

describe("createZCodeNativeProvider", () => {
  it("registers zcode-native metadata and default app-server command", () => {
    const provider = createZCodeNativeProvider();

    expect(provider.id).toBe(ZCODE_NATIVE_PROVIDER_ID);
    expect(provider.label).toBe("ZCode Native");
    expect(provider.command).toEqual(DEFAULT_ZCODE_COMMAND);
  });

  it("rejects connect when protocol version 1 is not offered", async () => {
    const provider = createZCodeNativeProvider();

    await expect(
      provider.connect({
        versions: [2],
        capabilities: ["prompt.message"],
        launch: {
          command: DEFAULT_ZCODE_COMMAND[0],
          args: DEFAULT_ZCODE_COMMAND.slice(1),
          env: {},
        },
      }),
    ).rejects.toThrow(UnsupportedProviderProtocolError);
  });

  it("negotiates supported capabilities and rejects sends after close", async () => {
    const provider = createZCodeNativeProvider();
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.list"],
      launch: {
        command: DEFAULT_ZCODE_COMMAND[0],
        args: DEFAULT_ZCODE_COMMAND.slice(1),
        env: {},
      },
    });

    expect(connection.version).toBe(1);
    expect(connection.capabilities).toEqual(["prompt.message"]);

    await connection.close();

    await expect(
      connection.send({
        type: "session.close",
        requestId: "req-1",
        sessionId: "session-1",
      }),
    ).rejects.toThrow(ProviderConnectionClosedError);
  });
});
