import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { FactSchema, type Fact, type Property } from "@ba/core";
import { expect } from "vitest";
import { DownloadStore, HttpCache, type AdapterContext, type CachedResponse } from "../src/index.ts";

export const FIXTURES = join(import.meta.dirname, "fixtures");
export const DOWNLOAD_FIXTURES = join(FIXTURES, "downloads");

export const DEMO = {
  bradbury: { slug: "6-creigan-road-bradbury-nsw", address: "6 Creigan Rd, Bradbury NSW" },
  parramatta: { slug: "42-459-463-church-street-parramatta-nsw", address: "42/459-463 Church St, Parramatta NSW" },
} as const;

/** A demo property as the store holds it after `ba property add` (lat/lng from the geocoder). */
export function demoProperty(which: keyof typeof DEMO): Property {
  const { slug, address } = DEMO[which];
  const point =
    which === "bradbury"
      ? { lat: -34.08638905543963, lng: 150.8224159141047 }
      : { lat: -33.80428323214273, lng: 151.00557608969703 };
  return {
    id: `id-${slug}`,
    slug,
    address,
    gnaf_pid: null,
    lot_plan: which === "bradbury" ? "501//DP1108696" : null,
    ...point,
    type: which === "bradbury" ? "house" : "strata",
    listing_url: null,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
  };
}

/** The facts WP0's address adapter stored, as later adapters see them. */
export function addressFacts(which: keyof typeof DEMO): Fact[] {
  const property = demoProperty(which);
  const base = {
    property_id: property.id,
    source_id: "nsw-spatial-services",
    captured_at: "2026-12-17T22:25:39.746Z",
    method: "api" as const,
    confidence: "high" as const,
    citations: [{ url: "https://maps.six.nsw.gov.au/services/public/Address_Location?x=1" }],
  };
  return [
    FactSchema.parse({ ...base, key: "address.lga", value: which === "bradbury" ? "Campbelltown" : "City Of Parramatta" }),
    FactSchema.parse({ ...base, key: "address.postcode", value: which === "bradbury" ? "2560" : "2150" }),
  ];
}

/** "Now" in the tests: the day the fixtures were recorded. */
export const NOW = new Date("2026-12-18T00:00:00.000Z");

export function offlineCache(): HttpCache {
  return new HttpCache(FIXTURES, { offline: true });
}

export function context(which: keyof typeof DEMO, env: Record<string, string> = {}): AdapterContext {
  return { facts: addressFacts(which), now: NOW, downloads: new DownloadStore(DOWNLOAD_FIXTURES), env };
}

/** Every recorded response under a fixture namespace, by URL. */
export function recorded(namespace: string): Map<string, CachedResponse> {
  const dir = join(FIXTURES, namespace);
  return new Map(
    readdirSync(dir)
      .filter((name) => name.endsWith(".json") && statSync(join(dir, name)).isFile())
      .map((name) => {
        const entry = JSON.parse(readFileSync(join(dir, name), "utf8")) as CachedResponse;
        return [entry.url, entry];
      }),
  );
}

export function byKey(facts: readonly Fact[]): Record<string, Fact> {
  return Object.fromEntries(facts.map((f) => [f.key, f]));
}

/**
 * The rules every adapter's facts keep: valid, from a declared source, cited, and each
 * quote found verbatim in the response it cites.
 */
export function expectSourcedFacts(facts: readonly Fact[], responses: Map<string, { body: string }>, sources: string[]): void {
  for (const fact of facts) {
    expect(FactSchema.parse(fact)).toEqual(fact);
    expect(sources, `${fact.key} has a declared source`).toContain(fact.source_id);
    if (fact.method === "not_found") continue;
    expect(fact.citations.length, `${fact.key} has a citation`).toBeGreaterThan(0);
    expect(fact.citations.some((c) => c.quote), `${fact.key} has a quote`).toBe(true);
    for (const citation of fact.citations) {
      const response = responses.get(citation.url);
      expect(response, `${fact.key} cites a recorded request: ${citation.url}`).toBeDefined();
      if (citation.quote) expect(response!.body, `${fact.key} quote`).toContain(citation.quote);
    }
  }
}
