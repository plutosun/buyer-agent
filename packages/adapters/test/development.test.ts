import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpCache, NSW_ONLINE_DA_SOURCE, createDevelopmentAdapter, daCouncilName, isOnProperty, numberRange } from "../src/index.ts";
import { addressFacts, byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const SOURCES = [NSW_ONLINE_DA_SOURCE.id];

interface Das {
  within_m?: number;
  count: number;
  applications: { pan: string; address: string; distance_m?: number; lodged: string; status: string; development: string[] }[];
}

describe("helpers", () => {
  it("finds the council's name in the API's list", () => {
    expect(daCouncilName("Campbelltown")).toBe("Campbelltown City Council");
    expect(daCouncilName("City Of Parramatta")).toBe("City of Parramatta Council");
    expect(daCouncilName("Sydney")).toBe("Council of the City of Sydney");
    expect(daCouncilName("Atlantis")).toBeNull();
  });

  it("reads street number ranges", () => {
    expect(numberRange("459-463")).toEqual([459, 463]);
    expect(numberRange("12A")).toEqual([12, 12]);
    expect(numberRange("")).toBeNull();
  });

  it("puts an application on the property by lot and plan, or by an overlapping street number", () => {
    const house = demoProperty("bradbury");
    const unit = demoProperty("parramatta");
    const at = (loc: Record<string, unknown>) => ({ PlanningPortalApplicationNumber: "PAN-1", Location: [loc] });
    expect(isOnProperty(at({ Lot: [{ Lot: "501", PlanLabel: "DP1108696" }] }), house)).toBe(true);
    expect(isOnProperty(at({ Lot: [{ Lot: "502", PlanLabel: "DP1108696" }] }), house)).toBe(false);
    expect(isOnProperty(at({ StreetNumber1: "6", StreetName: "CREIGAN", Suburb: "BRADBURY" }), house)).toBe(true);
    expect(isOnProperty(at({ StreetNumber1: "6", StreetName: "CREIGAN", Suburb: "AIRDS" }), house)).toBe(false);
    expect(isOnProperty(at({ StreetNumber1: "461", StreetName: "CHURCH", Suburb: "PARRAMATTA" }), unit)).toBe(true);
    expect(isOnProperty(at({ StreetNumber1: "455", StreetNumber2: "459", StreetName: "CHURCH", Suburb: "PARRAMATTA" }), unit)).toBe(true);
    expect(isOnProperty(at({ StreetNumber1: "465", StreetName: "CHURCH", Suburb: "PARRAMATTA" }), unit)).toBe(false);
    expect(isOnProperty(at({ StreetNumber1: "461", StreetName: "GEORGE", Suburb: "PARRAMATTA" }), unit)).toBe(false);
  });
});

describe("development adapter", () => {
  it("lists the applications within 200 m of the house, nearest first", async () => {
    const facts = await createDevelopmentAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    const nearby = f["development.nearby_das"]!.value as unknown as Das;
    expect(nearby.count).toBe(2);
    expect(nearby.applications.map((a) => [a.pan, a.distance_m])).toEqual([
      ["PAN-647225", 169],
      ["PAN-555998", 191],
    ]);
    expect(nearby.applications[0]).toMatchObject({ address: "107 ST JOHNS ROAD BRADBURY 2560", lodged: "2026-06-16", status: "Determined" });
    expect(f["development.nearby_das"]!.note).toContain("NSW Planning Portal only");
    expect(f["development.nearby_das"]!.note).toContain("the 1870 applications lodged with Campbelltown City Council since 2023-12-18");
    // Nothing found on the lot is reported as none found, not as none.
    expect(f["development.subject_das"]!.value).toEqual({ status: "none_found", searched_since: "2023-12-18", council: "Campbelltown City Council" });
    expect(f["development.subject_das"]!.confidence).toBe("medium");
    expectSourcedFacts(facts, recorded("development"), SOURCES);
  });

  it("reads every page of the council's applications", async () => {
    const facts = await createDevelopmentAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const nearby = byKey(facts)["development.nearby_das"]!.value as unknown as Das;
    expect(nearby.count).toBe(5);
    expect(nearby.applications.map((a) => a.pan)).toEqual(["PAN-410657", "PAN-493224", "PAN-630929", "PAN-416637", "PAN-410263"]);
    expectSourcedFacts(facts, recorded("development"), SOURCES);
  });

  it("is unknown when the LGA has no council in the API's list", async () => {
    const ctx = { ...context("bradbury"), facts: addressFacts("bradbury").map((x) => (x.key === "address.lga" ? { ...x, value: "Atlantis" } : x)) };
    const f = byKey(await createDevelopmentAdapter(offlineCache()).fetch(demoProperty("bradbury"), ctx));
    expect(f["development.nearby_das"]!.value).toBeNull();
    expect(f["development.nearby_das"]!.note).toContain('no council matching the LGA "Atlantis"');
  });
});

describe("development adapter on edited responses", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("lists an application on the lot as the property's own, not as nearby", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-da-"));
    copyFixtures(dir, ["development"]);
    // The application 169 m away, filed as if on the house's lot.
    editFixtures(dir, "development", (u) => u.includes("Campbelltown"), (body) => {
      const json = JSON.parse(body) as { Application: { PlanningPortalApplicationNumber: string; Location: { Lot?: unknown }[] }[] };
      for (const a of json.Application) if (a.PlanningPortalApplicationNumber === "PAN-647225") a.Location[0]!.Lot = [{ Lot: "501", PlanLabel: "DP1108696" }];
      return JSON.stringify(json);
    });
    const f = byKey(await createDevelopmentAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
    const own = f["development.subject_das"]!.value as unknown as Das;
    expect(own.applications.map((a) => a.pan)).toEqual(["PAN-647225"]);
    expect(f["development.subject_das"]!.confidence).toBe("high");
    const nearbyPans = (f["development.nearby_das"]!.value as unknown as Das).applications.map((a) => a.pan);
    expect(nearbyPans).toEqual(["PAN-555998"]);
  });

  it("leaves out an application without coordinates, and says so", async () => {
    dir = mkdtempSync(join(tmpdir(), "ba-da-"));
    copyFixtures(dir, ["development"]);
    const changed = editFixtures(dir, "development", (u) => u.includes("Campbelltown") && u.includes("PageNumber=1&"), (body) => {
      const json = JSON.parse(body) as { Application: { Location: { X: string; Y: string }[] }[] };
      json.Application[0]!.Location[0]!.X = "";
      return JSON.stringify(json);
    });
    expect(changed).toBe(1);
    const f = byKey(await createDevelopmentAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
    expect(f["development.nearby_das"]!.note).toMatch(/, 1 without coordinates/);
  });
});
