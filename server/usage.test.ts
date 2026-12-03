import { describe, expect, it } from "vitest";
import type { AccountProviderAuth } from "./auth/runtime-headers";
import { parseZaiUsage, pickZaiUsageSource } from "./usage";

describe("Z.ai subscription usage", () => {
  it("reports the five-hour and monthly tool quotas from their documented fields", () => {
    expect(
      parseZaiUsage({
        code: 200,
        success: true,
        data: {
          level: "max",
          limits: [
            { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, remaining: 99 },
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              percentage: 40,
              nextResetTime: 1_800_000_000_000,
            },
            { type: "TOKENS_LIMIT", unit: 3, number: 1, percentage: 70 },
          ],
        },
      }),
    ).toEqual({
      status: "available",
      planLabel: "GLM Coding Max",
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          shortLabel: "5h",
          durationSeconds: 18_000,
          usedPct: 40,
          remainingPct: 60,
          resetsAt: "2027-01-15T08:00:00.000Z",
          summary: true,
        },
        {
          id: "monthly_tools",
          label: "Monthly tool calls",
          shortLabel: "Tools",
          usedPct: 1,
          remainingPct: 99,
          resetsAt: null,
        },
      ],
    });
  });

  it("reports a weekly token quota when the plan returns one", () => {
    expect(
      parseZaiUsage({
        code: 200,
        data: {
          limits: [
            {
              type: "CREDIT_LIMIT",
              unit: 6,
              number: 1,
              percentage: 25,
              nextResetTime: 1_800_000_000_000,
            },
          ],
        },
      }),
    ).toEqual({
      status: "available",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          durationSeconds: 604_800,
          usedPct: 25,
          remainingPct: 75,
          resetsAt: "2027-01-15T08:00:00.000Z",
          summary: true,
        },
      ],
    });
  });

  it("picks the login that runs the session model, or the account login outside a session", () => {
    const accountAuth: AccountProviderAuth = { type: "oauth", family: "zai" };
    const both = { accountAuth, personal: { providerId: "zai-api", apiKey: "sk-desktop" } };
    const personalOnly = { accountAuth: null, personal: both.personal };

    expect(pickZaiUsageSource(both, undefined)).toBe("account");
    expect(pickZaiUsageSource(both, "account:zai-individual-coding-plan")).toBe("account");
    expect(pickZaiUsageSource(both, "zai-api")).toBe("personal");
    expect(pickZaiUsageSource(both, "account:bigmodel-individual-coding-plan")).toBe(null);
    expect(pickZaiUsageSource(personalOnly, undefined)).toBe("personal");
    expect(pickZaiUsageSource(personalOnly, "account:zai-individual-coding-plan")).toBe(null);
    expect(pickZaiUsageSource({ accountAuth: null, personal: null }, undefined)).toBe(null);
  });
});
