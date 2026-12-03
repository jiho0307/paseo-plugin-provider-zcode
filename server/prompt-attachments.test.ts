import { describe, expect, it } from "vitest";
import { renderPromptAttachmentAsText } from "./prompt-attachments";

describe("renderPromptAttachmentAsText", () => {
  it("renders plain text and text attachments as their text", () => {
    expect(renderPromptAttachmentAsText({ type: "text", text: "Hello ZCode" })).toBe("Hello ZCode");
    expect(
      renderPromptAttachmentAsText({
        type: "text",
        mimeType: "text/plain",
        contextKind: "chat_history",
        title: "Chat history",
        text: "<chat-history-summary>\nPrevious work\n</chat-history-summary>",
      }),
    ).toBe("<chat-history-summary>\nPrevious work\n</chat-history-summary>");
  });

  it("renders github_pr attachments", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 123,
        title: "Fix race in worktree setup",
        url: "https://github.com/getpaseo/paseo/pull/123",
        body: "PR body",
        baseRefName: "main",
        headRefName: "fix/worktree-race",
      }),
    ).toBe(
      [
        "GitHub PR #123: Fix race in worktree setup",
        "https://github.com/getpaseo/paseo/pull/123",
        "Base: main",
        "Head: fix/worktree-race",
        "",
        "PR body",
      ].join("\n"),
    );
  });

  it("renders forge_change_request attachments for known, unknown, and omitted forges", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge: "gitlab",
        number: 42,
        title: "Add MR support",
        url: "https://gitlab.com/org/repo/-/merge_requests/42",
        projectPath: "org/repo",
        baseRefName: "main",
        headRefName: "feat/mr",
        body: "MR body",
      }),
    ).toBe(
      [
        "GitLab MR !42: Add MR support",
        "https://gitlab.com/org/repo/-/merge_requests/42",
        "Project: org/repo",
        "Base: main",
        "Head: feat/mr",
        "",
        "MR body",
      ].join("\n"),
    );

    expect(
      renderPromptAttachmentAsText({
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge: "custom-forge",
        number: 7,
        title: "Custom change",
        url: "https://git.example.com/org/repo/pulls/7",
      }),
    ).toBe(
      ["custom-forge PR #7: Custom change", "https://git.example.com/org/repo/pulls/7"].join("\n"),
    );

    expect(
      renderPromptAttachmentAsText({
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        number: 9,
        title: "Untagged forge",
        url: "https://git.example.com/org/repo/pulls/9",
      }),
    ).toBe(["PR #9: Untagged forge", "https://git.example.com/org/repo/pulls/9"].join("\n"));
  });

  it("renders github_issue and forge_issue attachments", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 55,
        title: "Bug report",
        url: "https://github.com/getpaseo/paseo/issues/55",
      }),
    ).toBe(
      ["GitHub Issue #55: Bug report", "https://github.com/getpaseo/paseo/issues/55"].join("\n"),
    );

    expect(
      renderPromptAttachmentAsText({
        type: "forge_issue",
        mimeType: "application/paseo-forge-issue",
        forge: "gitea",
        number: 18,
        title: "Support Gitea",
        url: "https://gitea.com/org/repo/issues/18",
        projectPath: "org/repo",
        body: "Details here",
      }),
    ).toBe(
      [
        "Gitea Issue #18: Support Gitea",
        "https://gitea.com/org/repo/issues/18",
        "Project: org/repo",
        "",
        "Details here",
      ].join("\n"),
    );
  });

  it("renders review attachments with diff hunk context and target line marker", () => {
    expect(
      renderPromptAttachmentAsText({
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/tmp/repo",
        mode: "base",
        baseRef: "main",
        comments: [
          {
            filePath: "src/index.ts",
            side: "new",
            lineNumber: 42,
            body: "Please guard this nullable value.",
            context: {
              hunkHeader: "@@ -40,3 +40,4 @@",
              targetLine: {
                oldLineNumber: null,
                newLineNumber: 42,
                type: "add",
                content: "const value = maybeNull.name;",
              },
              lines: [
                {
                  oldLineNumber: 41,
                  newLineNumber: 41,
                  type: "context",
                  content: "const before = true;",
                },
                {
                  oldLineNumber: null,
                  newLineNumber: 42,
                  type: "add",
                  content: "const value = maybeNull.name;",
                },
              ],
            },
          },
        ],
      }),
    ).toBe(
      [
        "Paseo review attachment (base)",
        "CWD: /tmp/repo",
        "Base: main",
        "",
        "Comment 1: src/index.ts:new:42",
        "Please guard this nullable value.",
        "@@ -40,3 +40,4 @@",
        "  41 41  const before = true;",
        ">  - 42 +const value = maybeNull.name;",
      ].join("\n"),
    );
  });
});
