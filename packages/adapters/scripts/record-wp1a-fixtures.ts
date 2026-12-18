/**
 * Records the responses the WP1a adapter tests replay.
 *
 *   node packages/adapters/scripts/record-wp1a-fixtures.ts <adapter>... [--all] [--only-bradbury | --only-parramatta]
 *
 * Runs each adapter for the two demo listings through the working cache (data/cache:
 * a response already there is reused, a miss goes to the service once), and writes a
 * trimmed copy of every response the adapter read to test/fixtures/<namespace>/, in the
 * cache's own format and file name, so the tests replay it offline. Trimming keeps the
 * fixtures small: big lists are cut to what the tests need (see TRIMMERS).
 *
 * Public government and OpenStreetMap data for two listed addresses; no personal data.
 * Credentials are never part of a cached response (HttpCache does not store secret
 * headers), so fixtures cannot hold them either.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DownloadStore,
  HttpCache,
  commuteFact,
  createEnrichAdapters,
  isMarketAdapter,
  type AdapterContext,
  type CachedResponse,
} from "../src/index.ts";
import { FIXTURES, NOW, addressFacts, demoProperty } from "../test/demo.ts";
import { TRIMMERS } from "./trimmers.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");

class RecordingCache extends HttpCache {
  readonly #fixtures = new HttpCache(FIXTURES, { offline: true });
  readonly written: string[] = [];

  protected override onResponse(namespace: string, label: string, entry: CachedResponse): CachedResponse {
    if (namespace === "nsw-address") return entry; // WP0's fixtures, recorded already
    const trim = TRIMMERS[namespace];
    const trimmed = trim ? trim(entry) : entry;
    const path = this.#fixtures.pathFor(namespace, entry.url, label);
    this.written.push(path);
    void mkdir(dirname(path), { recursive: true }).then(() => writeFile(path, JSON.stringify(trimmed, null, 2), "utf8"));
    return entry;
  }
}

const ids = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const cache = new RecordingCache(join(ROOT, "data", "cache"));
const adapters = createEnrichAdapters(cache).filter((a) => process.argv.includes("--all") || ids.includes(a.id));
if (adapters.length === 0) {
  console.error("Name the adapters to record, or --all.");
  process.exit(2);
}
const env: Record<string, string | undefined> = { ...process.env };
// The commute adapter's API key, from the root .env (git-ignored). It is sent as a header
// the cache never stores, so it cannot reach a fixture; it is never printed.
const dotenv = join(ROOT, ".env");
if (!env.TFNSW_API_KEY && existsSync(dotenv)) {
  const line = readFileSync(dotenv, "utf8").split(/\r?\n/).find((l) => l.startsWith("TFNSW_API_KEY="));
  if (line) env.TFNSW_API_KEY = line.slice("TFNSW_API_KEY=".length).trim();
}
/** The demo personas' own destinations, recorded with the defaults. */
const PERSONA_DESTINATIONS = {
  bradbury: [{ label: "Campbelltown Hospital", query: "Campbelltown Hospital" }],
  parramatta: [{ label: "Parramatta CBD", query: "Parramatta CBD" }],
} as const;

for (const adapter of adapters) {
  const properties = (["bradbury", "parramatta"] as const).filter((w) => !process.argv.some((a) => a.startsWith("--only-") && a !== `--only-${w}`));
  for (const which of properties) {
    const context: AdapterContext = {
      facts: addressFacts(which),
      now: NOW,
      downloads: new DownloadStore(join(ROOT, "data", "downloads")),
      env,
    };
    const property = demoProperty(which);
    const collected = isMarketAdapter(adapter) ? await adapter.collect(property, context) : null;
    const facts = collected
      ? collected.facts
      : adapter.id === "commute"
        ? [await commuteFact(cache, property, context, PERSONA_DESTINATIONS[which])]
        : await adapter.fetch(property, context);
    const sales = collected ? `, ${collected.marketSales.length} market sale(s)` : "";
    console.log(`${adapter.id} ${which}: ${facts.length} facts, ${facts.filter((f) => f.method === "not_found").length} unknown${sales}`);
  }
}
// Let the fixture writes finish.
await new Promise((resolve) => setTimeout(resolve, 200));
console.log(`${new Set(cache.written).size} fixture file(s) written under ${FIXTURES}`);
