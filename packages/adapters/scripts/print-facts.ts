/**
 * Prints what an adapter emits for the demo listings, from the recorded fixtures
 * (offline). For checking a recording by eye:
 *   node packages/adapters/scripts/print-facts.ts <adapter> [bradbury|parramatta]
 */
import { HttpCache, createEnrichAdapters, isMarketAdapter } from "../src/index.ts";
import { FIXTURES, context, demoProperty } from "../test/demo.ts";

const [id, only] = process.argv.slice(2);
const adapter = createEnrichAdapters(new HttpCache(FIXTURES, { offline: true })).find((a) => a.id === id);
if (!adapter) throw new Error(`No adapter ${id}`);
for (const which of ["bradbury", "parramatta"] as const) {
  if (only && only !== which) continue;
  const property = demoProperty(which);
  const result = isMarketAdapter(adapter)
    ? await adapter.collect(property, context(which))
    : { facts: await adapter.fetch(property, context(which)), marketSales: [] };
  console.log(`== ${which}`);
  for (const f of result.facts) {
    console.log(`${f.key} [${f.source_id}, ${f.method}, ${f.confidence}] ${JSON.stringify(f.value)}${f.unit ? " " + f.unit : ""}`);
    if (f.note) console.log(`    note: ${f.note}`);
    for (const c of f.citations) console.log(`    cite: ${c.url.slice(0, 140)}${c.quote ? `  quote: ${c.quote.slice(0, 120)}` : ""}`);
  }
  if (result.marketSales.length) console.log(`market sales: ${result.marketSales.length}`);
}
