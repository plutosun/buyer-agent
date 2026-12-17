import { describe, expect, it } from "vitest";
import {
  CaptureMetaSchema,
  FACT_GROUPS,
  FACT_KEYS,
  FactSchema,
  PropertySchema,
  SourceSchema,
  makeFact,
  unknownFact,
  type FactInput,
} from "../src/index.ts";

const base: FactInput = {
  property_id: "p1",
  key: "parcel.lot_plan",
  value: "501//DP1108696",
  source_id: "nsw-spatial-services",
  captured_at: "2026-12-18T09:00:00.000Z",
  method: "api",
  confidence: "high",
  citations: [{ url: "https://portal.spatial.nsw.gov.au/server/rest/services/x/MapServer/8/query" }],
};

describe("FactSchema", () => {
  it("accepts a sourced fact and fills id and the nullable fields", () => {
    const fact = makeFact(base);
    expect(fact.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(fact.unit).toBeNull();
    expect(fact.sources_tried).toBeNull();
    expect(fact.verified_by).toBeNull();
  });

  it("rejects a fact without a source", () => {
    const { source_id: _omitted, ...noSource } = base;
    const result = FactSchema.safeParse(noSource);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join("."))).toContain("source_id");
  });

  it("rejects an empty source id", () => {
    expect(FactSchema.safeParse({ ...base, source_id: "" }).success).toBe(false);
  });

  it("rejects a citation without a URL", () => {
    expect(FactSchema.safeParse({ ...base, citations: [{}] }).success).toBe(false);
  });

  it("requires a citation for api, capture and document facts", () => {
    for (const method of ["api", "capture_extract", "document_extract"] as const) {
      for (const citations of [[], undefined]) {
        const result = FactSchema.safeParse({ ...base, method, citations });
        expect(result.success, `${method} ${JSON.stringify(citations)}`).toBe(false);
        expect(result.error?.issues[0]?.path).toEqual(["citations"]);
      }
    }
  });

  it("allows manual and derived facts without a citation", () => {
    for (const method of ["manual", "derived"] as const) {
      expect(makeFact({ ...base, method, citations: [] }).citations).toEqual([]);
    }
  });

  it("keeps several citations in order", () => {
    const citations = [
      { url: "https://portal.spatial.nsw.gov.au/query?geometry=1", quote: '"planlabel":"SP89502"' },
      { url: "https://portal.spatial.nsw.gov.au/query?geometry=2", quote: '"planlabel":"SP89503"' },
    ];
    expect(makeFact({ ...base, value: ["SP89502", "SP89503"], citations }).citations).toEqual(citations);
  });

  it("rejects a key outside the taxonomy", () => {
    expect(FactSchema.safeParse({ ...base, key: "planning.vibes" }).success).toBe(false);
  });

  it("rejects a timestamp without a zone", () => {
    expect(FactSchema.safeParse({ ...base, captured_at: "2026-12-18 09:00" }).success).toBe(false);
  });

  it("stores an unknown as value null, method not_found, with the sources tried", () => {
    const fact = unknownFact({
      ...base,
      key: "hazard.flood",
      confidence: "low",
      sources_tried: ["nsw-spatial-services", "council-flood-map"],
      note: "outside the flood layer's coverage",
    });
    expect(fact.value).toBeNull();
    expect(fact.method).toBe("not_found");
    expect(fact.sources_tried).toEqual(["nsw-spatial-services", "council-flood-map"]);
  });

  it("rejects a plain null value that is not marked not_found", () => {
    const result = FactSchema.safeParse({ ...base, value: null });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/not_found/);
  });

  it("rejects a not_found fact that has a value or no sources tried", () => {
    expect(
      FactSchema.safeParse({ ...base, method: "not_found", sources_tried: ["nsw-spatial-services"] })
        .success,
    ).toBe(false);
    expect(FactSchema.safeParse({ ...base, value: null, method: "not_found" }).success).toBe(false);
  });

  it("rejects verified_by without verified_at", () => {
    expect(FactSchema.safeParse({ ...base, verified_by: "jason" }).success).toBe(false);
  });
});

describe("fact-key taxonomy", () => {
  it("has at least one key per group", () => {
    const groups = new Set(Object.values(FACT_KEYS).map((d) => d.group));
    for (const group of FACT_GROUPS) expect(groups, group).toContain(group);
  });

  it("prefixes every key with its group", () => {
    for (const [key, def] of Object.entries(FACT_KEYS)) {
      expect(key.startsWith(`${def.group}.`), key).toBe(true);
    }
  });
});

describe("SourceSchema and PropertySchema", () => {
  it("rejects a source of an unknown kind", () => {
    expect(
      SourceSchema.safeParse({ id: "x", name: "X", kind: "rumour", url: null, licence_note: null })
        .success,
    ).toBe(false);
  });

  it("rejects a property slug with spaces", () => {
    const result = PropertySchema.safeParse({
      id: "p1",
      slug: "6 creigan",
      address: "6 Creigan Road, Bradbury NSW",
      gnaf_pid: null,
      lot_plan: null,
      lat: null,
      lng: null,
      type: null,
      listing_url: null,
      created_at: "2026-12-18T09:00:00.000Z",
      updated_at: "2026-12-18T09:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("CaptureMetaSchema", () => {
  it("requires at least one file", () => {
    const result = CaptureMetaSchema.safeParse({
      schema_version: 1,
      url: null,
      final_url: null,
      title: null,
      captured_at: "2026-12-18T09:00:00.000Z",
      method: "import",
      source: "domain-profile",
      property: "6-creigan-road-bradbury-nsw",
      files: [],
      warnings: [],
    });
    expect(result.success).toBe(false);
  });
});
