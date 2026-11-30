import { dateLabel, type ExclusiveTour, type ExclusiveStop } from "@/lib/exclusiveTours";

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

  // Kopfbereich: bewusst nur Marke + Tourname.
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(...colors.primary);
  doc.text("e-cargo", 14, 17);
  doc.setTextColor(...colors.ink);
  doc.setFontSize(20);
  const title = doc.splitTextToSize(tour.name, 182);
  doc.text(title, 14, 27);
  let y = 27 + title.length * 8 + 3;
  doc.setDrawColor(...colors.border);
  doc.setLineWidth(0.4);
  doc.line(14, y, 196, y);
  y += 9;

  autoTable(doc, {
    startY: y,
    margin: { top: 14, bottom: 18, left: 14, right: 14 },
    head: [["#", "Empfänger & Anschrift", "Anzahl"]],
    body: [...stops].sort((a, b) => a.position - b.position).map(stop => [
      String(stop.position),
      [stop.empfaenger_name, stop.empfaenger_adresse, [stop.empfaenger_plz, stop.empfaenger_stadt].filter(Boolean).join(" ")].filter(Boolean).join("\n"),
      "",
    ]),
    theme: "grid",
    styles: {
      font: "helvetica", fontSize: 12, cellPadding: 4, overflow: "linebreak", valign: "top",
      minCellHeight: 22, textColor: colors.ink, fillColor: colors.paper, lineColor: colors.border,
    },
    headStyles: { fillColor: colors.primary, textColor: colors.paper, fontSize: 11, minCellHeight: 10 },
    columnStyles: {
      0: { cellWidth: 12, halign: "center" },
      1: { cellWidth: 118 },
      2: { cellWidth: 52 },
    },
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
