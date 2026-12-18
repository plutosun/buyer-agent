import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FactInput, MarketSaleInput } from "@ba/core";
import { FactStore } from "../src/index.ts";

const VG = "nsw-valuer-general";

function sale(propertyId: string, overrides: Partial<MarketSaleInput> = {}): MarketSaleInput {
  return {
    property_id: propertyId,
    source_id: VG,
    address: "4 CREIGAN RD, BRADBURY NSW 2560",
    price: 335000,
    contract_date: null,
    settlement_date: null,
    sale_date: "2025-09-05",
    area_m2: 542,
    strata: false,
    dealing_number: "AP589532",
    source_property_id: "2308085",
    distance_m: 21.4,
    lat: -34.0863,
    lng: 150.8222,
    captured_at: "2026-12-18T09:00:00.000Z",
    citations: [{ url: "https://maps.six.nsw.gov.au/x/query?a=1", quote: '"dealing":"AP589532"' }],
    ...overrides,
  };
}

describe("FactStore: sources, market sales and verifications", () => {
  let store: FactStore;
  let propertyId: string;

  beforeEach(async () => {
    store = FactStore.open(":memory:");
    await store.upsertSource({ id: VG, name: "NSW Valuer General", kind: "api", url: null, licence_note: null, tier: "official" });
    await store.upsertSource({ id: "osm", name: "OpenStreetMap", kind: "api", url: null, licence_note: "ODbL" });
    propertyId = (await store.upsertProperty({ slug: "p", address: "6 Creigan Road, Bradbury NSW" })).id;
  });
  afterEach(() => store.close());

  it("stores each source's tier, third_party when not given", async () => {
    expect((await store.getSource(VG))?.tier).toBe("official");
    expect((await store.getSource("osm"))?.tier).toBe("third_party");
    expect((await store.listSources()).map((s) => s.id)).toEqual(["nsw-valuer-general", "osm"]);
  });

  it("replaces one source's market sales for a property and returns them nearest first", async () => {
    await store.replaceMarketSales(propertyId, VG, [sale(propertyId), sale(propertyId, { distance_m: 5, dealing_number: "X1" })]);
    await store.replaceMarketSales(propertyId, VG, [
      sale(propertyId, { distance_m: 900, strata: true, dealing_number: "Y2" }),
      sale(propertyId, { distance_m: 30, dealing_number: "Y1" }),
    ]);
    const sales = await store.getMarketSales(propertyId);
    expect(sales.map((s) => [s.dealing_number, s.distance_m, s.strata])).toEqual([
      ["Y1", 30, false],
      ["Y2", 900, true],
    ]);
    expect(sales[0]!.citations[0]!.quote).toBe('"dealing":"AP589532"');
  });

  it("refuses a market sale filed under another property or source", async () => {
    await expect(store.replaceMarketSales(propertyId, "osm", [sale(propertyId)])).rejects.toThrow(/was given to/);
  });

  it("records verifications apart from the fact, and checks the fact exists", async () => {
    const input: FactInput = {
      property_id: propertyId,
      key: "land.area",
      value: 694.56,
      unit: "m2",
      source_id: VG,
      captured_at: "2026-12-18T09:00:00.000Z",
      method: "api",
      confidence: "high",
      citations: [{ url: "https://example.test/q" }],
    };
    const { added } = await store.addFacts([input]);
    const fact = added[0]!;
    await store.addVerification({
      property_id: propertyId,
      fact_id: fact.id,
      key: "land.area",
      action: "accepted",
      verified_by: "jason",
      verified_at: "2026-12-18T10:00:00.000Z",
    });
    expect((await store.getVerifications(propertyId)).map((v) => [v.fact_id, v.action])).toEqual([[fact.id, "accepted"]]);
    // The fact row is untouched.
    expect((await store.getFact(fact.id))?.verified_by).toBeNull();

    await expect(
      store.addVerification({
        property_id: propertyId,
        fact_id: fact.id,
        key: "planning.zone",
        action: "accepted",
        verified_by: "jason",
        verified_at: "2026-12-18T10:00:00.000Z",
      }),
    ).rejects.toThrow(/No fact/);
  });
});
