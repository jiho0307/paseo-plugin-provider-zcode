import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderPersistence,
  ProviderPrompt,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { attachHostReverseRpcResponders } from "../auth/runtime-headers";
import { DEFAULT_ZCODE_MODES } from "../catalog";
import { localDesktopLaunch } from "../provider-fixtures";
import { createZCodeProvider } from "../provider";

const MODEL = "fixture-model";
const PROVIDER = "fixture";
const SESSION_ID = "paseo-1";
const TEST_TIMEOUT_MS = 120_000;
const WAIT_TIMEOUT_MS = 60_000;
// ZCode starts the background result turn with this notice once the command ends.
const BACKGROUND_RESULT = "<task-notification>";
const START_BACKGROUND = "Start the background command";

const messagesRequestSchema = z.object({
  // Absent on ZCode's title requests, which are not turns of the session.
  tools: z.array(z.object({ name: z.string() })).optional(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});

interface ModelRequest {
  tools: string[];
  body: string;
}

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

/** A streamed Anthropic Messages reply of either a text or one tool call. */
function reply(
  id: string,
  content: { text: string } | { toolName: string; input: Record<string, unknown> },
): string {
  const block =
    "text" in content
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `${id}-tool`, name: content.toolName, input: {} };
  const delta =
    "text" in content
      ? { type: "text_delta", text: content.text }
      : { type: "input_json_delta", partial_json: JSON.stringify(content.input) };
  return sse([
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: 200,
          output_tokens: 1,
          cache_read_input_tokens: 600,
          cache_creation_input_tokens: 200,
        },
      },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "text" in content ? "end_turn" : "tool_use" },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ]);
}

function lastUserText(messages: Array<{ role: string; content: unknown }>): string {
  const last = messages.at(-1);
  return last?.role === "user" ? JSON.stringify(last.content) : "";
}

/** A local Anthropic Messages endpoint that records the tools of every model request. */
async function startModelServer() {
  const requests: ModelRequest[] = [];
  const waiters: Array<{ matches: (request: ModelRequest) => boolean; resolve: () => void }> = [];
  let replies = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = messagesRequestSchema.parse(JSON.parse(body));
      const recorded = { tools: parsed.tools?.map(({ name }) => name) ?? [], body };
      if (parsed.tools) {
        requests.push(recorded);
      }
      replies += 1;
      const userText = lastUserText(parsed.messages);
      const content =
        userText.includes(START_BACKGROUND) && !userText.includes("tool_result")
          ? {
              toolName: "Bash",
              input: {
                command: "sleep 1",
                description: "Wait a second",
                run_in_background: true,
              },
            }
          : { text: "Done." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(reply(`msg-${replies}`, content));
      for (const waiter of waiters.splice(0)) {
        if (waiter.matches(recorded)) {
          waiter.resolve();
        } else {
          waiters.push(waiter);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The model server is not listening on a TCP port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    waitFor(description: string, matches: (request: ModelRequest) => boolean): Promise<void> {
      return new Promise((resolve, reject) => {
        if (requests.some(matches)) {
          resolve();
          return;
        }
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${description}`)),
          WAIT_TIMEOUT_MS,
        );
        waiters.push({
          matches,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** ZCode's provider files, naming the local endpoint as an API key provider. */
function writeZCodeConfig(root: string, baseUrl: string): Record<string, string> {
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, ".zcode", "cli"), { recursive: true });
  const builtin = join(root, "builtin.json");
  const personal = join(root, "personal.json");
  writeFileSync(
    builtin,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      config: {
        providerConfigRules: { templateRules: [], providerRules: [] },
        modelConfigRules: {
          modelRules: [
            {
              modelMatch: ".*",
              config: {
                enabled: true,
                properties: {
                  contextWindow: 200_000,
                  requiresMfjsToolSchema: false,
                  inputFormat: {
                    supportsText: true,
                    supportsImage: false,
                    supportsVideo: false,
                    supportsAudio: false,
                    supportsPdf: false,
                  },
                  outputFormat: { supportsText: true },
                  supportsToolCall: true,
                  supportsJsonSchemaOutput: false,
                  supportsNativeWebSearch: false,
                  supportsMidConversationSystem: false,
                },
                optionSpecs: {
                  reasoningLevel: { values: ["disabled"], map: "{}" },
                  maxOutputTokens: { max: 8192, map: "{'max_tokens': maxOutputTokens}" },
                },
              },
            },
          ],
          modelApiRules: [],
          providerSiteRules: [],
          templateModelRules: [],
          builtinProviderModelRules: [],
        },
      },
    }),
  );
  writeFileSync(
    personal,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: PROVIDER,
              config: {
                group: "standard-personal",
                personalModelIds: [MODEL],
                access: { type: "api-key", apiKey: "local-fixture-key" },
                api: { type: "anthropic-messages", baseUrl },
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: PROVIDER, modelId: MODEL },
      },
    }),
  );
  writeFileSync(
    join(dataDir, ".zcode", "cli", "config.json"),
    JSON.stringify({
      features: { memory: false, mcp: false, subagent: false, skill: false },
      plugins: { enabled: false },
      skills: { enabled: false },
    }),
  );
  return {
    ...Object.fromEntries(
      Object.entries(process.env).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, value]],
      ),
    ),
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal,
    // ZCode also reads MCP servers and instructions from the home directory.
    HOME: dataDir,
    ZCODE_DATA_BASE_DIR: dataDir,
    ZCODE_SESSION_DB_PATH: join(dataDir, "cli-db.sqlite"),
  };
}

interface Harness {
  connection: ProviderConnection;
  events: ProviderEvent[];
  waitEvent(
    description: string,
    matches: (event: ProviderEvent) => boolean,
  ): Promise<ProviderEvent>;
}

async function connect(env: Record<string, string>): Promise<Harness> {
  const provider = createZCodeProvider({
    async prepareTransport(transport) {
      attachHostReverseRpcResponders(transport, {
        resolveAccountAuth: async () => null,
        resolveProjectToken: async () => {
          throw new Error("Unexpected project token request for an API key provider");
        },
      });
    },
    pinBuiltinConfig: (launch) => ({ launch, dispose() {} }),
    resolveCatalog: () => ({
      models: [
        {
          id: MODEL,
          label: MODEL,
          isDefault: true,
          thinkingOptions: [{ id: "disabled", label: "Disabled" }],
          defaultThinkingOptionId: "disabled",
          metadata: { zcodeProviderId: PROVIDER },
        },
      ],
      modes: DEFAULT_ZCODE_MODES,
      defaultModel: MODEL,
      defaultMode: "yolo",
    }),
    loadMcpConfig: () => ({ enabled: false, servers: [], warnings: [] }),
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.command", "session.persistence", "session.metrics"],
    launch: { ...localDesktopLaunch(), env },
  });
  const events: ProviderEvent[] = [];
  const waiters: Array<{
    matches: (event: ProviderEvent) => boolean;
    resolve: (event: ProviderEvent) => void;
  }> = [];
  connection.onEvent((event) => {
    events.push(event);
    for (const waiter of waiters.splice(0)) {
      if (waiter.matches(event)) {
        waiter.resolve(event);
      } else {
        waiters.push(waiter);
      }
    }
  });
  return {
    connection,
    events,
    waitEvent(description, matches) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${description}`)),
          WAIT_TIMEOUT_MS,
        );
        waiters.push({
          matches,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    },
  };
}

async function open(
  harness: Harness,
  cwd: string,
  requestId: string,
  persistence?: ProviderPersistence,
): Promise<ProviderPersistence> {
  const settled = harness.waitEvent(
    `${requestId} to settle`,
    (event) =>
      (event.type === "session.ready" || event.type === "request.failed") &&
      event.requestId === requestId,
  );
  await harness.connection.send({
    type: "session.open",
    requestId,
    sessionId: SESSION_ID,
    config: {
      cwd,
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
      model: MODEL,
      mode: "yolo",
    },
    ...(persistence ? { persistence } : {}),
    history: "skip",
  });
  const event = await settled;
  if (event.type === "request.failed") {
    throw new Error(`ZCode session did not open: ${event.error.message}`);
  }
  const opened = harness.events.find(
    (candidate) => candidate.type === "session.opened" && candidate.requestId === requestId,
  );
  if (opened?.type !== "session.opened" || !opened.persistence) {
    throw new Error(`ZCode session was not opened by ${requestId}`);
  }
  return opened.persistence;
}

async function prompt(harness: Harness, id: string, input: ProviderPrompt["input"]): Promise<void> {
  await harness.connection.send({
    type: "session.prompt",
    sessionId: SESSION_ID,
    prompt: { clientMessageId: id, delivery: "auto", input },
  });
}

// Every reply reports 200 uncached, 600 cached, and 200 newly cached prompt tokens.
const REPLY_CACHE_METRIC = { label: "Cache (last reply)", value: "60%", tone: "ok" };

function isReplyCacheMetrics(event: ProviderEvent): boolean {
  return (
    event.type === "session.metrics" &&
    event.metrics.some(({ label }) => label === REPLY_CACHE_METRIC.label)
  );
}

function cronTools(requests: ModelRequest[]): string[] {
  return requests.flatMap(({ tools }) => tools.filter((name) => name.startsWith("Cron")));
}

describe("ZCode session E2E", () => {
  it(
    "keeps the Cron tools out of background result and /goal turns, and reports the cache of the last reply across a cold resume",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "zcode-open-"));
      const workDir = join(root, "work");
      mkdirSync(workDir, { recursive: true });
      const model = await startModelServer();
      const env = writeZCodeConfig(root, model.baseUrl);
      try {
        const first = await connect(env);
        let persistence: ProviderPersistence;
        try {
          persistence = await open(first, workDir, "open-1");
          const liveCache = first.waitEvent("the cache hit of a live reply", isReplyCacheMetrics);
          await prompt(first, "m-1", {
            type: "message",
            content: [{ type: "text", text: START_BACKGROUND }],
          });
          await model.waitFor("the background result turn", ({ body }) =>
            body.includes(BACKGROUND_RESULT),
          );
          expect(await liveCache).toEqual({
            type: "session.metrics",
            sessionId: SESSION_ID,
            metrics: [{ label: "Tokens", value: "200 \u2191 \u00B7 5 \u2193" }, REPLY_CACHE_METRIC],
          });
        } finally {
          await first.connection.close();
        }

        const second = await connect(env);
        try {
          await open(second, workDir, "open-2", persistence);
          // The restarted runtime has no totals yet, but ZCode keeps the cache of the last reply.
          expect(second.events.filter((event) => event.type === "session.metrics")).toEqual([
            { type: "session.metrics", sessionId: SESSION_ID, metrics: [REPLY_CACHE_METRIC] },
          ]);
          await prompt(second, "m-2", { type: "command", name: "goal", arguments: "Say done" });
          await model.waitFor("the /goal turn", ({ body }) => body.includes("Say done"));
        } finally {
          await second.connection.close();
        }

        expect(cronTools(model.requests)).toEqual([]);
        expect(new Set(model.requests.map(({ tools }) => tools.join(","))).size).toBe(1);
      } finally {
        await model.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
