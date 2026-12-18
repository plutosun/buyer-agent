import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpCache, NSW_PLANNING_SOURCE, NSW_SPATIAL_SOURCE, createPlanningAdapter } from "../src/index.ts";
import { byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const responses = () => new Map([...recorded("planning"), ...recorded("nsw-address")]);
const SOURCES = [NSW_PLANNING_SOURCE.id, NSW_SPATIAL_SOURCE.id];

describe("planning adapter on recorded responses", () => {
  it("reads the house's LEP controls, with no FSR on its map", async () => {
    const facts = await createPlanningAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(Object.keys(f).sort()).toEqual([
      "planning.epi",
      "planning.fsr",
      "planning.height_m",
      "planning.heritage_conservation_area",
      "planning.heritage_item",
      "planning.heritage_nearby",
      "planning.min_lot_size_m2",
      "planning.zone",
    ]);
    expect(f["planning.epi"]!.value).toBe("Campbelltown Local Environmental Plan 2015");
    expect(f["planning.zone"]!.value).toEqual({ code: "R2", name: "Low Density Residential" });
    expect(f["planning.height_m"]!.value).toBe(8.5);
    expect(f["planning.height_m"]!.unit).toBe("m");
    expect(f["planning.min_lot_size_m2"]!.value).toBe(500);
    // The point is outside every FSR area, but the layer has the LEP's FSR map: "none", not unknown.
    expect(f["planning.fsr"]!.value).toBe("none");
    expect(f["planning.fsr"]!.note).toMatch(/holds \d+ floor space ratio features for this LEP/);
    expect(f["planning.heritage_item"]!.value).toEqual({ status: "none" });
    expect(f["planning.heritage_conservation_area"]!.value).toEqual({ status: "none" });
    expect(f["planning.heritage_nearby"]!.value).toEqual({ within_m: 100, items: [] });
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("reads the unit's controls and the heritage within 100 m of the strata footprint", async () => {
    const facts = await createPlanningAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    expect(f["planning.epi"]!.value).toBe("Parramatta Local Environmental Plan 2023");
    expect(f["planning.zone"]!.value).toEqual({ code: "MU1", name: "Mixed Use" });
    expect(f["planning.fsr"]!.value).toBe(5);
    expect(f["planning.height_m"]!.value).toBe(40);
    expect(f["planning.min_lot_size_m2"]!.value).toBe("none");
    expect(f["planning.heritage_item"]!.value).toEqual({ status: "none" });

    const nearby = f["planning.heritage_nearby"]!.value as { within_m: number; items: { id: string | null; name: string | null; distance_m: number }[] };
    expect(nearby.within_m).toBe(100);
    expect(nearby.items.map((i) => i.distance_m)).toEqual([17, 21, 31, 33, 43, 69, 94]);
    expect(nearby.items[0]!.name).toMatch(/North Parramatta Conservation Area/);
    expect(nearby.items.find((i) => i.id === "I315")?.name).toMatch(/Norfolk House/);
    // Sorted nearest first and all within the radius.
    expect(nearby.items.every((i) => i.distance_m <= 100)).toBe(true);
    expectSourcedFacts(facts, responses(), SOURCES);
  });
});

describe("planning adapter when a layer has no map for the LEP", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("says unknown, never none, when the point misses and the layer holds nothing for the LEP", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-planning-"));
    copyFixtures(dir, ["planning", "nsw-address"]);
    // The FSR layer's count for Campbelltown LEP 2015 comes back 0.
    const changed = editFixtures(
      dir,
      "planning",
      (url) => url.includes("/MapServer/4/query") && url.includes("returnCountOnly=true"),
      (body) => body.replace(/"count":\s*\d+/, '"count":0'),
    );
    expect(changed).toBeGreaterThan(0);

    const facts = await createPlanningAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury"));
    const fsr = byKey(facts)["planning.fsr"]!;
    expect(fsr.value).toBeNull();
    expect(fsr.method).toBe("not_found");
    expect(fsr.note).toMatch(/no data for Campbelltown Local Environmental Plan 2015/);
    // The other layers are unaffected.
    expect(byKey(facts)["planning.height_m"]!.value).toBe(8.5);
  });

  it("returns unknowns citing the LEP query when no LEP applies at the point", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-planning-"));
    copyFixtures(dir, ["planning", "nsw-address"]);
    editFixtures(
      dir,
      "planning",
      (url) => url.includes("/MapServer/1/query"),
      (body) => JSON.stringify({ ...JSON.parse(body), features: [] }),
    );
    const facts = await createPlanningAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury"));
    expect(facts).toHaveLength(8);
    expect(facts.every((f) => f.value === null && f.method === "not_found")).toBe(true);
    expect(facts[0]!.sources_tried).toEqual([NSW_PLANNING_SOURCE.id]);
    expect(facts[0]!.citations[0]!.url).toContain("/MapServer/1/query");
  });
});
