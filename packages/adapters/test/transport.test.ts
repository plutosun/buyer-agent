import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpCache, NSW_SPATIAL_SOURCE, OSM_SOURCE, createTransportAdapter, overpassQuery } from "../src/index.ts";
import { byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const responses = () => new Map([...recorded("transport"), ...recorded("osm")]);
const SOURCES = [NSW_SPATIAL_SOURCE.id, OSM_SOURCE.id];

describe("transport adapter on recorded responses", () => {
  it("measures the house's distance to the transmission line, main roads and the nearest station", async () => {
    const facts = await createTransportAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(f["infrastructure.transmission_line_distance"]!.value).toBe(204);
    expect(f["infrastructure.transmission_line_distance"]!.note).toMatch(/66kV/);
    // OSM splits roads into many ways: one entry per named road, unnamed pieces grouped by class.
    expect(f["transport.main_roads"]!.value).toEqual({
      within_m: 200,
      roads: [
        { name: "St Johns Road", ref: null, class: "secondary", distance_m: 59 },
        { name: null, ref: null, class: "secondary", distance_m: 118 },
      ],
    });
    expect(f["transport.rail_lines"]!.value).toEqual({ within_m: 200, lines: [] });
    expect(f["transport.nearest_station"]!.value).toEqual({ name: "Campbelltown", kind: "train", distance_m: 2637 });
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("finds the 132 kV line near the unit; the Overpass mirror did not answer for it", async () => {
    const facts = await createTransportAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    expect(f["infrastructure.transmission_line_distance"]!.value).toBe(467);
    expect(f["infrastructure.transmission_line_distance"]!.note).toMatch(/132kV/);
    expect(f["transport.nearest_station"]!.value).toBeNull();
    expect(f["transport.nearest_station"]!.note).toMatch(/could not be read through the Overpass mirror/);
  });

  it("asks Overpass for roads and rail within 200 m and stations within 5 km, in one query", () => {
    const q = overpassQuery({ lat: -34.0863891, lng: 150.8224159 });
    expect(q).toContain('way[highway~"^(motorway|trunk|primary|secondary)(_link)?$"](around:200,-34.086389,150.822416);');
    expect(q).toContain("nwr[railway=station](around:5000,-34.086389,150.822416);");
    expect(q.startsWith("[out:json][timeout:25];")).toBe(true);
  });
});

describe("transport adapter on edited or failing responses", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps the transmission line when the Overpass mirror fails, and says why", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-transport-"));
    copyFixtures(dir, ["transport"]);
    const http = new HttpCache(dir, { fetch: (async () => new Response("<html>504 Gateway Time-out</html>", { status: 504 })) as typeof fetch });
    const f = byKey(await createTransportAdapter(http).fetch(demoProperty("bradbury"), context("bradbury")));
    expect(f["infrastructure.transmission_line_distance"]!.value).toBe(204);
    expect(f["transport.main_roads"]!.value).toBeNull();
    expect(f["transport.main_roads"]!.note).toMatch(/it answered HTTP 504/);
  });

  it("skips light rail stops when looking for the nearest train or metro station", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-transport-"));
    copyFixtures(dir, ["transport", "osm"]);
    editFixtures(dir, "osm", () => true, (body) => {
      const json = JSON.parse(body) as { elements: { tags?: Record<string, string> }[] };
      for (const e of json.elements) if (e.tags?.name === "Campbelltown" && e.tags.railway === "station") e.tags.station = "light_rail";
      return JSON.stringify(json);
    });
    const f = byKey(await createTransportAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
    expect((f["transport.nearest_station"]!.value as { name: string }).name).not.toBe("Campbelltown");
  });

  it("says none when no transmission line is mapped within 500 m", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-transport-"));
    copyFixtures(dir, ["transport", "osm"]);
    editFixtures(dir, "transport", (u) => u.includes("150.82"), (body) => JSON.stringify({ ...JSON.parse(body), features: [] }));
    const f = byKey(await createTransportAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
    expect(f["infrastructure.transmission_line_distance"]!.value).toBe("none");
  });
});
