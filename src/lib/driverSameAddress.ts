// Erkennt weitere offene Stopps an derselben Adresse, damit der Fahrer
// alle Pakete auf einmal mitnimmt statt zweimal zu laufen.
type AddrStop = {
  id: string;
  status: string;
  order: { empfaenger_adresse?: string | null; empfaenger_plz?: string | null; pakete?: number | null } | null;
};

export function addressKey(o: AddrStop["order"]): string | null {
  if (!o?.empfaenger_adresse) return null;
  const street = o.empfaenger_adresse
    .toLowerCase()
    .replace(/straße/g, "str")
    .replace(/strasse/g, "str")
    .replace(/[^a-z0-9äöü]/g, "");
  if (!street) return null;
  return `${street}|${(o.empfaenger_plz ?? "").trim()}`;
}

const isOpen = (s: AddrStop) => s.status !== "erledigt" && s.status !== "uebersprungen";

/** Andere offene Stopps mit derselben Adresse wie `stop`. */
export function sameAddressStops<T extends AddrStop>(stops: T[], stop: T): T[] {
  const key = addressKey(stop.order);
  if (!key || !isOpen(stop)) return [];
  return stops.filter((s) => s.id !== stop.id && isOpen(s) && addressKey(s.order) === key);
}

/** Gesamtzahl der Pakete für diese Adresse (inkl. des Stopps selbst). */
export function totalParcels<T extends AddrStop>(stop: T, others: T[]): number {
  return [stop, ...others].reduce((n, s) => n + (s.order?.pakete ?? 1), 0);
}
