import { describe, expect, it } from "vitest";
import { makeFact, unknownFact, type Fact, type FactInput, type Source, type Verification } from "@ba/core";
import { resolveFacts, resolveKey, valuesAgree } from "../src/index.ts";

const P = "test-property";
const AT = "2026-12-01T00:00:00Z";

function source(id: string, tier: Source["tier"]): Source {
  return { id, name: `Source ${id}`, kind: "api", url: null, licence_note: null, tier };
}

const SOURCES: Source[] = [
  source("gov", "official"),
  source("gov-b", "official"),
  source("listing", "listing"),
  source("site", "third_party"),
  source("manual", "manual"),
];
const BY_ID = new Map(SOURCES.map((s) => [s.id, s]));

function fact(key: FactInput["key"], value: FactInput["value"], source_id: string, extra: Partial<FactInput> = {}): Fact {
  return makeFact({
    property_id: P,
    key,
    value,
    source_id,
    captured_at: AT,
    method: source_id === "manual" ? "manual" : "api",
    confidence: "high",
    citations: source_id === "manual" ? [] : [{ url: `https://example.test/${source_id}` }],
    ...extra,
  });
}

function unknown(key: FactInput["key"], source_id: string): Fact {
  return unknownFact({ property_id: P, key, source_id, captured_at: AT, confidence: "high", note: "not covered" });
}

function verification(f: Fact, action: Verification["action"], correction?: Fact): Verification {
  return {
    id: crypto.randomUUID(),
    property_id: P,
    fact_id: f.id,
    key: f.key,
    action,
    correction_fact_id: correction?.id ?? null,
    verified_by: "jason",
    verified_at: "2026-12-02T00:00:00Z",
    note: null,
  };
}

describe("source rank", () => {
  it("resolves the official value over the listing and a third-party site, whatever the order", () => {
    const facts = [fact("planning.zone", "R3", "site"), fact("planning.zone", "R2", "listing"), fact("planning.zone", "R2 Low Density", "gov")];
    const r = resolveKey("planning.zone", facts, BY_ID);
    expect(r.status).toBe("value");
    expect(r.value).toBe("R2 Low Density");
    expect(r.chosen?.source.id).toBe("gov");
    expect(r.conflicts.map((c) => c.source.id)).toEqual(["listing", "site"]);
  });

  it("puts a manual fact above an official one", () => {
    const facts = [fact("land.area", 650, "gov"), fact("land.area", 600, "manual")];
    expect(resolveKey("land.area", facts, BY_ID).chosen?.source.id).toBe("manual");
  });

  it("within a tier prefers higher confidence, then the newer capture", () => {
    const low = fact("planning.zone", "R2", "gov", { confidence: "low", captured_at: "2026-12-05T00:00:00Z" });
    const high = fact("planning.zone", "R3", "gov-b", { confidence: "high" });
    expect(resolveKey("planning.zone", [low, high], BY_ID).chosen?.source.id).toBe("gov-b");
    const older = fact("planning.zone", "R2", "gov", { captured_at: "2026-11-01T00:00:00Z" });
    const newer = fact("planning.zone", "R3", "gov-b", { captured_at: "2026-12-05T00:00:00Z" });
    expect(resolveKey("planning.zone", [older, newer], BY_ID).chosen?.source.id).toBe("gov-b");
  });

  it("ranks a source missing from the registry as third-party", () => {
    const facts = [fact("planning.zone", "R3", "unregistered"), fact("planning.zone", "R2", "listing")];
    const r = resolveKey("planning.zone", facts, BY_ID);
    expect(r.chosen?.source.id).toBe("listing");
    expect(r.conflicts[0]?.source.tier).toBe("third_party");
  });
});

describe("agreement", () => {
  it("land areas within 2% agree; beyond 2% they conflict", () => {
    expect(valuesAgree("land.area", 650, 640)).toBe(true); // 1.5%
    expect(valuesAgree("land.area", 650, 630)).toBe(false); // 3.1%
    const r = resolveKey("land.area", [fact("land.area", 650, "gov"), fact("land.area", 640, "listing"), fact("land.area", 600, "site")], BY_ID);
    expect(r.value).toBe(650);
    expect(r.agreeing.map((c) => c.source.id)).toEqual(["listing"]);
    expect(r.conflicts.map((c) => c.source.id)).toEqual(["site"]);
  });

  it("uses an absolute tolerance where one is set, and exact equality for keys without one", () => {
    expect(valuesAgree("terrain.elevation", 41.2, 42.1)).toBe(true);
    expect(valuesAgree("terrain.elevation", 41.2, 42.5)).toBe(false);
    expect(valuesAgree("planning.height_m", 9, 9.5)).toBe(false);
    expect(valuesAgree("planning.height_m", 9, 9)).toBe(true);
  });

  it("compares text ignoring case and spacing, and structured values by content", () => {
    expect(valuesAgree("planning.zone", "R2  Low density", "r2 low density")).toBe(true);
    expect(valuesAgree("planning.zone", "R2", "R3")).toBe(false);
    expect(valuesAgree("hazard.flood", { a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(valuesAgree("hazard.flood", { a: 1, b: [1, 2] }, { a: 1, b: [2, 1] })).toBe(false);
  });
});

describe("unknowns", () => {
  it("an unknown from one source and a value from another resolve to the value; the unknown is listed", () => {
    const r = resolveKey("planning.zone", [unknown("planning.zone", "gov"), fact("planning.zone", "R2", "listing")], BY_ID);
    expect(r.status).toBe("value");
    expect(r.value).toBe("R2");
    expect(r.chosen?.source.id).toBe("listing");
    expect(r.unknowns.map((c) => c.source.id)).toEqual(["gov"]);
    expect(r.conflicts).toEqual([]);
  });

  it("a key with only unknowns resolves to unknown", () => {
    const r = resolveKey("planning.zone", [unknown("planning.zone", "gov"), unknown("planning.zone", "site")], BY_ID);
    expect(r.status).toBe("unknown");
    expect(r.value).toBeNull();
    expect(r.chosen).toBeNull();
    expect(r.unknowns).toHaveLength(2);
  });
});

describe("verification", () => {
  it("marks the resolved fact verified when it was accepted, and not when another fact was", () => {
    const gov = fact("planning.zone", "R2", "gov");
    const listing = fact("planning.zone", "R2", "listing");
    expect(resolveKey("planning.zone", [gov, listing], BY_ID, [verification(gov, "accepted")]).verification?.action).toBe("accepted");
    expect(resolveKey("planning.zone", [gov, listing], BY_ID, [verification(listing, "accepted")]).verification).toBeNull();
  });

  it("a corrected fact never wins; the correction resolves, verified, and the original is listed", () => {
    const gov = fact("land.area", 650, "gov");
    const listing = fact("land.area", 700, "listing");
    const correction = fact("land.area", 600, "manual");
    // Even without the manual fact in the list, the corrected official value is not chosen.
    const withoutCorrection = resolveKey("land.area", [gov, listing], BY_ID, [verification(gov, "corrected", correction)]);
    expect(withoutCorrection.chosen?.source.id).toBe("listing");
    expect(withoutCorrection.corrected.map((c) => c.source.id)).toEqual(["gov"]);
    const r = resolveKey("land.area", [gov, listing, correction], BY_ID, [verification(gov, "corrected", correction)]);
    expect(r.value).toBe(600);
    expect(r.verification?.action).toBe("corrected");
    expect(r.corrected.map((c) => c.fact.id)).toEqual([gov.id]);
    expect(r.conflicts.map((c) => c.source.id)).toEqual(["listing"]);
  });
});

describe("resolveFacts", () => {
  it("returns one entry per key, in taxonomy order (group, then key)", () => {
    const facts = [
      fact("people.population", 1000, "gov"),
      fact("land.area", 650, "gov"),
      unknown("planning.fsr", "gov"),
      fact("planning.zone", "R2", "gov"),
      // Listed before planning.* in FACT_KEYS, but the strata group comes after planning.
      fact("strata.plan_number", "SP1234", "gov"),
    ];
    const r = resolveFacts(facts, SOURCES);
    expect(r.map((k) => k.key)).toEqual(["land.area", "planning.zone", "planning.fsr", "strata.plan_number", "people.population"]);
    expect(r.map((k) => k.group)).toEqual(["land", "planning", "planning", "strata", "people"]);
  });
});
