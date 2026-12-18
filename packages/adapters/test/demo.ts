import { join } from "node:path";
import { FactSchema, type Fact, type Property } from "@ba/core";
import { DownloadStore, type AdapterContext } from "../src/index.ts";

/** The two demo listings as the store holds them, and what earlier adapters know about them. */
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

export function context(which: keyof typeof DEMO, env: Record<string, string> = {}): AdapterContext {
  return { facts: addressFacts(which), now: NOW, downloads: new DownloadStore(DOWNLOAD_FIXTURES), env };
}
