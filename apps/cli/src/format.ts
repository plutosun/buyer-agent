import type { Property } from "@ba/core";
import type { StoredFact } from "@ba/store";
import type { Io } from "./context.ts";

export function printPropertyHeader(property: Property, io: Pick<Io, "stdout">): void {
  const lines = [
    `${property.address}  [${property.slug}, ${property.type ?? "type unknown"}]`,
    `  lot/plan: ${property.lot_plan ?? "unknown"}   point: ${
      property.lat !== null && property.lng !== null
        ? `${property.lat.toFixed(6)}, ${property.lng.toFixed(6)}`
        : "unknown"
    }`,
    `  listing: ${property.listing_url ?? "none"}`,
  ];
  io.stdout(`${lines.join("\n")}\n\n`);
}

function showValue(fact: StoredFact): string {
  if (fact.method === "not_found") return "UNKNOWN";
  const value = typeof fact.value === "string" ? fact.value : JSON.stringify(fact.value);
  return fact.unit ? `${value} ${fact.unit}` : value;
}

/**
 * Facts grouped by key. Under each key, every source's current value (or, with
 * --history, every version), then where it came from. No value is picked as "the"
 * answer here: when sources disagree, all of them are shown.
 *
 *   land.area
 *     694.56 m2
 *       source nsw-spatial-services · 2026-12-17T22:25:39.746Z · api · high · unverified
 *       cite: https://...  quote: "planlotarea":694.55999999999995
 *     689 m2
 *       source unreserved-listing · ...
 */
export function printFacts(facts: readonly StoredFact[], io: Pick<Io, "stdout">): void {
  const byKey = new Map<string, StoredFact[]>();
  for (const fact of facts) byKey.set(fact.key, [...(byKey.get(fact.key) ?? []), fact]);
  for (const [key, group] of byKey) {
    io.stdout(`${key}\n`);
    for (const fact of group) {
      const verified = fact.verified_by ? `verified by ${fact.verified_by} ${fact.verified_at}` : "unverified";
      const provenance = [
        `source ${fact.source_id}`,
        fact.captured_at,
        fact.method,
        fact.confidence,
        verified,
        ...(fact.superseded_by ? ["superseded"] : []),
      ].join(" · ");
      io.stdout(`  ${showValue(fact)}\n`);
      io.stdout(`    ${provenance}\n`);
      if (fact.sources_tried) io.stdout(`    tried: ${fact.sources_tried.join(", ")}\n`);
      if (fact.note) io.stdout(`    note: ${fact.note}\n`);
      for (const citation of fact.citations) {
        const where = [
          citation.page === undefined ? null : `page ${citation.page}`,
          citation.selector === undefined ? null : `at ${citation.selector}`,
          citation.quote === undefined ? null : `quote: ${citation.quote}`,
        ].filter(Boolean);
        io.stdout(`    cite: ${citation.url}${where.length ? `  ${where.join("  ")}` : ""}\n`);
      }
    }
  }
}

/**
 * A value on one line: text as is, anything else as compact JSON, with the unit, cut at
 * `max` characters (the whole value is in `ba facts` and `--json`).
 */
export function compactValue(value: unknown, unit: string | null, max = 200): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const shown = text.length > max ? `${text.slice(0, max)}... (${text.length} chars)` : text;
  return unit ? `${shown} ${unit}` : shown;
}
