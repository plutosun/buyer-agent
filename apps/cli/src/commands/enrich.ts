import { parseArgs } from "node:util";
import { unknownFact, type Fact, type FactKey } from "@ba/core";
import {
  AdapterSkipped,
  createEnrichAdapters,
  isMarketAdapter,
  type Adapter,
  type AdapterContext,
} from "@ba/adapters";
import type { FactStore } from "@ba/store";
import {
  UsageError,
  adapterEnv,
  now,
  openCache,
  openDownloads,
  openStore,
  paths,
  resolveProperty,
  type Io,
} from "../context.ts";

export const ENRICH_USAGE = `ba enrich <property> [--only <adapter>]...   fill the dossier from every public source
                                           (adapters: planning, hazards, terrain, sales, schools,
                                           transport, places, crime, people, market, development,
                                           commute)`;

export async function enrichCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { only: { type: "string", multiple: true } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new UsageError(`Usage:\n${ENRICH_USAGE}`);
  const p = paths(io);
  const all = createEnrichAdapters(openCache(p, io));
  const only = values.only ?? [];
  const unknownIds = only.filter((id) => !all.some((a) => a.id === id));
  if (unknownIds.length > 0) {
    throw new UsageError(`Unknown adapter: ${unknownIds.join(", ")}. Adapters: ${all.map((a) => a.id).join(", ")}`);
  }
  const adapters = only.length > 0 ? all.filter((a) => only.includes(a.id)) : all;

  const store = openStore(p);
  try {
    const property = await resolveProperty(store, positionals[0]!);
    io.stdout(`Enriching ${property.slug}\n`);
    let failures = 0;
    for (const adapter of adapters) {
      for (const source of adapter.sources) await store.upsertSource(source);
      const context: AdapterContext = {
        facts: await store.getFacts(property.id),
        now: now(io),
        downloads: openDownloads(p),
        env: adapterEnv(p, io),
      };
      try {
        let facts: Fact[];
        let salesNote = "";
        if (isMarketAdapter(adapter)) {
          const result = await adapter.collect(property, context);
          facts = result.facts;
          await store.replaceMarketSales(property.id, adapter.marketSource, result.marketSales);
          salesNote = `, ${result.marketSales.length} nearby sale(s) stored`;
        } else {
          facts = await adapter.fetch(property, context);
        }
        const { added, unchanged } = await store.addFacts(facts);
        const unknowns = facts.filter((f) => f.method === "not_found").length;
        io.stdout(
          `  ${adapter.id.padEnd(12)} ${added.length} new, ${unchanged} unchanged, ${unknowns} unknown${salesNote}\n`,
        );
      } catch (error) {
        if (error instanceof AdapterSkipped) {
          io.stdout(`  ${adapter.id.padEnd(12)} skipped: ${error.message}\n`);
          continue;
        }
        failures++;
        const message = error instanceof Error ? error.message : String(error);
        const stored = await storeFailure(store, adapter, property.id, message);
        io.stderr(`  ${adapter.id.padEnd(12)} failed: ${message}\n`);
        if (stored > 0) io.stderr(`  ${" ".repeat(12)} stored ${stored} unknown(s) with the reason\n`);
      }
    }
    return failures > 0 ? 1 : 0;
  } finally {
    store.close();
  }
}

/**
 * When an adapter fails as a whole, each key it answers becomes unknown with the reason,
 * unless its source already has a current fact for the key: a failed re-run must not
 * replace a value already found.
 */
async function storeFailure(store: FactStore, adapter: Adapter, propertyId: string, message: string): Promise<number> {
  const current = await store.getFacts(propertyId);
  const facts: Fact[] = [];
  for (const [key, sourceId] of Object.entries(adapter.produces) as [FactKey, string][]) {
    if (current.some((f) => f.key === key && f.source_id === sourceId)) continue;
    facts.push(
      unknownFact({
        property_id: propertyId,
        key,
        source_id: sourceId,
        captured_at: new Date().toISOString(),
        confidence: "low",
        note: `The ${adapter.id} adapter failed: ${message}`,
      }),
    );
  }
  return (await store.addFacts(facts)).added.length;
}
