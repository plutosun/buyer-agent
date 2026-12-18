import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpCache, NSW_PLANNING_SOURCE, createHazardsAdapter } from "../src/index.ts";
import { byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const responses = () => new Map([...recorded("hazards"), ...recorded("planning"), ...recorded("nsw-address")]);
const SOURCES = [NSW_PLANNING_SOURCE.id];
const KEYS = ["hazard.acid_sulfate", "hazard.aircraft_noise", "hazard.bushfire", "hazard.coastal", "hazard.flood"];

describe("hazards adapter on recorded responses", () => {
  it("says none only where the layer's map is shown to cover the house, and unknown elsewhere", async () => {
    const facts = await createHazardsAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(Object.keys(f).sort()).toEqual(KEYS);

    expect(f["hazard.bushfire"]!.value).toEqual({ status: "none" });
    expect(f["hazard.bushfire"]!.note).toMatch(/inside the CAMPBELLTOWN area/);
    expect(f["hazard.coastal"]!.value).toEqual({ status: "none" });
    // Campbelltown LEP 2015 has no flood, acid sulfate or ANEF map in the layers: never "none".
    for (const key of ["hazard.flood", "hazard.acid_sulfate", "hazard.aircraft_noise"]) {
      expect(f[key]!.value, key).toBeNull();
      expect(f[key]!.method).toBe("not_found");
      expect(f[key]!.note).toMatch(/no map for Campbelltown Local Environmental Plan 2015/);
    }
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("finds the unit's land in acid sulfate class 5", async () => {
    const facts = await createHazardsAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    expect(f["hazard.acid_sulfate"]!.value).toEqual({ status: "affected", categories: ["Class 5"] });
    expect(f["hazard.acid_sulfate"]!.note).toMatch(/strata plan's land/);
    expect(f["hazard.bushfire"]!.value).toEqual({ status: "none" });
    expect(f["hazard.coastal"]!.value).toEqual({ status: "none" });
    expect(f["hazard.flood"]!.value).toBeNull();
    expect(f["hazard.aircraft_noise"]!.value).toBeNull();
    expectSourcedFacts(facts, responses(), SOURCES);
  });
});

describe("hazards coverage tests", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function run(which: "bradbury" | "parramatta", edit: (dir: string) => void) {
    dir = mkdtempSync(join(tmpdir(), "ba-hazards-"));
    copyFixtures(dir, ["hazards", "planning", "nsw-address"]);
    edit(dir);
    return byKey(await createHazardsAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty(which), context(which)));
  }
  const setCount = (n: number) => (body: string) => body.replace(/"count":\s*\d+/, `"count":${n}`);

  it("bushfire: unknown when no mapped area nearby lies inside the council's area", async () => {
    const f = await run("bradbury", (d) => {
      expect(editFixtures(d, "hazards", (u) => u.includes("/229/query") && u.includes("distance=3000"), (b) => JSON.stringify({ ...JSON.parse(b), features: [] }))).toBeGreaterThan(0);
    });
    expect(f["hazard.bushfire"]!.value).toBeNull();
    expect(f["hazard.bushfire"]!.note).toMatch(/cannot show that the council's map is loaded/);
  });

  it("bushfire: a loaded map in a neighbouring council does not count", async () => {
    const f = await run("bradbury", (d) => {
      // Move every nearby mapped area 1 degree west, outside Campbelltown.
      editFixtures(d, "hazards", (u) => u.includes("/229/query") && u.includes("distance=3000"), (b) => {
        const json = JSON.parse(b) as { features: { geometry: { rings: number[][][] } }[] };
        for (const feature of json.features) feature.geometry.rings = feature.geometry.rings.map((r) => r.map(([x, y]) => [x! - 1, y!]));
        return JSON.stringify(json);
      });
    });
    expect(f["hazard.bushfire"]!.value).toBeNull();
  });

  it("flood: none needs the LEP's flood map within 2 km, not just somewhere in the LGA", async () => {
    const near = await run("bradbury", (d) => {
      expect(editFixtures(d, "hazards", (u) => u.includes("Hazard/MapServer/1/query") && u.includes("distance=2000"), setCount(3))).toBeGreaterThan(0);
    });
    expect(near["hazard.flood"]!.value).toEqual({ status: "none" });
    expect(near["hazard.flood"]!.note).toMatch(/3 mapped area\(s\) within 2 km/);
    rmSync(dir, { recursive: true, force: true });

    const far = await run("bradbury", (d) => {
      expect(editFixtures(d, "hazards", (u) => u.includes("Hazard/MapServer/1/query") && u.includes("returnCountOnly") && !u.includes("distance="), setCount(40))).toBeGreaterThan(0);
    });
    expect(far["hazard.flood"]!.value).toBeNull();
    expect(far["hazard.flood"]!.note).toMatch(/none within 2 km of the property/);
  });

  it("acid sulfate and aircraft noise: none when the LEP has the map in the layer", async () => {
    const f = await run("bradbury", (d) => {
      editFixtures(d, "hazards", (u) => /Protection\/MapServer\/[12]\/query/.test(u) && u.includes("returnCountOnly"), setCount(12));
    });
    expect(f["hazard.acid_sulfate"]!.value).toEqual({ status: "none" });
    expect(f["hazard.aircraft_noise"]!.value).toEqual({ status: "none" });
  });

  it("coastal: unknown when no coastal map is within 20 km", async () => {
    const f = await run("bradbury", (d) => {
      expect(editFixtures(d, "hazards", (u) => u.includes("SEPP_Resilience") && u.includes("returnCountOnly"), setCount(0))).toBeGreaterThan(0);
    });
    expect(f["hazard.coastal"]!.value).toBeNull();
  });

  it("edge: the lot's boundary touches the mapped area but no point inside the lot does", async () => {
    const f = await run("parramatta", (d) => {
      expect(editFixtures(d, "hazards", (u) => u.includes("Protection/MapServer/1/query") && u.includes("points"), (b) => JSON.stringify({ ...JSON.parse(b), features: [] }))).toBeGreaterThan(0);
    });
    expect(f["hazard.acid_sulfate"]!.value).toEqual({ status: "edge", categories: ["Class 5"] });
    expect(f["hazard.acid_sulfate"]!.confidence).toBe("medium");
  });
});
