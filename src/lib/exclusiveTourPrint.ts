import { deliveryPercent, dateLabel, timeLabel, routeLabels, stopLabels, type ExclusiveTour, type ExclusiveStop } from "@/lib/exclusiveTours";

/** Export only the merchant projection, never the admin route-print query. */
export async function buildExclusiveTourPdf(tour: ExclusiveTour, stops: ExclusiveStop[]) {
  const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([
    import("jspdf"), import("jspdf-autotable"),
  ]);
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  // Resolve light-theme tokens for legible paper, independently of screen dark mode.
  const palette = document.createElement("div");
  palette.className = "light";
  document.body.append(palette);
  const tokenColor = (token: string): [number, number, number] => {
    const swatch = document.createElement("span");
    swatch.style.color = `hsl(var(--${token}))`;
    palette.append(swatch);
    const channels = getComputedStyle(swatch).color.match(/[\d.]+/g)?.slice(0, 3).map(Number);
    swatch.remove();
    if (!channels || channels.length !== 3) throw new Error("Druckfarben konnten nicht geladen werden.");
    return [channels[0], channels[1], channels[2]];
  };
  let colors: Record<"primary" | "ink" | "muted" | "paper" | "border", [number, number, number]>;
  try {
    colors = { primary: tokenColor("primary"), ink: tokenColor("foreground"), muted: tokenColor("muted-foreground"), paper: tokenColor("card"), border: tokenColor("border") };
  } finally {
    palette.remove();
  }
  doc.setProperties({ title: tour.name, subject: "Exklusivtour – Stopps", author: "e-cargo" });
  doc.setTextColor(...colors.primary);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(18);
  const title = doc.splitTextToSize(tour.name, 182);
  doc.text(title, 14, 18);
  let y = 18 + title.length * 7;
  doc.setFontSize(10);
  doc.text(routeLabels[tour.status], 14, y);
  y += 7;
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...colors.ink);
  doc.text(`${dateLabel(tour.datum)} · ${tour.start_time.slice(0, 5)} Uhr`, 14, y);
  y += 6;
  doc.text(`${tour.stops} Stopps · ${tour.parcels} Pakete`, 14, y);
  y += 6;
  doc.text(`${tour.delivered} von ${tour.stops} Stopps zugestellt (${deliveryPercent(tour)} %)`, 14, y);
  y += 4;
  doc.setFillColor(...colors.border);
  doc.rect(14, y, 182, 2, "F");
  doc.setFillColor(...colors.primary);
  doc.rect(14, y, 182 * Math.min(100, deliveryPercent(tour)) / 100, 2, "F");
  y += 8;
  if (tour.skipped > 0) { doc.text(`${tour.skipped} nicht zugestellt`, 14, y); y += 7; }
  autoTable(doc, {
    startY: y,
    margin: { top: 14, bottom: 18, left: 14, right: 14 },
    head: [["#", "Empfänger & Anschrift", "Sendung", "Status & Zeit"]],
    body: [...stops].sort((a, b) => a.position - b.position).map(stop => [
      String(stop.position),
      [stop.empfaenger_name, stop.empfaenger_adresse, [stop.empfaenger_plz, stop.empfaenger_stadt].filter(Boolean).join(" ")].filter(Boolean).join("\n"),
      `${stop.auftrags_nr}\n${stop.pakete} Pakete`,
      [stopLabels[stop.status], stop.delivered_at ? `Zugestellt um ${timeLabel(stop.delivered_at)} Uhr` : stop.eta && stop.status === "offen" ? `Geplant: ${timeLabel(stop.eta)} Uhr` : ""].filter(Boolean).join("\n"),
    ]),
    theme: "grid",
    styles: { font: "helvetica", fontSize: 9, cellPadding: 3, overflow: "linebreak", valign: "top", textColor: colors.ink, fillColor: colors.paper, lineColor: colors.border },
    headStyles: { fillColor: colors.primary, textColor: colors.paper },
    columnStyles: { 0: { cellWidth: 10 }, 1: { cellWidth: 76 }, 2: { cellWidth: 43 }, 3: { cellWidth: 53 } },
    rowPageBreak: "avoid",
  });
  if (stops.length === 0) doc.text("Keine Sendungen auf dieser Tour.", 14, y + 18);
  for (let page = 1; page <= doc.getNumberOfPages(); page++) {
    doc.setPage(page);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(...colors.muted);
    doc.text(`e-cargo · ${dateLabel(tour.datum)}`, 14, 289);
    doc.text(`Seite ${page} / ${doc.getNumberOfPages()}`, 196, 289, { align: "right" });
  }
  doc.autoPrint();
  return doc;
}