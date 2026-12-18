import { parseArgs } from "node:util";
import { FACT_GROUPS, FACT_KEYS, type MarketSale, type Property } from "@ba/core";
import { resolveFacts, type Candidate, type ResolvedKey } from "@ba/resolver";
import { UsageError, openStore, paths, resolveProperty, type Io } from "../context.ts";
import { compactValue, printPropertyHeader } from "../format.ts";

export const DOSSIER_USAGE = `ba dossier <property> [--json]            one value per fact, by taxonomy group, with its source and
                                           any conflict; unknowns at the end with the sources tried`;

export interface Dossier {
  property: Property;
  /** Every key that has a fact, resolved, in taxonomy order. */
  resolved: ResolvedKey[];
  /** The nearby sales stored for the valuation (a table of their own, not facts). */
  market_sales: { count: number; sources: string[]; nearest_m: number | null };
}

export async function dossierCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args, options: { json: { type: "boolean" } }, allowPositionals: true });
  if (positionals.length !== 1) throw new UsageError(`Usage:\n${DOSSIER_USAGE}`);
  const store = openStore(paths(io));
  try {
    const property = await resolveProperty(store, positionals[0]!);
    const facts = await store.getFacts(property.id);
    const resolved = resolveFacts(facts, await store.listSources(), await store.getVerifications(property.id));
    const dossier: Dossier = { property, resolved, market_sales: salesSummary(await store.getMarketSales(property.id)) };
    if (values.json) {
      io.stdout(`${JSON.stringify(dossier, null, 2)}\n`);
      return 0;
    }
    printDossier(dossier, io);
    return 0;
  } finally {
    store.close();
  }
}

function salesSummary(sales: readonly MarketSale[]): Dossier["market_sales"] {
  return {
    count: sales.length,
    sources: [...new Set(sales.map((s) => s.source_id))].sort(),
    nearest_m: sales.length ? Math.min(...sales.map((s) => s.distance_m)) : null,
  };
}

function from(c: Candidate): string {
  return `${c.source.id} (${c.source.tier})`;
}

function printDossier({ property, resolved, market_sales }: Dossier, io: Pick<Io, "stdout">): void {
  printPropertyHeader(property, io);
  if (resolved.length === 0) {
    io.stdout(`No facts yet. Run \`ba enrich ${property.slug}\`.\n`);
    return;
  }
  const known = resolved.filter((r) => r.status === "value");
  for (const group of FACT_GROUPS) {
    const keys = known.filter((r) => r.group === group);
    const sales = group === "sales" && market_sales.count > 0;
    if (keys.length === 0 && !sales) continue;
    io.stdout(`${group.toUpperCase()}\n`);
    for (const r of keys) {
      const c = r.chosen!;
      const verified = r.verification
        ? `  [verified${r.verification.action === "corrected" ? ", corrected" : ""} by ${r.verification.verified_by} ${r.verification.verified_at.slice(0, 10)}]`
        : "";
      io.stdout(`  ${r.key}: ${compactValue(r.value, r.unit)}${verified}\n`);
      io.stdout(`    from ${from(c)} · ${c.fact.method} · ${c.fact.confidence} · ${c.fact.captured_at.slice(0, 10)}\n`);
      if (c.fact.note) io.stdout(`    note: ${c.fact.note}\n`);
      for (const a of r.agreeing) io.stdout(`    agrees: ${from(a)} ${compactValue(a.fact.value, a.fact.unit, 80)}\n`);
      for (const x of r.conflicts) io.stdout(`    CONFLICT: ${from(x)} says ${compactValue(x.fact.value, x.fact.unit, 120)}\n`);
      for (const x of r.corrected) io.stdout(`    corrected: ${from(x)} said ${compactValue(x.fact.value, x.fact.unit, 80)}\n`);
      if (r.unknowns.length) io.stdout(`    unknown at: ${r.unknowns.map(from).join(", ")}\n`);
    }
    if (sales) {
      io.stdout(`  nearby sales: ${market_sales.count} stored (${market_sales.sources.join(", ")}), nearest ${market_sales.nearest_m} m\n`);
    }
  }
  const unknown = resolved.filter((r) => r.status === "unknown");
  io.stdout(`\nUNKNOWN (${unknown.length})\n`);
  for (const r of unknown) {
    const tried = [...new Set(r.unknowns.flatMap((u) => u.fact.sources_tried ?? [u.source.id]))];
    io.stdout(`  ${r.key} (${FACT_KEYS[r.key].description})\n    tried: ${tried.join(", ")}\n`);
    for (const u of r.unknowns) if (u.fact.note) io.stdout(`    ${u.source.id}: ${u.fact.note}\n`);
  }
  const verified = resolved.filter((r) => r.verification).length;
  io.stdout(`\n${known.length} resolved (${verified} verified), ${unknown.length} unknown.\n`);
}
