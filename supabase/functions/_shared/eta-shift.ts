export const ETA_SHIFT_EVERY_N_STOPS = 3;
export const ETA_SHIFT_THRESHOLD_MINUTES = 10;
export const ETA_SHIFT_MAX_HOURS = 12;

/**
 * Computes the ETA shift in milliseconds after a stop is finished.
 * Returns null when no shift should be applied:
 * - finishedCount is not a positive multiple of 3
 * - plannedEtaIso is missing or invalid
 * - |actual - planned| < 10 minutes
 * - |actual - planned| > 12 hours (guard against stale/multi-day edits)
 */
export function computeEtaShiftMs(
  finishedCount: number,
  plannedEtaIso: string | null | undefined,
  actualTime: Date,
): number | null {
  if (finishedCount <= 0 || finishedCount % ETA_SHIFT_EVERY_N_STOPS !== 0) {
    return null;
  }
  if (!plannedEtaIso) return null;
  const plannedMs = new Date(plannedEtaIso).getTime();
  const actualMs = actualTime.getTime();
  if (Number.isNaN(plannedMs) || Number.isNaN(actualMs)) return null;

  const deltaMs = actualMs - plannedMs;
  const absDeltaMs = Math.abs(deltaMs);
  if (absDeltaMs < ETA_SHIFT_THRESHOLD_MINUTES * 60_000) return null;
  if (absDeltaMs > ETA_SHIFT_MAX_HOURS * 3600_000) return null;

  return Math.round(deltaMs / 60_000) * 60_000;
}

export function applyEtaShift(etaIso: string | null | undefined, shiftMs: number): string | null {
  if (!etaIso) return null;
  const ms = new Date(etaIso).getTime();
  if (Number.isNaN(ms)) return null;
  return new Date(ms + shiftMs).toISOString();
}