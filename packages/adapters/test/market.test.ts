import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DownloadStore, HttpCache, NSW_RENTAL_BOND_SOURCE, RBA_SOURCE, createMarketAdapter, excelDate, median, parseRbaDate, readZip } from "../src/index.ts";
import { DOWNLOAD_FIXTURES, NOW, addressFacts, byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const SOURCES = [RBA_SOURCE.id, NSW_RENTAL_BOND_SOURCE.id];
const BOND_META = JSON.parse(readFileSync(join(DOWNLOAD_FIXTURES, "rental-bond", "meta.json"), "utf8")) as { url: string; file: string };

/** The recorded RBA response plus the bond workbook, as the text quotes come from. */
function responses() {
  const map = new Map<string, { body: string }>(recorded("market"));
  const zip = readZip(readFileSync(join(DOWNLOAD_FIXTURES, "rental-bond", BOND_META.file)));
  map.set(BOND_META.url, { body: [...zip.values()].map((e) => e.read().toString("utf8")).join("\n") });
  return map;
}

interface Rents {
  area: string;
  period: string;
  all: { median_weekly_rent: number; bonds: number };
  by_type: { dwelling_type: string; bedrooms: number | null; median_weekly_rent: number; bonds: number }[];
}

describe("helpers", () => {
  it("reads RBA dates, Excel dates and medians", () => {
    expect(parseRbaDate("04-Nov-2026")).toBe("2026-11-04");
    expect(parseRbaDate("Series ID")).toBeNull();
    expect(excelDate(46328)).toBe("2026-11-02");
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe("market adapter", () => {
  it("gives the cash rate and every change in the last 12 months, including one the table's change column leaves blank", async () => {
    const facts = await createMarketAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const rate = byKey(facts)["market.cash_rate"]!;
    expect(rate.value).toEqual({
      area: "Australia",
      rate_pct: 4.85,
      as_of: "2026-12-17",
      changes_12m: [
        { date: "2026-02-04", change_pct_points: 0.25, rate_pct: 3.85 },
        { date: "2026-03-18", change_pct_points: 0.25, rate_pct: 4.1 },
        { date: "2026-05-06", change_pct_points: 0.25, rate_pct: 4.35 },
        { date: "2026-09-30", change_pct_points: 0.25, rate_pct: 4.6 },
        { date: "2026-11-04", change_pct_points: 0.25, rate_pct: 4.85 },
      ],
    });
    expect(rate.note).toContain("blank on 2026-09-30");
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("counts the 12 months back from today", async () => {
    const later = { ...context("bradbury"), now: new Date("2027-03-01T00:00:00.000Z") };
    const rate = byKey(await createMarketAdapter(offlineCache()).fetch(demoProperty("bradbury"), later))["market.cash_rate"]!;
    const changes = (rate.value as { changes_12m: { date: string }[] }).changes_12m.map((c) => c.date);
    expect(changes).toEqual(["2026-03-18", "2026-05-06", "2026-09-30", "2026-11-04"]);
  });

  it("gives the median rent of the latest month's bonds in the house's postcode, by type and bedrooms", async () => {
    const facts = await createMarketAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const rent = byKey(facts)["market.rent_median"]!;
    const value = rent.value as unknown as Rents;
    expect(value.area).toBe("postcode 2560");
    expect(value.period).toBe("2026-11-02 to 2026-11-30");
    expect(value.all).toEqual({ median_weekly_rent: 595, bonds: 220 });
    expect(value.by_type).toContainEqual({ dwelling_type: "House", bedrooms: 3, median_weekly_rent: 600, bonds: 71 });
    expect(value.by_type).toContainEqual({ dwelling_type: "Flat/unit", bedrooms: 3, median_weekly_rent: 617.5, bonds: 4 });
    expect(rent.method).toBe("document_extract");
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("matches the postcode column only, and orders bedrooms with studios first and unknown last", async () => {
    const facts = await createMarketAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const value = byKey(facts)["market.rent_median"]!.value as unknown as Rents;
    expect(value.area).toBe("postcode 2150");
    // The fixture also holds other postcodes' bonds at $2,150 a week.
    expect(value.all).toEqual({ median_weekly_rent: 680, bonds: 312 });
    const flats = value.by_type.filter((g) => g.dwelling_type === "Flat/unit");
    expect(flats.map((g) => g.bedrooms)).toEqual([0, 1, 2, 3, 4, null]);
    expect(flats[2]).toEqual({ dwelling_type: "Flat/unit", bedrooms: 2, median_weekly_rent: 712.5, bonds: 178 });
  });

  it("says which command fetches the bond workbook, and needs the postcode", async () => {
    const empty = mkdtempSync(join(tmpdir(), "ba-market-"));
    try {
      const noDownload = { facts: addressFacts("bradbury"), now: NOW, downloads: new DownloadStore(empty), env: {} };
      let f = byKey(await createMarketAdapter(offlineCache()).fetch(demoProperty("bradbury"), noDownload));
      expect(f["market.rent_median"]!.value).toBeNull();
      expect(f["market.rent_median"]!.note).toContain("ba data fetch rental-bond");
      expect(f["market.cash_rate"]!.value).not.toBeNull();

      const noPostcode = { ...context("bradbury"), facts: addressFacts("bradbury").filter((x) => x.key !== "address.postcode") };
      f = byKey(await createMarketAdapter(offlineCache()).fetch(demoProperty("bradbury"), noPostcode));
      expect(f["market.rent_median"]!.note).toContain("address.postcode");

      const elsewhere = { ...context("bradbury"), facts: addressFacts("bradbury").map((x) => (x.key === "address.postcode" ? { ...x, value: "2999" } : x)) };
      f = byKey(await createMarketAdapter(offlineCache()).fetch(demoProperty("bradbury"), elsewhere));
      expect(f["market.rent_median"]!.value).toBeNull();
      expect(f["market.rent_median"]!.note).toContain("No bonds lodged for postcode 2999");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("is unknown when the RBA table loses its cash rate column", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ba-market-"));
    try {
      copyFixtures(dir, ["market"]);
      expect(editFixtures(dir, "market", (u) => u.includes("f1-data"), (b) => b.replace("Title,Cash Rate Target,", "Title,Something else,"))).toBe(1);
      const f = byKey(await createMarketAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
      expect(f["market.cash_rate"]!.value).toBeNull();
      expect(f["market.cash_rate"]!.note).toContain("no Cash Rate Target column");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
