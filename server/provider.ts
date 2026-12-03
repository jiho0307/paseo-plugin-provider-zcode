import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

export const ZCODE_NATIVE_PROVIDER_ID = "zcode-native";

export const DEFAULT_ZCODE_COMMAND = [
  "/usr/lib/zcode/glm/zcode.cjs",
  "app-server",
  "--stdio",
] as const;

const SUPPORTED_CAPABILITIES = ["prompt.message"] as const;

export class UnsupportedProviderProtocolError extends Error {
  constructor(versions: readonly number[]) {
    super(`Provider protocol version 1 is required (received: ${versions.join(", ") || "none"})`);
    this.name = "UnsupportedProviderProtocolError";
  }
}

export class ProviderConnectionClosedError extends Error {
  constructor() {
    super("Provider connection is closed");
    this.name = "ProviderConnectionClosedError";
  }
}

export function createZCodeNativeProvider(): ProviderRegistration {
  return {
    id: ZCODE_NATIVE_PROVIDER_ID,
    label: "ZCode Native",
    description: "Native ZCode provider connecting directly to ZCode app-server over stdio",
    command: DEFAULT_ZCODE_COMMAND,
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new UnsupportedProviderProtocolError(request.versions);
      }
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      return createConnection(capabilities);
    },
  };
}

function createConnection(capabilities: readonly string[]): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  let closed = false;

  return {
    version: 1,
    capabilities,
    async send() {
      if (closed) {
        throw new ProviderConnectionClosedError();
      }
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      listeners.clear();
    },
  };
}
