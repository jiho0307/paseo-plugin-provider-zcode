import { describe, expect, it } from "vitest";
import type { ZCodeMcpServer } from "./mcp-servers";
import { createFakeZCodeTransport } from "./provider-fixtures";
import {
  listUntrustedWorkspaceServers,
  trustWorkspaceServer,
  WORKSPACE_MCP_TRUST_REQUEST_ID,
  workspaceMcpTrustRequest,
} from "./workspace-mcp-trust";

const PASEO: ZCodeMcpServer = { name: "paseo", command: "paseo-mcp", args: [], env: [] };
const USER: ZCodeMcpServer = { name: "files", scope: "user", command: "fs-mcp", args: [], env: [] };
const WORKSPACE: ZCodeMcpServer = {
  name: "scratch-tools",
  scope: "workspace",
  command: "scratch",
  args: [],
  env: [],
};

const SCRATCH_REVIEW = {
  declarationDigest: "a".repeat(64),
  sourcePaths: ["/w/zcode.json"],
  display: '{\n  "command": "scratch",\n  "cwd": "/w",\n  "env": []\n}',
};
const SECOND_REVIEW = {
  declarationDigest: "b".repeat(64),
  sourcePaths: ["/w/.mcp.json"],
  display: '{\n  "type": "http",\n  "url": "https://example.com/mcp",\n  "headers": []\n}',
};

describe("listUntrustedWorkspaceServers", () => {
  it("names the workspace servers ZCode reported as untrusted with their declarations", async () => {
    const fake = createFakeZCodeTransport();
    fake.setMcpStatuses({
      "scratch-tools": { status: "untrusted", workspaceTrust: SCRATCH_REVIEW },
      "second-tools": { status: "disconnected", workspaceTrust: SECOND_REVIEW },
      "third-tools": { status: "untrusted" },
      files: { status: "untrusted", workspaceTrust: SCRATCH_REVIEW },
    });

    const untrusted = await listUntrustedWorkspaceServers(fake.transport, "/w", [
      PASEO,
      WORKSPACE,
      USER,
      { ...WORKSPACE, name: "second-tools" },
      { ...WORKSPACE, name: "third-tools" },
    ]);

    expect(untrusted).toEqual([
      { name: "scratch-tools", workspaceTrust: SCRATCH_REVIEW },
      { name: "third-tools" },
    ]);
    expect(fake.calls).toEqual([
      {
        method: "mcp/list",
        params: { workspace: { workspacePath: "/w", workspaceKey: "/w" }, mode: "status" },
      },
    ]);
  });

  it("asks ZCode nothing when no workspace server was sent", async () => {
    const fake = createFakeZCodeTransport();

    const untrusted = await listUntrustedWorkspaceServers(fake.transport, "/w", [PASEO, USER]);

    expect(untrusted).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe("trustWorkspaceServer", () => {
  it("asks ZCode to trust the declaration it reported for the server", async () => {
    const fake = createFakeZCodeTransport();

    const result = await trustWorkspaceServer(
      fake.transport,
      "/w",
      "scratch-tools",
      SCRATCH_REVIEW,
    );

    expect(result).toEqual({ accepted: true });
    expect(fake.calls).toEqual([
      {
        method: "workspace/mcp/trust",
        params: {
          workspace: { workspacePath: "/w", workspaceKey: "/w" },
          serverName: "scratch-tools",
          declarationDigest: SCRATCH_REVIEW.declarationDigest,
          trusted: true,
        },
      },
    ]);
  });

  it("reports a declaration ZCode no longer matches instead of throwing", async () => {
    const fake = createFakeZCodeTransport();
    fake.setMcpTrustResult({ accepted: false, reasonCode: "workspace_mcp_declaration_changed" });

    const result = await trustWorkspaceServer(
      fake.transport,
      "/w",
      "scratch-tools",
      SCRATCH_REVIEW,
    );

    expect(result).toEqual({ accepted: false, reasonCode: "workspace_mcp_declaration_changed" });
  });
});

describe("workspaceMcpTrustRequest", () => {
  it("asks for one server, naming the file that declares it", () => {
    expect(
      workspaceMcpTrustRequest("paseo-1", [
        { name: "scratch-tools", workspaceTrust: SCRATCH_REVIEW },
      ]),
    ).toEqual({
      type: "session.permission",
      sessionId: "paseo-1",
      request: {
        id: WORKSPACE_MCP_TRUST_REQUEST_ID,
        name: 'workspace MCP server "scratch-tools"',
        kind: "other",
        title: 'Trust workspace MCP server "scratch-tools" for this folder?',
        description:
          "Declared in /w/zcode.json. ZCode connects it in this folder only, from your next message.",
        detail: {
          type: "plain_text",
          label: "Declaration",
          text: 'scratch-tools (declared in /w/zcode.json)\n{\n  "command": "scratch",\n  "cwd": "/w",\n  "env": []\n}',
          icon: "wrench",
        },
        actions: [
          { id: "trust", label: "Trust for this folder", behavior: "allow", variant: "primary" },
          { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
        ],
      },
    });
  });

  it("asks for every server at once, with the declaration of each", () => {
    const event = workspaceMcpTrustRequest("paseo-1", [
      { name: "scratch-tools", workspaceTrust: SCRATCH_REVIEW },
      { name: "second-tools", workspaceTrust: SECOND_REVIEW },
    ]);

    expect(event).toEqual({
      type: "session.permission",
      sessionId: "paseo-1",
      request: {
        id: WORKSPACE_MCP_TRUST_REQUEST_ID,
        name: "2 workspace MCP servers",
        kind: "other",
        title: "Trust 2 workspace MCP servers for this folder?",
        description:
          "ZCode connects them in this folder only, from your next message. Each declaration names its file.",
        detail: {
          type: "plain_text",
          label: "Declarations",
          text: [
            'scratch-tools (declared in /w/zcode.json)\n{\n  "command": "scratch",\n  "cwd": "/w",\n  "env": []\n}',
            'second-tools (declared in /w/.mcp.json)\n{\n  "type": "http",\n  "url": "https://example.com/mcp",\n  "headers": []\n}',
          ].join("\n\n"),
          icon: "wrench",
        },
        actions: [
          { id: "trust", label: "Trust for this folder", behavior: "allow", variant: "primary" },
          { id: "deny", label: "Deny", behavior: "deny", variant: "danger" },
        ],
      },
    });
  });
});
