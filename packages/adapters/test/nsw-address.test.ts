import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactSchema, parseAddress, type Fact, type Property } from "@ba/core";
import {
  CacheMissError,
  HttpCache,
  NSW_SPATIAL_SOURCE,
  createNswAddressAdapter,
  geocoderUrl,
  propertyUpdateFromFacts,
  type CachedResponse,
} from "../src/index.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");

function property(slug: string, address: string): Property {
  return {
    id: `id-${slug}`,
    slug,
    address,
    gnaf_pid: null,
    lot_plan: null,
    lat: null,
    lng: null,
    type: null,
    listing_url: null,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
  };
}

function byKey(facts: Fact[]): Record<string, Fact> {
  return Object.fromEntries(facts.map((f) => [f.key, f]));
}

/** Every recorded response, by URL. */
function recorded(): Map<string, CachedResponse> {
  const dir = join(FIXTURES, "nsw-address");
  return new Map(
    readdirSync(dir).map((name) => {
      const entry = JSON.parse(readFileSync(join(dir, name), "utf8")) as CachedResponse;
      return [entry.url, entry];
    }),
  );
}

const offline = () => createNswAddressAdapter(new HttpCache(FIXTURES, { offline: true }));

describe("nsw-address adapter on recorded responses", () => {
  it("returns lot/plan, land area and the address for the house", async () => {
    const facts = await offline().fetch(property("6-creigan-road-bradbury-nsw", "6 Creigan Rd, Bradbury NSW"));
    const f = byKey(facts);

    expect(Object.keys(f).sort()).toEqual([
      "address.formatted",
      "address.geocode",
      "address.lga",
      "address.postcode",
      "address.propid",
      "land.area",
      "parcel.lot_plan",
    ]);
    expect(f["address.formatted"]!.value).toBe("6 Creigan Road, Bradbury NSW 2560");
    expect(f["address.geocode"]!.value).toEqual({
      lat: -34.08638905543963,
      lng: 150.8224159141047,
      crs: "EPSG:4283",
    });
    expect(f["address.propid"]!.value).toBe(3307685);
    expect(f["address.lga"]!.value).toBe("Campbelltown");
    expect(f["address.postcode"]!.value).toBe("2560");
    expect(f["parcel.lot_plan"]!.value).toBe("501//DP1108696");
    expect(f["land.area"]).toMatchObject({ value: 694.56, unit: "m2", confidence: "high" });
  });

  it("marks the strata unit's own lot unknown and lists both strata plans", async () => {
    const facts = await offline().fetch(
      property("42-459-463-church-street-parramatta-nsw", "42/459-463 Church St, Parramatta NSW"),
    );
    const f = byKey(facts);

    expect(f["parcel.lot_plan"]).toMatchObject({
      value: null,
      method: "not_found",
      sources_tried: [NSW_SPATIAL_SOURCE.id],
    });
    expect(f["parcel.lot_plan"]!.note).toMatch(/strata plan's footprint \(\/\/SP89502, \/\/SP89503\)/);
    expect(f["strata.plan_number"]).toMatchObject({ value: ["SP89502", "SP89503"], confidence: "medium" });
    expect(f["address.propid"]).toMatchObject({ value: [3768264, 3781370], confidence: "medium" });
    expect(f["address.geocode"]!.confidence).toBe("medium");
    expect(f["address.geocode"]!.note).toMatch(/2 address records match; their points are up to 23 m apart/);
    expect(f["address.formatted"]!.note).toMatch(/not unit 42's/);
    expect(f["address.lga"]!.value).toBe("City Of Parramatta");
    expect(f["land.area"]).toBeUndefined();
  });

  it("cites both parcel requests for the strata plan numbers and the unknown lot", async () => {
    const facts = byKey(
      await offline().fetch(property("42-459-463-church-street-parramatta-nsw", "42/459-463 Church St, Parramatta NSW")),
    );
    const parcelUrls = [...recorded().keys()].filter((url) => url.includes("/MapServer/8/query")).sort();
    const sp89502 = parcelUrls.find((url) => url.includes("151.00557608844767"))!;
    const sp89503 = parcelUrls.find((url) => url.includes("151.00547615800096"))!;
    expect(facts["strata.plan_number"]!.citations).toEqual([
      { url: sp89502, quote: '"planlabel":"SP89502"' },
      { url: sp89503, quote: '"planlabel":"SP89503"' },
    ]);
    expect(facts["parcel.lot_plan"]!.citations).toEqual([
      { url: sp89502, quote: '"lotidstring":"//SP89502"' },
      { url: sp89503, quote: '"lotidstring":"//SP89503"' },
    ]);
    expect(facts["address.propid"]!.citations.map((c) => c.quote)).toEqual([
      '"propid":3768264',
      '"propid":3781370',
    ]);
  });

  it("emits valid, sourced facts whose citations are the requests and whose quotes are in the responses", async () => {
    const responses = recorded();
    for (const [slug, address] of [
      ["6-creigan-road-bradbury-nsw", "6 Creigan Rd, Bradbury NSW"],
      ["42-459-463-church-street-parramatta-nsw", "42/459-463 Church St, Parramatta NSW"],
    ] as const) {
      for (const fact of await offline().fetch(property(slug, address))) {
        expect(FactSchema.parse(fact)).toEqual(fact);
        expect(fact.source_id).toBe(NSW_SPATIAL_SOURCE.id);
        expect(fact.citations.length, `${fact.key} has a citation`).toBeGreaterThan(0);
        const cited = fact.citations.map((citation) => {
          const response = responses.get(citation.url);
          expect(response, `${fact.key} cites a recorded request`).toBeDefined();
          if (citation.quote) expect(response!.body).toContain(citation.quote);
          return response!;
        });
        // A fact is as old as the oldest response it rests on.
        expect(fact.captured_at).toBe(cited.map((r) => r.fetched_at).sort()[0]);
      }
    }
  });

  it("derives the property row from the facts", async () => {
    const house = await offline().fetch(property("6-creigan-road-bradbury-nsw", "6 Creigan Rd, Bradbury NSW"));
    expect(propertyUpdateFromFacts(parseAddress("6 Creigan Rd, Bradbury NSW"), house)).toEqual({
      lat: -34.08638905543963,
      lng: 150.8224159141047,
      lot_plan: "501//DP1108696",
      type: "house",
    });
    const unit = await offline().fetch(
      property("42-459-463-church-street-parramatta-nsw", "42/459-463 Church St, Parramatta NSW"),
    );
    expect(propertyUpdateFromFacts(parseAddress("42/459-463 Church St, Parramatta NSW"), unit)).toMatchObject({
      lot_plan: null,
      type: "strata",
    });
  });
});

describe("nsw-address adapter when the geocoder answers with another address", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ba-cache-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("stores unknowns instead of the neighbour's facts", async () => {
    // The geocoder returns the closest house number when the number does not exist
    // (seen live for 9999 Creigan Road). Replay the recorded answer for number 6
    // as the answer to a request for number 9999.
    const cache = new HttpCache(dir, { offline: true });
    const asked = parseAddress("9999 Creigan Rd, Bradbury NSW");
    const url = geocoderUrl(asked);
    const answer = [...recorded().values()].find((r) => r.url.includes("houseNumber=6&"))!;
    const path = cache.pathFor("nsw-address", url, "geocode 9999 Creigan Bradbury");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ ...answer, url }));

    const facts = await createNswAddressAdapter(cache).fetch(property("x", "9999 Creigan Rd, Bradbury NSW"));
    expect(facts.map((f) => [f.key, f.method, f.value])).toEqual([
      ["address.geocode", "not_found", null],
      ["address.propid", "not_found", null],
      ["parcel.lot_plan", "not_found", null],
    ]);
    expect(facts[0]!.note).toMatch(/it returned: 6 CREIGAN ROAD BRADBURY/);
  });
});

describe("HttpCache", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ba-cache-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("calls the service once and then answers from disk", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const cache = new HttpCache(dir, { fetch: fakeFetch });
    const first = await cache.get("ns", "https://example.test/a?b=1", "label");
    const second = await cache.get("ns", "https://example.test/a?b=1", "label");
    expect(calls).toBe(1);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ status: 200, body: '{"ok":true}', content_type: "application/json" });
  });

  it("does not cache a failed response", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response("busy", { status: 503 });
    }) as typeof fetch;
    const cache = new HttpCache(dir, { fetch: fakeFetch });
    await expect(cache.get("ns", "https://example.test/x", "x")).rejects.toThrow(/HTTP 503/);
    await expect(cache.get("ns", "https://example.test/x", "x")).rejects.toThrow(/HTTP 503/);
    expect(calls).toBe(2);
  });

  it("refuses to call the service when offline", async () => {
    const cache = new HttpCache(dir, { offline: true });
    await expect(cache.get("ns", "https://example.test/y", "y")).rejects.toBeInstanceOf(CacheMissError);
  });
});
