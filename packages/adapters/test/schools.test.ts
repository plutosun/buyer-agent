import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DownloadStore,
  HttpCache,
  NSW_SCHOOL_CATCHMENTS_SOURCE,
  NSW_SPATIAL_SOURCE,
  createSchoolsAdapter,
  readShapefile,
  readZip,
  subsetShapefile,
  writeZip,
} from "../src/index.ts";
import { DOWNLOAD_FIXTURES, NOW, addressFacts, byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const ZIP = join(DOWNLOAD_FIXTURES, "school-catchments", "catchments.zip");
const META = JSON.parse(readFileSync(join(DOWNLOAD_FIXTURES, "school-catchments", "meta.json"), "utf8")) as { url: string };

/** The recorded API responses plus the download, as the text its quotes come from. */
function responses() {
  const zip = readZip(readFileSync(ZIP));
  const text = [...zip.values()].map((e) => e.read().toString("latin1")).join("\n");
  const map = new Map<string, { body: string }>(recorded("schools"));
  map.set(META.url, { body: text });
  return map;
}
const SOURCES = [NSW_SCHOOL_CATCHMENTS_SOURCE.id, NSW_SPATIAL_SOURCE.id];

describe("zip and shapefile readers", () => {
  it("round-trips a zip and reads the trimmed catchment shapefiles", () => {
    const zip = readZip(writeZip({ "a.txt": Buffer.from("hello"), "b/c.bin": Buffer.alloc(5000, 7) }));
    expect(zip.get("a.txt")!.read().toString()).toBe("hello");
    expect(zip.get("b/c.bin")!.read()).toEqual(Buffer.alloc(5000, 7));

    const catchments = readZip(readFileSync(ZIP));
    const primary = readShapefile(catchments.get("catchments_primary.shp")!.read(), catchments.get("catchments_primary.dbf")!.read());
    expect(primary.length).toBe(4);
    expect(primary.map((r) => r.attributes().CATCH_TYPE)).toEqual(["PRIMARY", "PRIMARY", "PRIMARY", "PRIMARY"]);
    // A subset of a subset keeps the chosen rows, geometry and attributes together.
    const shp = catchments.get("catchments_primary.shp")!.read();
    const dbf = catchments.get("catchments_primary.dbf")!.read();
    const one = subsetShapefile(shp, dbf, (i) => i === 2);
    const again = readShapefile(one.shp, one.dbf);
    expect(again).toHaveLength(1);
    expect(again[0]!.attributes()).toEqual(primary[2]!.attributes());
    expect(again[0]!.rings()).toEqual(primary[2]!.rings());
  });
});

describe("schools adapter", () => {
  it("finds the house's intake zones and the schools within 2 km", async () => {
    const facts = await createSchoolsAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(f["schools.primary_catchment"]!.value).toEqual({ school: "Briar Rd PS", use_id: "4458", catch_type: "PRIMARY" });
    expect(f["schools.primary_catchment"]!.method).toBe("document_extract");
    expect(f["schools.primary_catchment"]!.confidence).toBe("high");
    expect(f["schools.secondary_catchment"]!.value).toEqual([{ school: "Airds HS", use_id: "8493", catch_type: "HIGH_COED" }]);
    expect(f["schools.future_catchment"]!.value).toEqual({ status: "none" });
    const nearby = f["schools.nearby"]!.value as { primary: { name: string; distance_m: number }[]; secondary: unknown[] };
    expect(nearby.primary[0]).toEqual({ name: "BRIAR ROAD PUBLIC SCHOOL", distance_m: 536 });
    expect(nearby.primary).toHaveLength(9);
    expect(nearby.secondary).toHaveLength(3);
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("lists both overlapping high school zones for the unit", async () => {
    const facts = await createSchoolsAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    expect(f["schools.primary_catchment"]!.value).toEqual({ school: "Parramatta NPS", use_id: "2842", catch_type: "PRIMARY" });
    expect((f["schools.secondary_catchment"]!.value as { school: string }[]).map((s) => s.school)).toEqual(["Macarthur GHS", "Northmead CPAHS"]);
    expectSourcedFacts(facts, responses(), SOURCES);
  });

  it("without the download, says which command fetches it and still finds nearby schools", async () => {
    const empty = mkdtempSync(join(tmpdir(), "ba-schools-"));
    try {
      const ctx = { facts: addressFacts("bradbury"), now: NOW, downloads: new DownloadStore(empty), env: {} };
      const f = byKey(await createSchoolsAdapter(offlineCache()).fetch(demoProperty("bradbury"), ctx));
      expect(f["schools.primary_catchment"]!.value).toBeNull();
      expect(f["schools.primary_catchment"]!.note).toContain("ba data fetch school-catchments");
      expect(f["schools.nearby"]!.value).not.toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("schools adapter on an edited response", () => {
  it("leaves out a school that is not operational", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ba-schools-"));
    try {
      copyFixtures(dir, ["schools"]);
      const changed = editFixtures(dir, "schools", (u) => u.includes("MapServer/0/query"), (body) => {
        const json = JSON.parse(body) as { features: { attributes: { generalname?: string; operationalstatus?: number } }[] };
        for (const f of json.features) if (f.attributes.generalname === "BRIAR ROAD PUBLIC SCHOOL") f.attributes.operationalstatus = 6;
        return JSON.stringify(json);
      });
      expect(changed).toBeGreaterThan(0);
      const f = byKey(await createSchoolsAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
      const names = (f["schools.nearby"]!.value as { primary: { name: string }[] }).primary.map((s) => s.name);
      expect(names).not.toContain("BRIAR ROAD PUBLIC SCHOOL");
      expect(names).toHaveLength(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("schools adapter on edited catchments", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A downloads folder whose catchments.zip has `edit` applied to its files. */
  function downloadsWith(edit: (files: Record<string, Buffer>) => void): DownloadStore {
    dir = mkdtempSync(join(tmpdir(), "ba-schools-"));
    const target = join(dir, "school-catchments");
    mkdirSync(target, { recursive: true });
    cpSync(join(DOWNLOAD_FIXTURES, "school-catchments", "meta.json"), join(target, "meta.json"));
    const files = Object.fromEntries([...readZip(readFileSync(ZIP)).values()].map((e) => [e.name, e.read()]));
    edit(files);
    writeFileSync(join(target, "catchments.zip"), writeZip(files));
    return new DownloadStore(dir);
  }

  it("lists an announced change that covers the address", async () => {
    const downloads = downloadsWith((files) => {
      files["catchments_future.shp"] = files["catchments_primary.shp"]!;
      files["catchments_future.dbf"] = files["catchments_primary.dbf"]!;
    });
    const f = byKey(await createSchoolsAdapter(offlineCache()).fetch(demoProperty("bradbury"), { ...context("bradbury"), downloads }));
    expect(f["schools.future_catchment"]!.value).toEqual([{ school: "Briar Rd PS", use_id: "4458", catch_type: "PRIMARY", from_year: null }]);
  });

  it("lowers confidence when the address point is close to a zone boundary", async () => {
    const files = readZip(readFileSync(ZIP));
    const zone = readShapefile(files.get("catchments_primary.shp")!.read(), files.get("catchments_primary.dbf")!.read()).find(
      (r) => r.attributes().USE_DESC === "Briar Rd PS",
    )!;
    const house = demoProperty("bradbury");
    // 10 m in from the boundary vertex nearest the house, towards the house.
    const vertices = zone.rings().flat();
    const d = (p: [number, number]) => Math.hypot(p[0] - house.lng!, p[1] - house.lat!);
    const v = vertices.reduce((a, b) => (d(b) < d(a) ? b : a));
    const metres = Math.hypot((house.lng! - v[0]) * 92_000, (house.lat! - v[1]) * 111_000);
    const t = 10 / metres;
    const near = { ...house, lng: v[0] + (house.lng! - v[0]) * t, lat: v[1] + (house.lat! - v[1]) * t };
    dir = mkdtempSync(join(tmpdir(), "ba-schools-"));
    // The moved point's nearby-schools requests are answered by a stand-in: no schools.
    const http = new HttpCache(dir, { fetch: (async () => new Response('{"features":[]}', { status: 200 })) as typeof fetch });
    const f = byKey(await createSchoolsAdapter(http).fetch(near, context("bradbury")));
    expect(f["schools.primary_catchment"]!.value).toEqual({ school: "Briar Rd PS", use_id: "4458", catch_type: "PRIMARY" });
    expect(f["schools.primary_catchment"]!.confidence).toBe("medium");
    expect(f["schools.primary_catchment"]!.note).toMatch(/is (9|10|11) m from the Briar Rd PS boundary/);
  });
});
