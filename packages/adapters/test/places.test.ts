import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpCache, OSM_SOURCE, createPlacesAdapter, type PlaceList } from "../src/index.ts";
import { byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

describe("places adapter on the recorded Overpass response", () => {
  it("counts the house's everyday places within 2 km, with the nearest few", async () => {
    const facts = await createPlacesAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    const value = (key: string) => f[key]!.value as unknown as PlaceList;
    // Every supermarket is listed, not just three, so a later step can read the names.
    expect(value("places.supermarkets").count).toBe(4);
    expect(value("places.supermarkets").nearest.map((s) => s.name)).toEqual(["Bottle shop", "IGA", "Tobacconist", "Aldi"]);
    expect(value("places.parks").count).toBe(27);
    expect(value("places.parks").nearest).toHaveLength(3);
    expect(value("places.parks").nearest[1]).toEqual({ name: "Bow Bowing Reserve", distance_m: 276 });
    expect(value("places.pharmacies").nearest[0]).toEqual({ name: "Chemist Warehouse", distance_m: 576 });
    expect(value("places.gps").count).toBe(0);
    expect(value("places.places_of_worship").nearest[0]).toEqual({ name: "Sherwood Hills Baptist Church", distance_m: 824, religion: "christian" });
    expect((f["places.nearby"]!.value as { counts: Record<string, number> }).counts).toMatchObject({ supermarket: 4, park: 27, GP: 0 });
    expectSourcedFacts(facts, recorded("osm"), [OSM_SOURCE.id]);
  });

  it("leaves the unit's places unknown, with the reason, when OSM could not be read", async () => {
    const facts = await createPlacesAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    expect(facts.every((f) => f.value === null && /Overpass mirror/.test(f.note ?? ""))).toBe(true);
    expect(facts).toHaveLength(10);
  });
});

describe("places adapter on an edited response", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("counts a place mapped twice (a node and an outline) once, and leaves out what is beyond 2 km", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-places-"));
    copyFixtures(dir, ["osm"]);
    editFixtures(dir, "osm", () => true, (body) => {
      const json = JSON.parse(body) as { elements: { type: string; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }[] };
      const iga = json.elements.find((e) => e.tags?.name === "IGA")!;
      const at = iga.center ?? { lat: iga.lat!, lon: iga.lon! };
      json.elements.push({ type: "way", id: 999_000_001, center: { lat: at.lat + 0.0001, lon: at.lon }, tags: { shop: "supermarket", name: "IGA" } });
      json.elements.push({ type: "node", id: 999_000_002, lat: -34.12, lon: 150.82, tags: { shop: "supermarket", name: "Far Away Grocer" } });
      return JSON.stringify(json);
    });
    const f = byKey(await createPlacesAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
    const supermarkets = f["places.supermarkets"]!.value as unknown as PlaceList;
    expect(supermarkets.count).toBe(4);
    expect(supermarkets.nearest.map((s) => s.name)).not.toContain("Far Away Grocer");
  });
});
