import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ABS_CENSUS_SOURCE, HttpCache, createPeopleAdapter, sdmxCells } from "../src/index.ts";
import { byKey, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

const SOURCES = [ABS_CENSUS_SOURCE.id];

describe("SDMX-JSON cells", () => {
  it("names each observation's codes by dimension", () => {
    const body = JSON.stringify({
      data: {
        dataSets: [{ observations: { "0:1": [34], "1:0": [null] } }],
        structure: {
          dimensions: {
            observation: [
              { id: "MEDAVG", values: [{ id: "1", name: "Median age" }, { id: "4", name: "Median household income" }] },
              { id: "REGION", values: [{ id: "10540", name: "Bradbury" }, { id: "13167", name: "Parramatta" }] },
            ],
          },
        },
      },
    });
    expect(sdmxCells(body)).toEqual([
      { key: "0:1", codes: { MEDAVG: "1", REGION: "13167" }, names: { MEDAVG: "Median age", REGION: "Parramatta" }, value: 34 },
      { key: "1:0", codes: { MEDAVG: "4", REGION: "10540" }, names: { MEDAVG: "Median household income", REGION: "Bradbury" }, value: null },
    ]);
  });
});

describe("people adapter", () => {
  it("describes the house's suburb from the 2021 Census", async () => {
    const facts = await createPeopleAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    expect(f["people.population"]!.value).toBe(9433);
    expect(f["people.population"]!.note).toContain("Bradbury (NSW) (ABS SAL 10540), 2021 Census");
    expect(f["people.median_age"]!.value).toBe(34);
    expect(f["people.median_household_income"]!.value).toBe(1557);
    expect(f["people.median_household_income"]!.unit).toBe("AUD/week");
    expect(f["people.household_composition"]!.value).toEqual({
      area: "Bradbury (NSW) (ABS SAL 10540)",
      households: 3208,
      family: 2400,
      lone_person: 702,
      group: 101,
      family_pct: 74.8,
      lone_person_pct: 21.9,
      group_pct: 3.1,
      average_household_size: 2.8,
    });
    expect(f["people.dwelling_structure"]!.value).toMatchObject({ occupied_dwellings: 3208, separate_house: 2844, separate_house_pct: 88.7, flat_apartment_pct: 3.2 });
    expect(f["people.tenure"]!.value).toMatchObject({ owned_outright: 802, owned_with_mortgage: 1249, rented: 1068, owner_pct: 63.9, renter_pct: 33.3 });
    const languages = f["people.languages"]!.value as { top: { language: string; persons: number; pct: number }[]; mandarin_pct: number; cantonese_pct: number };
    // "Indo-Aryan: Total" (440) is a group, not a language, so Bengali is third.
    expect(languages.top.map((l) => l.language)).toEqual(["English only", "Arabic", "Bengali", "Samoan", "Spanish"]);
    expect(languages.top[1]).toEqual({ language: "Arabic", persons: 348, pct: 3.7 });
    expect(languages.mandarin_pct).toBe(0.8);
    expect(languages.cantonese_pct).toBe(0.4);
    for (const fact of facts) expect(fact.confidence).toBe("high");
    expectSourcedFacts(facts, recorded("people"), SOURCES);
  });

  it("describes the unit's suburb", async () => {
    const facts = await createPeopleAdapter(offlineCache()).fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    expect(f["people.population"]!.value).toBe(30211);
    expect(f["people.tenure"]!.value).toMatchObject({ owner_pct: 27.5, renter_pct: 70.2 });
    expect(f["people.dwelling_structure"]!.value).toMatchObject({ flat_apartment: 10062, flat_apartment_pct: 85.6 });
    const languages = f["people.languages"]!.value as { top: { language: string }[]; mandarin_pct: number; cantonese_pct: number };
    expect(languages.top.map((l) => l.language)).toEqual(["English only", "Hindi", "Mandarin", "Nepali", "Tamil"]);
    expect(languages.mandarin_pct).toBe(8.8);
    expect(languages.cantonese_pct).toBe(3.7);
    expectSourcedFacts(facts, recorded("people"), SOURCES);
  });

  it("lowers confidence when the address names another suburb than the ABS area holding its point", async () => {
    const elsewhere = { ...demoProperty("bradbury"), address: "6 Creigan Rd, Airds NSW" };
    const f = byKey(await createPeopleAdapter(offlineCache()).fetch(elsewhere, context("bradbury")));
    expect(f["people.population"]!.value).toBe(9433);
    expect(f["people.population"]!.confidence).toBe("medium");
    expect(f["people.population"]!.note).toContain("the address says Airds");
  });
});

describe("people adapter on edited responses", () => {
  it("is unknown everywhere when no ABS suburb holds the point", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ba-people-"));
    try {
      copyFixtures(dir, ["people"]);
      expect(editFixtures(dir, "people", (u) => u.includes("SAL/MapServer"), () => '{"features":[]}')).toBe(2);
      const facts = await createPeopleAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury"));
      expect(facts).toHaveLength(7);
      for (const fact of facts) {
        expect(fact.value).toBeNull();
        expect(fact.note).toContain("no area at the address point");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is unknown for a table with no cells for the area", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ba-people-"));
    try {
      copyFixtures(dir, ["people"]);
      const empty = (body: string) => {
        const json = JSON.parse(body) as { data: { dataSets: { observations: object }[] } };
        json.data.dataSets[0]!.observations = {};
        return JSON.stringify(json);
      };
      expect(editFixtures(dir, "people", (u) => u.includes("C21_G37_SAL"), empty)).toBe(2);
      const f = byKey(await createPeopleAdapter(new HttpCache(dir, { offline: true })).fetch(demoProperty("bradbury"), context("bradbury")));
      expect(f["people.tenure"]!.value).toBeNull();
      expect(f["people.tenure"]!.note).toContain("no tenure for Bradbury (NSW)");
      expect(f["people.population"]!.value).toBe(9433);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
