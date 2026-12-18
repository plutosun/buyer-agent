import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MarketSaleSchema } from "@ba/core";
import {
  HttpCache,
  NSW_VALUER_GENERAL_SOURCE,
  createSalesAdapter,
  parseArea,
  parseMoney,
  parseVgDate,
  windowStart,
} from "../src/index.ts";
import { NOW, byKey, context, copyFixtures, demoProperty, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const responses = () => new Map([...recorded("sales"), ...recorded("nsw-address")]);

describe("Valuer General text fields", () => {
  it("parses dates, money and areas as the layer writes them", () => {
    expect(parseVgDate("5 September 2019")).toBe("2019-09-05");
    expect(parseVgDate("28 September 2026")).toBe("2026-09-28");
    expect(parseVgDate("Sept 2019")).toBeNull();
    expect(parseMoney(" $13,802,400")).toBe(13_802_400);
    expect(parseMoney(null)).toBeNull();
    expect(parseArea("689.4 square metres")).toBe(689.4);
    expect(parseArea("1.03 hectares")).toBe(10_300);
    expect(windowStart(NOW)).toBe("2024-12-18");
  });
});

describe("sales adapter on recorded responses", () => {
  it("gives the house's last sale, land values and area, and stores nearby sales as market records", async () => {
    const { facts, marketSales } = await createSalesAdapter(offlineCache()).collect(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(f["sales.history"]!.value).toEqual([{ date: "2017-10-23", price: 545000, dealing: "AM941375", area_m2: 689.4 }]);
    expect(f["sales.land_value"]!.value).toBe(647000);
    expect(f["sales.land_value"]!.note).toMatch(/base date 2026-07-01/);
    expect((f["sales.land_value_history"]!.value as unknown[]).length).toBe(5);
    expect(f["land.area"]!.value).toBe(689.4);
    expect(f["strata.building_sales"]!.value).toBeNull();
    expectSourcedFacts(facts, responses(), [NSW_VALUER_GENERAL_SOURCE.id]);

    // The fixture keeps 46 of the live response's 700-odd sales (see trimmers.ts); its six 2024 sales are all before the window.
    expect(marketSales.length).toBe(40);
    const body = [...recorded("sales").values()].map((r) => r.body).join("\n");
    for (const input of marketSales) {
      const sale = MarketSaleSchema.parse(input);
      expect(sale.sale_date >= "2024-12-18" && sale.sale_date <= "2026-12-18").toBe(true);
      expect(sale.distance_m).toBeLessThanOrEqual(1500);
      expect(sale.source_property_id).not.toBe("3307685"); // the house itself
      expect(body).toContain(sale.citations[0]!.quote);
    }
    const distances = marketSales.map((s) => s.distance_m);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
  });

  it("records the strata buildings' latest sales and site land values, and leaves the unit's own unknown", async () => {
    const { facts, marketSales } = await createSalesAdapter(offlineCache()).collect(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    for (const key of ["sales.history", "sales.land_value", "land.area"]) {
      expect(f[key]!.value, key).toBeNull();
      expect(f[key]!.note).toMatch(/one record per strata building/);
    }
    expect(f["strata.building_sales"]!.value).toEqual([
      { propid: 3768264, unit: "31/459", date: "2026-09-28", price: 540000, dealing: "AW598893" },
      { propid: 3781370, unit: "9/459", date: "2024-11-22", price: 915000, dealing: "AU883788" },
    ]);
    const land = f["strata.building_land_values"]!.value as { propid: number; land_value: number; area_m2: number }[];
    expect(land.map((l) => [l.propid, l.land_value, l.area_m2])).toEqual([
      [3768264, 13_802_400, 10_300],
      [3781370, 1_000_674, 6886],
    ]);
    expectSourcedFacts(facts, responses(), [NSW_VALUER_GENERAL_SOURCE.id]);
    // The building's own recent unit sale is a comparable: it stays in the market records, once.
    expect(marketSales.filter((s) => s.dealing_number === "AW598893")).toHaveLength(1);
  });
});

describe("sales adapter search window", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A Valuation service with `near` sales inside 1.5 km and `wide` more out to 2.5 km. */
  function fakeService(near: number, wide: number, extra: { date: string; propid?: number }[] = []) {
    const requested: string[] = [];
    const sale = (i: number, date: string, dx: number, propid = 5000 + i) => ({
      attributes: {
        OBJECTID: 1000 + i,
        propid,
        dealing: `AX${String(i).padStart(6, "0")}`,
        house_no: String(i),
        street: "TEST STREET",
        suburb: "BRADBURY",
        postcode: 2560,
        price: 800000 + i,
        sale_date: date,
        area: 600,
        strata: 0,
        deal_props: 1,
      },
      geometry: { x: 150.8224159 + dx, y: -34.086389 },
    });
    const fetch = async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      let features: unknown[] = [];
      if (url.includes("/1/query") && url.includes("distance=")) {
        const radius = Number(new URL(url).searchParams.get("distance"));
        features = Array.from({ length: near }, (_, i) => sale(i, "1 March 2026", 0.005));
        features.push(...extra.map((e, i) => sale(900 + i, e.date, 0.001, e.propid)));
        if (radius > 1500) features.push(...Array.from({ length: wide }, (_, i) => sale(100 + i, "1 March 2026", 0.02)));
      }
      return new Response(JSON.stringify({ features }), { status: 200, headers: { "content-type": "application/json" } });
    };
    dir = mkdtempSync(join(tmpdir(), "ba-sales-"));
    copyFixtures(dir, ["nsw-address"]);
    return { http: new HttpCache(dir, { fetch: fetch as typeof globalThis.fetch }), requested };
  }

  it("widens to 2.5 km when 1.5 km finds fewer than 20 sales in 24 months", async () => {
    const { http, requested } = fakeService(5, 25);
    const { marketSales } = await createSalesAdapter(http).collect(demoProperty("bradbury"), context("bradbury"));
    expect(requested.filter((u) => u.includes("distance=1500"))).toHaveLength(1);
    expect(requested.filter((u) => u.includes("distance=2500"))).toHaveLength(1);
    expect(marketSales).toHaveLength(30);
    expect(marketSales.at(-1)!.note).toMatch(/within 2.5 km/);
  });

  it("does not widen with 20 sales, and keeps only the last 24 months and only other properties", async () => {
    const { http, requested } = fakeService(19, 25, [
      { date: "17 December 2024" },
      { date: "18 December 2024" },
      { date: "19 December 2026" },
      { date: "2 February 2026", propid: 3307685 }, // the house itself: its own sale, not a comparable
    ]);
    const { marketSales } = await createSalesAdapter(http).collect(demoProperty("bradbury"), context("bradbury"));
    expect(requested.some((u) => u.includes("distance=2500"))).toBe(false);
    const dates = marketSales.map((s) => s.sale_date);
    expect(dates).toContain("2024-12-18");
    expect(dates).not.toContain("2024-12-17");
    expect(dates).not.toContain("2026-12-19");
    expect(marketSales).toHaveLength(20);
    expect(marketSales.some((s) => s.source_property_id === "3307685")).toBe(false);
    // Only the years the window touches are asked for.
    const where = new URL(requested.find((u) => u.includes("distance=1500"))!).searchParams.get("where");
    expect(where).toBe("sale_date LIKE '% 2024' OR sale_date LIKE '% 2025' OR sale_date LIKE '% 2026'");
  });
});
