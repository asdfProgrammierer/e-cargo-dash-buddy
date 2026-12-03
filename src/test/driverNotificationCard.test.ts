import { describe, expect, it } from "vitest";
import { needsNotificationCard } from "@/lib/driverNotificationCard";

describe("notification card reminder", () => {
  it("requires a card only when the recipient has no email", () => {
    expect(needsNotificationCard(null)).toBe(true);
    expect(needsNotificationCard(undefined)).toBe(true);
    expect(needsNotificationCard("")).toBe(true);
    expect(needsNotificationCard("   ")).toBe(true);
    expect(needsNotificationCard("kunde@example.de")).toBe(false);
    expect(needsNotificationCard(" kunde@example.de ")).toBe(false);
  });
});