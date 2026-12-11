import { describe, it, expect } from "vitest";
import { sameAddressStops, totalParcels } from "@/lib/driverSameAddress";

const mk = (id: string, adr: string, plz = "44866", status = "offen", pakete = 1) => ({
  id, status, order: { empfaenger_adresse: adr, empfaenger_plz: plz, pakete },
});

describe("sameAddressStops", () => {
  it("findet weitere offene Stopps an derselben Adresse", () => {
    const a = mk("a", "Martin-Lang-Str. 14"), b = mk("b", "Martin-Lang-Straße 14"), c = mk("c", "Andere Str. 1");
    expect(sameAddressStops([a, b, c], a).map((s) => s.id)).toEqual(["b"]);
    expect(totalParcels(a, [b])).toBe(2);
  });
  it("ignoriert erledigte Stopps und andere Postleitzahlen", () => {
    const a = mk("a", "Hauptstr. 1"), b = mk("b", "Hauptstr. 1", "44866", "erledigt"), c = mk("c", "Hauptstr. 1", "44801");
    expect(sameAddressStops([a, b, c], a)).toEqual([]);
  });
  it("unterscheidet Hausnummern", () => {
    expect(sameAddressStops([mk("a", "Hauptstr. 1"), mk("b", "Hauptstr. 11")], mk("a", "Hauptstr. 1"))).toEqual([]);
  });
});
