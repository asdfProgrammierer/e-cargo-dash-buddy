export interface ExclusiveTour {
  id: string;
  name: string;
  datum: string;
  start_time: string;
  status: "geplant" | "aktiv" | "abgeschlossen";
  stops: number;
  delivered: number;
  skipped: number;
  parcels: number;
}

export interface ExclusiveStop {
  id: string;
  position: number;
  status: "offen" | "erledigt" | "uebersprungen";
  eta: string | null;
  delivered_at: string | null;
  auftrags_nr: string;
  empfaenger_name: string;
  empfaenger_adresse: string | null;
  empfaenger_plz: string | null;
  empfaenger_stadt: string;
  pakete: number;
}

export function deliveryPercent(tour: Pick<ExclusiveTour, "stops" | "delivered">) {
  return tour.stops > 0 ? Math.round(tour.delivered / tour.stops * 100) : 0;
}

export const routeLabels = { geplant: "Geplant", aktiv: "Unterwegs", abgeschlossen: "Abgeschlossen" };
export const stopLabels = { offen: "Offen", erledigt: "Zugestellt", uebersprungen: "Nicht zugestellt" };
export const dateLabel = (date: string) => new Intl.DateTimeFormat("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" }).format(new Date(`${date}T12:00:00+01:00`));
export const timeLabel = (date: string) => new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" }).format(new Date(date));