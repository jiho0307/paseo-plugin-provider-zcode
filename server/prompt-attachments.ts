import type { ProviderContent } from "@getpaseo/plugin/server/provider";

export type TextRenderableProviderContent = Exclude<
  ProviderContent,
  { type: "image" } | { type: "uploaded_file" }
>;

interface ForgeFormat {
  displayName: string;
  changeRequestAbbrev: string;
  changeRequestNumberPrefix: string;
  issueNumberPrefix: string;
}

const KNOWN_FORGES: Record<string, ForgeFormat> = {
  github: {
    displayName: "GitHub",
    changeRequestAbbrev: "PR",
    changeRequestNumberPrefix: "#",
    issueNumberPrefix: "#",
  },
  gitlab: {
    displayName: "GitLab",
    changeRequestAbbrev: "MR",
    changeRequestNumberPrefix: "!",
    issueNumberPrefix: "#",
  },
  gitea: {
    displayName: "Gitea",
    changeRequestAbbrev: "PR",
    changeRequestNumberPrefix: "#",
    issueNumberPrefix: "#",
  },
  forgejo: {
    displayName: "Forgejo",
    changeRequestAbbrev: "PR",
    changeRequestNumberPrefix: "#",
    issueNumberPrefix: "#",
  },
  codeberg: {
    displayName: "Codeberg",
    changeRequestAbbrev: "PR",
    changeRequestNumberPrefix: "#",
    issueNumberPrefix: "#",
  },
};

const REVIEW_LINE_MARKERS = {
  add: "+",
  remove: "-",
  context: " ",
} as const;

function resolveForgeFormat(forge: string | undefined): ForgeFormat {
  const normalized = forge?.trim() ?? "";
  if (normalized.length === 0) {
    return {
      displayName: "",
      changeRequestAbbrev: "PR",
      changeRequestNumberPrefix: "#",
      issueNumberPrefix: "#",
    };
  }
  return (
    KNOWN_FORGES[normalized] ?? {
      displayName: normalized,
      changeRequestAbbrev: "PR",
      changeRequestNumberPrefix: "#",
      issueNumberPrefix: "#",
    }
  );
}

interface ChangeRequestInput {
  forge?: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
  baseRefName?: string | null;
  headRefName?: string | null;
}

function renderChangeRequestAttachment(input: ChangeRequestInput): string {
  const forge = resolveForgeFormat(input.forge);
  const labelPrefix = forge.displayName ? `${forge.displayName} ` : "";
  const lines = [
    `${labelPrefix}${forge.changeRequestAbbrev} ${forge.changeRequestNumberPrefix}${input.number}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.baseRefName) {
    lines.push(`Base: ${input.baseRefName}`);
  }
  if (input.headRefName) {
    lines.push(`Head: ${input.headRefName}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

interface IssueInput {
  forge?: string;
  number: number;
  title: string;
  url: string;
  body?: string | null;
  projectPath?: string;
}

function renderIssueAttachment(input: IssueInput): string {
  const forge = resolveForgeFormat(input.forge);
  const labelPrefix = forge.displayName ? `${forge.displayName} ` : "";
  const lines = [
    `${labelPrefix}Issue ${forge.issueNumberPrefix}${input.number}: ${input.title}`,
    input.url,
  ];
  if (input.projectPath) {
    lines.push(`Project: ${input.projectPath}`);
  }
  if (input.body) {
    lines.push("", input.body);
  }
  return lines.join("\n");
}

function padLineNumber(lineNumber: number | null): string {
  return (lineNumber?.toString() ?? "-").padStart(2);
}

/**
 * Mirrors Paseo's internal `renderPromptAttachmentAsText` for text-based prompt attachments,
 * which `@getpaseo/plugin` does not export to external providers.
 * See docs/decisions/0009-replicate-paseo-formatters.md.
 */
export function renderPromptAttachmentAsText(content: TextRenderableProviderContent): string {
  switch (content.type) {
    case "text":
      return content.text;
    case "forge_change_request":
      return renderChangeRequestAttachment({
        forge: content.forge,
        number: content.number,
        title: content.title,
        url: content.url,
        body: content.body,
        projectPath: content.projectPath,
        baseRefName: content.baseRefName,
        headRefName: content.headRefName,
      });
    case "github_pr":
      return renderChangeRequestAttachment({
        forge: "github",
        number: content.number,
        title: content.title,
        url: content.url,
        body: content.body,
        baseRefName: content.baseRefName,
        headRefName: content.headRefName,
      });
    case "forge_issue":
      return renderIssueAttachment({
        forge: content.forge,
        number: content.number,
        title: content.title,
        url: content.url,
        body: content.body,
        projectPath: content.projectPath,
      });
    case "github_issue":
      return renderIssueAttachment({
        forge: "github",
        number: content.number,
        title: content.title,
        url: content.url,
        body: content.body,
      });
    case "review": {
      const lines = [`Paseo review attachment (${content.mode})`, `CWD: ${content.cwd}`];
      if (content.baseRef) {
        lines.push(`Base: ${content.baseRef}`);
      }
      content.comments.forEach((comment, index) => {
        lines.push(
          "",
          `Comment ${index + 1}: ${comment.filePath}:${comment.side}:${comment.lineNumber}`,
          comment.body,
          comment.context.hunkHeader,
        );
        const target = comment.context.targetLine;
        for (const line of comment.context.lines) {
          const isTarget =
            line.oldLineNumber === target.oldLineNumber &&
            line.newLineNumber === target.newLineNumber &&
            line.type === target.type &&
            line.content === target.content;
          const prefix = isTarget ? "> " : "  ";
          const oldLn = padLineNumber(line.oldLineNumber);
          const newLn = padLineNumber(line.newLineNumber);
          lines.push(`${prefix}${oldLn} ${newLn} ${REVIEW_LINE_MARKERS[line.type]}${line.content}`);
        }
      });
      return lines.join("\n");
    }
    default: {
      const exhaustive: never = content;
      throw new Error(`Unsupported prompt content type: ${String(exhaustive)}`);
    }
  }
}
