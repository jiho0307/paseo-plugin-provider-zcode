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
import { loadLocalZCodeMcpConfig, type ZCodeMcpConfig } from "../mcp-servers";
import type { ZCodeTransport } from "../transport/stdio";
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

/** A stdio MCP server with one tool, whatever protocol version ZCode asks for. */
const MCP_SERVER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "scratch-tools", version: "1.0.0" },
    });
  } else if (message.method === "tools/list") {
    reply({
      tools: [
        {
          name: "scratch_echo",
          description: "Echo a value",
          inputSchema: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
        },
      ],
    });
  } else if (message.method === "tools/call") {
    reply({
      content: [{ type: "text", text: String(message.params.arguments?.value ?? "") }],
    });
  }
});
`;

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
  let heldReplies: Array<() => void> | undefined;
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
      const stream = reply(`msg-${replies}`, content);
      function respond(): void {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(stream);
      }
      if (heldReplies) {
        heldReplies.push(respond);
      } else {
        respond();
      }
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
    /** Holds every reply from now on, until the returned function sends them. */
    holdReplies(): () => void {
      const held: Array<() => void> = [];
      heldReplies = held;
      return () => {
        heldReplies = undefined;
        for (const respond of held) respond();
      };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** ZCode's provider files, naming the local endpoint as an API key provider. */
function writeZCodeConfig(root: string, baseUrl: string, mcp: boolean): Record<string, string> {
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
      features: { memory: false, mcp, subagent: false, skill: false },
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
  transport: ZCodeTransport;
  events: ProviderEvent[];
  waitEvent(
    description: string,
    matches: (event: ProviderEvent) => boolean,
  ): Promise<ProviderEvent>;
}

async function connect(
  env: Record<string, string>,
  loadMcpConfig: (cwd: string) => ZCodeMcpConfig = () => ({
    enabled: false,
    servers: [],
    warnings: [],
  }),
): Promise<Harness> {
  let transport: ZCodeTransport | undefined;
  const provider = createZCodeProvider({
    async prepareTransport(prepared) {
      transport = prepared;
      attachHostReverseRpcResponders(prepared, {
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
    loadMcpConfig,
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.command",
      "session.persistence",
      "session.metrics",
      "permission",
    ],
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
  if (!transport) {
    throw new Error("The transport was not prepared");
  }
  return {
    connection,
    transport,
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
  mcpServers: Record<string, { type: "stdio"; command: string; args: string[] }> = {},
  history: "skip" | "replay" = "skip",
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
      mcpServers,
      settings: {},
      persist: true,
      model: MODEL,
      mode: "yolo",
    },
    ...(persistence ? { persistence } : {}),
    history,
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
      const env = writeZCodeConfig(root, model.baseUrl, false);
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

  it.each([
    {
      session: "a session without input",
      endedTurns: 0,
      runningTurns: 0,
      stored: false,
      report: "The session was ended to attach it, and opens again with your next message",
    },
    {
      session: "a session ZCode stored, once its turn ended",
      endedTurns: 1,
      runningTurns: 0,
      stored: true,
      report: "The session was ended to attach it, and opens again with your next message",
    },
    {
      session: "a session ZCode stored, while its turn runs",
      endedTurns: 0,
      runningTurns: 1,
      stored: true,
      report:
        "ZCode is still working in this session. It attaches the server once that work ends, and the session opens again with your next message",
    },
  ])(
    "asks to trust a workspace MCP server of $session, and attaches it from the next open of the session",
    async ({ endedTurns, runningTurns, stored, report }) => {
      const root = mkdtempSync(join(tmpdir(), "zcode-open-mcp-"));
      const workDir = join(root, "work");
      mkdirSync(workDir, { recursive: true });
      const serverScript = join(root, "mcp-server.mjs");
      writeFileSync(serverScript, MCP_SERVER);
      const configFile = join(workDir, "zcode.json");
      writeFileSync(
        configFile,
        JSON.stringify({
          mcp: {
            servers: {
              "scratch-tools": { type: "stdio", command: process.execPath, args: [serverScript] },
            },
          },
        }),
      );
      const model = await startModelServer();
      const env = writeZCodeConfig(root, model.baseUrl, true);
      const loadMcpConfig = (cwd: string) => loadLocalZCodeMcpConfig(cwd, env);
      const paseoServer: { type: "stdio"; command: string; args: string[] } = {
        type: "stdio",
        command: process.execPath,
        args: [serverScript],
      };
      const scratchTools = (request: ModelRequest) =>
        request.tools.filter((name) => name === "mcp__scratch-tools__scratch_echo");
      try {
        const first = await connect(env, loadMcpConfig);
        try {
          const notice = first.waitEvent("the notice", (event) => event.type === "session.notice");
          const request = first.waitEvent(
            "the trust request",
            (event) => event.type === "session.permission",
          );
          const persistence = await open(first, workDir, "open-1", undefined, {
            paseo: paseoServer,
          });
          expect(await notice).toEqual({
            type: "session.notice",
            sessionId: SESSION_ID,
            notice: {
              id: "zcode-mcp-config",
              severity: "warning",
              title: "Some ZCode MCP servers were not attached",
              description:
                'Workspace MCP server "scratch-tools" was not attached because ZCode does not trust it for this folder yet. Trust it in the trust request of this session',
            },
          });
          // The declaration as ZCode shows it, with the command line it would run.
          const declaration = JSON.stringify(
            { command: `${process.execPath} ${serverScript}`, cwd: workDir, env: [] },
            null,
            2,
          );
          expect(await request).toEqual({
            type: "session.permission",
            sessionId: SESSION_ID,
            request: {
              id: "zcode-workspace-mcp-trust",
              name: 'workspace MCP server "scratch-tools"',
              kind: "other",
              title: 'Trust workspace MCP server "scratch-tools" for this folder?',
              description: `Declared in ${configFile}. ZCode connects it in this folder only, from your next message.`,
              detail: {
                type: "plain_text",
                label: "Declaration",
                text: `scratch-tools (declared in ${configFile})\n${declaration}`,
                icon: "wrench",
              },
              actions: [
                {
                  id: "trust",
                  label: "Trust for this folder",
                  behavior: "allow",
                  variant: "primary",
                },
                { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
              ],
            },
          });

          function sendTurn(id: string): Promise<ProviderEvent> {
            const ended = first.waitEvent(
              `turn ${id} to end`,
              (event) => event.type === "session.turn" && event.state === "completed",
            );
            void prompt(first, id, {
              type: "message",
              content: [{ type: "text", text: "List your tools" }],
            });
            return ended;
          }

          await Promise.all(
            Array.from({ length: endedTurns }, (_, turn) => sendTurn(`m-${turn + 1}`)),
          );
          // The model holds its replies until the trust is reported, so a turn that started
          // before it still runs when the session reads whether it has work.
          const releaseReplies = model.holdReplies();
          const turnsStarted = Array.from({ length: runningTurns }, () =>
            first.waitEvent(
              "a turn to start",
              (event) => event.type === "session.turn" && event.state === "started",
            ),
          );
          const runningTurnsEnded = Array.from({ length: runningTurns }, (_, turn) =>
            sendTurn(`m-${endedTurns + turn + 1}`),
          );
          await Promise.all(turnsStarted);

          const before = first.events.length;
          const trustReported = first.waitEvent(
            "the trust report",
            (event) => event.type === "session.notice" && event.notice.id === "zcode-mcp-trust",
          );
          const closed = first.waitEvent(
            "the session to close",
            (event) => event.type === "session.closed",
          );
          await first.connection.send({
            type: "session.permission",
            sessionId: SESSION_ID,
            permissionId: "zcode-workspace-mcp-trust",
            response: { behavior: "allow", selectedActionId: "trust" },
          });
          await trustReported;
          releaseReplies();
          // A turn that ran when its session was trusted runs to its end first.
          await Promise.all(runningTurnsEnded);
          expect(model.requests.flatMap(scratchTools)).toEqual([]);
          await closed;
          expect(
            first.events
              .slice(before)
              .filter((event) =>
                ["session.permission_resolved", "session.notice", "session.closed"].includes(
                  event.type,
                ),
              ),
          ).toEqual([
            {
              type: "session.permission_resolved",
              sessionId: SESSION_ID,
              permissionId: "zcode-workspace-mcp-trust",
            },
            {
              type: "session.notice",
              sessionId: SESSION_ID,
              notice: {
                id: "zcode-mcp-trust",
                severity: "info",
                title: 'Workspace MCP server "scratch-tools" is trusted for this folder',
                description: report,
              },
            },
            { type: "session.closed", sessionId: SESSION_ID },
          ]);

          // What Paseo does with a session it was told ended: open it again from the same handle.
          const reopened = first.events.length;
          const handle = await open(first, workDir, "open-2", persistence, { paseo: paseoServer });
          expect(
            first.events
              .slice(reopened)
              .filter((event) => ["session.notice", "session.permission"].includes(event.type)),
          ).toEqual([]);
          // ZCode closed a session it never stored, so the handle Paseo holds names another one.
          const zcodeSessionId = (opened: ProviderPersistence) =>
            z.object({ data: z.object({ zcodeSessionId: z.string() }) }).parse(opened).data
              .zcodeSessionId;
          expect(zcodeSessionId(handle) === zcodeSessionId(persistence)).toBe(stored);
          await prompt(first, "m-2", {
            type: "message",
            content: [{ type: "text", text: "List your tools" }],
          });
          await model.waitFor("the tool of the trusted server", (request) =>
            Boolean(scratchTools(request).length),
          );
        } finally {
          await first.connection.close();
        }
      } finally {
        await model.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "replays a stored message at the time ZCode created it",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "zcode-open-time-"));
      const workDir = join(root, "work");
      mkdirSync(workDir, { recursive: true });
      const model = await startModelServer();
      const env = writeZCodeConfig(root, model.baseUrl, false);
      try {
        const sentAt = Date.now();
        const first = await connect(env);
        let persistence: ProviderPersistence;
        try {
          persistence = await open(first, workDir, "open-1");
          const completed = first.waitEvent(
            "the completed turn",
            (event) => event.type === "session.turn" && event.state === "completed",
          );
          await prompt(first, "m-1", {
            type: "message",
            content: [{ type: "text", text: "Remember the time" }],
          });
          await completed;
        } finally {
          await first.connection.close();
        }

        const reopenedAt = Date.now();
        const second = await connect(env);
        try {
          await open(second, workDir, "open-2", persistence, undefined, "replay");
          const [replayed] = second.events.flatMap((event) =>
            event.type === "timeline.item" && event.item.type === "user_message"
              ? [{ text: event.item.text, at: Date.parse(event.timestamp ?? "") }]
              : [],
          );
          expect(replayed?.text).toBe("Remember the time");
          expect(replayed?.at).toBeGreaterThanOrEqual(sentAt);
          expect(replayed?.at).toBeLessThanOrEqual(reopenedAt);
        } finally {
          await second.connection.close();
        }
      } finally {
        await model.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
