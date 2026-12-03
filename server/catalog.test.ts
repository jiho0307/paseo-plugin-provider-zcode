import { describe, expect, it } from "vitest";
import { DEFAULT_ZCODE_MODES } from "./catalog";

describe("DEFAULT_ZCODE_MODES", () => {
  it("offers the ZCode desktop permission modes with their desktop labels", () => {
    expect(DEFAULT_ZCODE_MODES).toEqual([
      {
        id: "build",
        label: "Ask before changes",
        description: "Ask before file changes.",
        icon: "Shield",
        colorTier: "safe",
      },
      {
        id: "guarded",
        label: "Autonomous mode",
        description: "Ask when there's risk",
        icon: "ShieldCheck",
        colorTier: "moderate",
      },
      {
        id: "yolo",
        label: "Full access",
        description: "Run with fewer confirmations.",
        icon: "ShieldOff",
        colorTier: "dangerous",
        isUnattended: true,
      },
    ]);
  });
});
