/** Missing email in older offline caches also counts as no email. */
export function needsNotificationCard(email: string | null | undefined): boolean {
  return !email?.trim();
}