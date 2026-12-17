/**
 * Records the real responses the nsw-address adapter tests replay.
 *
 *   node packages/adapters/scripts/record-fixtures.ts
 *
 * It runs the adapter for the two demo listings with the cache pointed at
 * test/fixtures/, so each response is fetched once and saved in the cache's own
 * format. Files already there are reused, not fetched again: delete them to
 * re-record. Public NSW government data for two listed addresses; no personal data.
 */
import { join } from "node:path";
import type { Property } from "@ba/core";
import { HttpCache, createNswAddressAdapter } from "../src/index.ts";

export const DEMO_ADDRESSES = [
  { slug: "6-creigan-road-bradbury-nsw", address: "6 Creigan Rd, Bradbury NSW" },
  { slug: "42-459-463-church-street-parramatta-nsw", address: "42/459-463 Church St, Parramatta NSW" },
];

const fixtures = join(import.meta.dirname, "..", "test", "fixtures");
const adapter = createNswAddressAdapter(new HttpCache(fixtures));

for (const { slug, address } of DEMO_ADDRESSES) {
  const property: Property = {
    id: slug,
    slug,
    address,
    gnaf_pid: null,
    lot_plan: null,
    lat: null,
    lng: null,
    type: null,
    listing_url: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const facts = await adapter.fetch(property);
  console.log(`${address}: ${facts.length} facts`);
}
