import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FACT_KEYS, makeFact, unknownFact, type FactInput, type Source } from "@ba/core";
import { FactStore } from "@ba/store";
import { run } from "../src/cli.ts";
import type { Dossier } from "../src/commands/dossier.ts";
import { compactValue } from "../src/format.ts";

let root: string;
let out: string;
let err: string;

function io() {
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    env: { BA_ROOT: root },
    cwd: root,
  };
}

const SOURCES: Source[] = [
  { id: "gov", name: "A government source", kind: "api", url: null, licence_note: null, tier: "official" },
  { id: "listing", name: "The listing", kind: "capture", url: null, licence_note: null, tier: "listing" },
  { id: "site", name: "A third-party site", kind: "capture", url: null, licence_note: null, tier: "third_party" },
];
const AT = "2026-12-01T00:00:00.000Z";

/** A database with one property whose facts exercise every part of the dossier. */
async function seed(): Promise<{ landId: string }> {
  const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
  try {
    for (const s of SOURCES) await store.upsertSource(s);
    const p = await store.upsertProperty({ slug: "1-a-street-bradbury-nsw", address: "1 A Street, Bradbury NSW" });
    const f = (key: FactInput["key"], value: FactInput["value"], source_id: string) =>
      makeFact({
        property_id: p.id,
        key,
        value,
        unit: FACT_KEYS[key].unit,
        source_id,
        captured_at: AT,
        method: source_id === "gov" ? "api" : "capture_extract",
        confidence: "high",
        citations: [{ url: `https://example.test/${source_id}`, quote: "q" }],
      });
    const land = f("land.area", 650, "gov");
    await store.addFacts([
      // Listed out of group order on purpose: people comes after planning.
      f("people.population", 1200, "gov"),
      land,
      f("land.area", 640, "listing"),
      f("land.area", 600, "site"),
      unknownFact({ property_id: p.id, key: "planning.zone", source_id: "gov", captured_at: AT, confidence: "high", note: "Outside the layer." }),
      f("planning.zone", "R2", "listing"),
      unknownFact({
        property_id: p.id,
        key: "hazard.flood",
        source_id: "gov",
        sources_tried: ["gov", "site"],
        captured_at: AT,
        confidence: "high",
        note: "No flood study for this council.",
      }),
    ]);
    await store.addVerification({
      property_id: p.id,
      fact_id: land.id,
      key: "land.area",
      action: "accepted",
      verified_by: "jason",
      verified_at: "2026-12-02T00:00:00.000Z",
    });
    await store.replaceMarketSales(p.id, "gov", [
      {
        property_id: p.id,
        source_id: "gov",
        address: "3 A Street, Bradbury",
        price: 900000,
        contract_date: null,
        settlement_date: null,
        sale_date: "2026-06-01",
        area_m2: 600,
        strata: false,
        dealing_number: null,
        source_property_id: null,
        distance_m: 40,
        lat: null,
        lng: null,
        captured_at: AT,
        citations: [{ url: "https://example.test/sales" }],
      },
    ]);
    return { landId: land.id };
  } finally {
    store.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ba-dossier-"));
  out = "";
  err = "";
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("ba dossier", () => {
  it("prints one resolved value per key by group, with source, agreement, conflicts and unknowns at the end", async () => {
    await seed();
    expect(await run(["dossier", "bradbury"], io())).toBe(0);
    expect(err).toBe("");
    const order = ["LAND", "PLANNING", "SALES", "PEOPLE", "UNKNOWN (1)"].map((h) => out.indexOf(`${h}\n`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    expect(out).toContain("  land.area: 650 m2  [verified by jason 2026-12-02]\n    from gov (official) · api · high · 2026-12-01\n");
    expect(out).toContain("    agrees: listing (listing) 640 m2\n");
    expect(out).toContain("    CONFLICT: site (third_party) says 600 m2\n");
    // An unknown at the government source and a value at the listing: the value, with the unknown listed.
    expect(out).toContain("  planning.zone: R2\n    from listing (listing) · capture_extract");
    expect(out).toContain("    unknown at: gov (official)\n");
    expect(out).toContain("  nearby sales: 1 stored (gov), nearest 40 m\n");
    // Only-unknown keys come at the end with every source tried and the reason.
    const unknownPart = out.slice(out.indexOf("UNKNOWN (1)"));
    expect(unknownPart).toContain("  hazard.flood (");
    expect(unknownPart).toContain("    tried: gov, site\n    gov: No flood study for this council.\n");
    expect(unknownPart).not.toContain("planning.zone");
    expect(out).toContain("3 resolved (1 verified), 1 unknown.\n");
  });

  it("--json gives the whole resolution for other code", async () => {
    const { landId } = await seed();
    expect(await run(["dossier", "bradbury", "--json"], io())).toBe(0);
    const dossier = JSON.parse(out) as Dossier;
    expect(dossier.property.slug).toBe("1-a-street-bradbury-nsw");
    expect(dossier.resolved.map((r) => r.key)).toEqual(["land.area", "planning.zone", "hazard.flood", "people.population"]);
    const land = dossier.resolved[0]!;
    expect(land.value).toBe(650);
    expect(land.chosen?.fact.id).toBe(landId);
    expect(land.verification?.verified_by).toBe("jason");
    expect(land.conflicts.map((c) => c.source.id)).toEqual(["site"]);
    expect(dossier.resolved[2]!.status).toBe("unknown");
    expect(dossier.market_sales).toEqual({ count: 1, sources: ["gov"], nearest_m: 40 });
  });

  it("says how to start when there are no facts", async () => {
    const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
    await store.upsertProperty({ slug: "1-a-street-bradbury-nsw", address: "1 A Street, Bradbury NSW" });
    store.close();
    expect(await run(["dossier", "bradbury"], io())).toBe(0);
    expect(out).toContain("No facts yet. Run `ba enrich 1-a-street-bradbury-nsw`.");
  });
});

describe("compactValue", () => {
  it("shows text as is, other values as JSON, with the unit, cut at the limit", () => {
    expect(compactValue("R2", null)).toBe("R2");
    expect(compactValue({ a: 1 }, null)).toBe('{"a":1}');
    expect(compactValue(650, "m2")).toBe("650 m2");
    expect(compactValue("x".repeat(250), null, 200)).toBe(`${"x".repeat(200)}... (250 chars)`);
  });
});
