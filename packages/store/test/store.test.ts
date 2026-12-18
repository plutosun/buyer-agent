import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FactInput, SourceInput as Source } from "@ba/core";
import { FactStore, MIGRATIONS } from "../src/index.ts";

const source: Source = {
  id: "nsw-spatial-services",
  name: "NSW Spatial Services",
  kind: "api",
  url: "https://www.spatial.nsw.gov.au/",
  licence_note: null,
};

function fact(propertyId: string, overrides: Partial<FactInput> = {}): FactInput {
  return {
    property_id: propertyId,
    key: "land.area",
    value: 694.56,
    unit: "m2",
    source_id: source.id,
    captured_at: "2026-12-18T09:00:00.000Z",
    method: "api",
    confidence: "high",
    citations: [{ url: "https://portal.spatial.nsw.gov.au/query?a=1" }],
    ...overrides,
  };
}

const listing: Source = {
  id: "unreserved-listing",
  name: "Unreserved listing page",
  kind: "capture",
  url: "https://unreservedrealestate.com.au/",
  licence_note: null,
};

function listingArea(propertyId: string): FactInput {
  return fact(propertyId, {
    value: 689,
    source_id: listing.id,
    captured_at: "2026-12-19T09:00:00.000Z",
    method: "capture_extract",
    confidence: "medium",
    citations: [{ url: "https://unreservedrealestate.com.au/properties/1f53c06d", quote: "689 m²" }],
  });
}

describe("FactStore", () => {
  let store: FactStore;
  let propertyId: string;

  beforeEach(async () => {
    store = FactStore.open(":memory:");
    await store.upsertSource(source);
    const property = await store.upsertProperty({
      slug: "6-creigan-road-bradbury-nsw",
      address: "6 Creigan Road, Bradbury NSW",
      type: "house",
    });
    propertyId = property.id;
  });

  afterEach(() => store.close());

  it("runs every migration", () => {
    expect(store.schemaVersion()).toBe(MIGRATIONS.at(-1)!.version);
  });

  it("round-trips a fact with every field", async () => {
    const input = fact(propertyId, {
      key: "address.geocode",
      value: { lat: -34.086, lng: 150.822, crs: "EPSG:4283" },
      unit: null,
      citations: [
        { url: "https://maps.six.nsw.gov.au/x", quote: "6 CREIGAN ROAD BRADBURY", page: 2, selector: "#a" },
        { url: "https://portal.spatial.nsw.gov.au/y" },
      ],
      note: "first of 1 record",
      stale_after: "2027-12-18T00:00:00.000Z",
    });
    const { added } = await store.addFacts([input]);
    const [stored] = await store.getFacts(propertyId);
    expect(stored).toMatchObject({ ...added[0], superseded_by: null });
    expect(stored!.recorded_at).toMatch(/^2\d{3}-/);
  });

  it("round-trips an unknown", async () => {
    await store.addFacts([
      fact(propertyId, {
        key: "parcel.lot_plan",
        value: null,
        unit: null,
        method: "not_found",
        confidence: "low",
        sources_tried: [source.id],
      }),
    ]);
    const [stored] = await store.getFacts(propertyId, "parcel.lot_plan");
    expect(stored!.value).toBeNull();
    expect(stored!.method).toBe("not_found");
    expect(stored!.sources_tried).toEqual([source.id]);
  });

  it("supersedes the older fact for a key and keeps the history", async () => {
    const first = (await store.addFacts([fact(propertyId)])).added[0]!;
    const second = (
      await store.addFacts([fact(propertyId, { value: 689, captured_at: "2026-12-19T09:00:00.000Z" })])
    ).added[0]!;

    const current = await store.getFacts(propertyId, "land.area");
    expect(current.map((f) => f.value)).toEqual([689]);

    const history = await store.getFacts(propertyId, "land.area", { history: true });
    expect(history.map((f) => f.id)).toEqual([first.id, second.id]);
    expect(history[0]!.superseded_by).toBe(second.id);
    expect(history[1]!.superseded_by).toBeNull();
  });

  it("supersedes within one batch, in order", async () => {
    await store.addFacts([fact(propertyId, { value: 1 }), fact(propertyId, { value: 2 })]);
    expect((await store.getFacts(propertyId, "land.area")).map((f) => f.value)).toEqual([2]);
    expect(await store.getFacts(propertyId, "land.area", { history: true })).toHaveLength(2);
  });

  it("skips a fact equal to the current one", async () => {
    await store.addFacts([fact(propertyId)]);
    const again = await store.addFacts([fact(propertyId)]);
    expect(again).toEqual({ added: [], unchanged: 1 });
    expect(await store.getFacts(propertyId, "land.area", { history: true })).toHaveLength(1);
  });

  it("returns the latest fact per key and source by default", async () => {
    await store.addFacts([
      fact(propertyId, { key: "land.area", value: 1 }),
      fact(propertyId, { key: "address.postcode", value: "2560", unit: null }),
      fact(propertyId, { key: "land.area", value: 2 }),
    ]);
    const facts = await store.getFacts(propertyId);
    expect(facts.map((f) => [f.key, f.value])).toEqual([
      ["address.postcode", "2560"],
      ["land.area", 2],
    ]);
  });

  it("keeps facts from different sources for one key current side by side", async () => {
    await store.upsertSource(listing);
    const cadastre1 = (await store.addFacts([fact(propertyId)])).added[0]!;
    const fromListing = (await store.addFacts([listingArea(propertyId)])).added[0]!;

    // Both current: the listing's 689 does not supersede the cadastre's 694.56.
    const both = await store.getFacts(propertyId, "land.area");
    expect(both.map((f) => [f.source_id, f.value, f.superseded_by])).toEqual([
      ["nsw-spatial-services", 694.56, null],
      ["unreserved-listing", 689, null],
    ]);

    // A re-run from the cadastre supersedes only the cadastre's own fact.
    const cadastre2 = (
      await store.addFacts([fact(propertyId, { captured_at: "2026-12-20T09:00:00.000Z" })])
    ).added[0]!;
    const current = await store.getFacts(propertyId, "land.area");
    expect(current.map((f) => f.id)).toEqual([cadastre2.id, fromListing.id]);

    const history = await store.getFacts(propertyId, "land.area", { history: true });
    expect(history.map((f) => [f.id, f.superseded_by])).toEqual([
      [cadastre1.id, cadastre2.id],
      [cadastre2.id, null],
      [fromListing.id, null],
    ]);

    // And the same listing fact again changes nothing.
    expect(await store.addFacts([listingArea(propertyId)])).toEqual({ added: [], unchanged: 1 });
  });

  it("rejects a fact without a source, and one naming a source it does not know", async () => {
    const { source_id: _omitted, ...noSource } = fact(propertyId);
    await expect(store.addFacts([noSource as FactInput])).rejects.toThrow(/source_id/);
    await expect(store.addFacts([fact(propertyId, { source_id: "nobody" })])).rejects.toThrow(
      /FOREIGN KEY/,
    );
    expect(await store.getFacts(propertyId)).toEqual([]);
  });

  it("rejects a fact for a property it does not know", async () => {
    await expect(store.addFacts([fact("no-such-property")])).rejects.toThrow(/FOREIGN KEY/);
  });

  it("upserts a property by slug and keeps fields that are not given", async () => {
    const updated = await store.upsertProperty({
      slug: "6-creigan-road-bradbury-nsw",
      address: "6 Creigan Road, Bradbury NSW",
      lat: -34.08,
      lng: 150.82,
    });
    expect(updated.id).toBe(propertyId);
    expect(updated.type).toBe("house");
    expect(updated.lat).toBe(-34.08);
    expect(await store.getProperty(updated.slug)).toEqual(updated);
    expect(await store.getProperty(propertyId)).toEqual(updated);
    expect(await store.listProperties()).toHaveLength(1);
  });

  it("lists properties by slug", async () => {
    await store.upsertProperty({ slug: "42-459-463-church-street-parramatta-nsw", address: "42/459-463 Church Street, Parramatta NSW" });
    expect((await store.listProperties()).map((p) => p.slug)).toEqual([
      "42-459-463-church-street-parramatta-nsw",
      "6-creigan-road-bradbury-nsw",
    ]);
  });
});

describe("FactStore on disk", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ba-store-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps facts across reopen and does not re-run migrations", async () => {
    const path = join(dir, "nested", "ba.sqlite");
    const first = FactStore.open(path);
    await first.upsertSource(source);
    const property = await first.upsertProperty({ slug: "a", address: "1 A Street, Bradbury NSW" });
    await first.addFacts([fact(property.id)]);
    first.close();

    const second = FactStore.open(path);
    expect(second.schemaVersion()).toBe(MIGRATIONS.at(-1)!.version);
    expect(await second.getFacts(property.id)).toHaveLength(1);
    second.close();
  });
  it("turns a version-2 database's single citations into lists", async () => {
    // Build a database as migrations 1 and 2 left it, with one fact in the old shape.
    const path = join(dir, "v2.sqlite");
    const db = new Database(path);
    db.exec("create table schema_migrations (version integer primary key, name text not null, applied_at text not null)");
    for (const migration of MIGRATIONS.filter((m) => m.version <= 2)) {
      db.exec(migration.sql);
      db.prepare("insert into schema_migrations values (?, ?, ?)").run(migration.version, migration.name, "2026-12-18T00:00:00.000Z");
    }
    db.prepare("insert into sources values ('nsw-spatial-services', 'NSW Spatial Services', 'api', null, null)").run();
    db.prepare("insert into properties (id, slug, address, created_at, updated_at) values ('p1', 'a', '1 A Street, Bradbury NSW', '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z')").run();
    db.prepare(
      `insert into facts (id, property_id, key, value_json, source_id, captured_at, method, confidence, citation_json, recorded_at)
       values ('7f9c2a4e-1b3d-4c5e-8f6a-0b1c2d3e4f50', 'p1', 'land.area', '694.56', 'nsw-spatial-services',
               '2026-12-18T00:00:00.000Z', 'api', 'high', '{"url":"https://portal.spatial.nsw.gov.au/q","quote":"x"}',
               '2026-12-18T00:00:00.000Z')`,
    ).run();
    db.close();

    const store = FactStore.open(path);
    expect(store.schemaVersion()).toBe(MIGRATIONS.at(-1)!.version);
    const [migrated] = await store.getFacts("p1");
    expect(migrated!.citations).toEqual([{ url: "https://portal.spatial.nsw.gov.au/q", quote: "x" }]);
    // Stored before sources had a tier: WP0's address source becomes official, not the third-party default.
    expect((await store.getSource("nsw-spatial-services"))?.tier).toBe("official");
    store.close();
  });
});
