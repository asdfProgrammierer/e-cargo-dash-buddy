import { describe, expect, it } from "vitest";
import { applyEtaShift, computeEtaShiftMs } from "../../supabase/functions/_shared/eta-shift";

describe("dynamic route ETA shift", () => {
  const planned = "2026-12-03T13:00:00.000Z"; // 14:00 Berlin

  it("shifts remaining ETAs forward on 15 min delay at 3rd finished stop", () => {
    const actual = new Date("2026-12-03T13:15:00.000Z");
    const shiftMs = computeEtaShiftMs(3, planned, actual);
    expect(shiftMs).toBe(15 * 60_000);
    expect(applyEtaShift("2026-12-03T13:20:00.000Z", shiftMs!)).toBe("2026-12-03T13:35:00.000Z");
  });

  it("shifts remaining ETAs earlier when driver is 12 min ahead at 6th stop", () => {
    const actual = new Date("2026-12-03T12:48:00.000Z");
    const shiftMs = computeEtaShiftMs(6, planned, actual);
    expect(shiftMs).toBe(-12 * 60_000);
    expect(applyEtaShift("2026-12-03T13:30:00.000Z", shiftMs!)).toBe("2026-12-03T13:18:00.000Z");
  });

  it("does not shift on stops that are not multiples of 3", () => {
    const actual = new Date("2026-12-03T13:25:00.000Z");
    expect(computeEtaShiftMs(1, planned, actual)).toBeNull();
    expect(computeEtaShiftMs(2, planned, actual)).toBeNull();
    expect(computeEtaShiftMs(4, planned, actual)).toBeNull();
    expect(computeEtaShiftMs(5, planned, actual)).toBeNull();
  });

  it("ignores deviations below the 10 minute threshold", () => {
    expect(computeEtaShiftMs(3, planned, new Date("2026-12-03T13:09:00.000Z"))).toBeNull();
    expect(computeEtaShiftMs(3, planned, new Date("2026-12-03T12:51:00.000Z"))).toBeNull();
  });

  it("triggers at exactly 10 minutes early or late", () => {
    expect(computeEtaShiftMs(3, planned, new Date("2026-12-03T13:10:00.000Z"))).toBe(10 * 60_000);
    expect(computeEtaShiftMs(3, planned, new Date("2026-12-03T12:50:00.000Z"))).toBe(-10 * 60_000);
  });

  it("ignores missing ETA or stale multi-day differences", () => {
    expect(computeEtaShiftMs(3, null, new Date("2026-12-03T13:20:00.000Z"))).toBeNull();
    expect(computeEtaShiftMs(3, planned, new Date("2026-12-05T13:20:00.000Z"))).toBeNull();
  });
});