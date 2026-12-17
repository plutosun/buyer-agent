import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpCache, NSW_SPATIAL_SOURCE, createTerrainAdapter } from "../src/index.ts";
import { byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const responses = () => new Map([...recorded("terrain"), ...recorded("nsw-address")]);

describe("terrain adapter on recorded responses", () => {
  it("samples the house's lot: elevation, range, slope and the direction it falls", async () => {
    const facts = await createTerrainAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(f["terrain.elevation"]!.value).toBe(126.1);
    expect(f["terrain.elevation"]!.unit).toBe("m");
    expect(f["terrain.elevation_range"]!.value).toEqual({ min: 125.3, max: 126.9 });
    expect(f["terrain.slope_pct"]!.value).toBe(7.3);
    // The western samples are about 1.6 m higher than the eastern ones: it falls east.
    expect(f["terrain.aspect"]!.value).toEqual({ degrees: 99, direction: "E" });
    expectSourcedFacts(facts, responses(), [NSW_SPATIAL_SOURCE.id]);
  });

  it("samples the strata plan's footprint for the unit", async () => {
    const facts = await createTerrainAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    expect(f["terrain.elevation"]!.value).toBe(26.3);
    expect(f["terrain.elevation"]!.note).toMatch(/strata plan's footprint/);
    expect(f["terrain.elevation_range"]!.value).toEqual({ min: 24.4, max: 27 });
    expect(f["terrain.aspect"]!.value).toEqual({ degrees: 184, direction: "S" });
    expectSourcedFacts(facts, responses(), [NSW_SPATIAL_SOURCE.id]);
  });
});

describe("terrain adapter on edited samples", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function run(edit: (samples: { locationId: number; value: string }[]) => typeof samples) {
    dir = mkdtempSync(join(tmpdir(), "ba-terrain-"));
    copyFixtures(dir, ["terrain", "nsw-address"]);
    editFixtures(dir, "terrain", (u) => u.includes("150.82"), (body) => {
      const json = JSON.parse(body) as { samples: { locationId: number; value: string }[] };
      return JSON.stringify({ ...json, samples: edit(json.samples) });
    });
    return byKey(await createTerrainAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
  }

  it("turning the ground upside down turns the fall to the west", async () => {
    const f = await run((samples) => samples.map((s) => ({ ...s, value: String(300 - Number(s.value)) })));
    expect(f["terrain.aspect"]!.value).toEqual({ degrees: 279, direction: "W" });
    expect(f["terrain.slope_pct"]!.value).toBe(7.3);
  });

  it("level ground has no direction", async () => {
    const f = await run((samples) => samples.map((s) => ({ ...s, value: "100.0" })));
    expect(f["terrain.slope_pct"]!.value).toBe(0);
    expect(f["terrain.aspect"]!.value).toEqual({ degrees: null, direction: "flat" });
  });

  it("with too few samples on the lot (the centroid aside), gives the elevation and leaves the rest unknown", async () => {
    const f = await run((samples) => samples.slice(0, 3));
    expect(f["terrain.elevation"]!.value).toBe(126.1);
    expect(f["terrain.slope_pct"]!.value).toBeNull();
    expect(f["terrain.slope_pct"]!.note).toMatch(/too few/);
  });
});
