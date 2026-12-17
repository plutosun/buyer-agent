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
 * Two lines per fact: the key and value, then where it came from.
 *   parcel.lot_plan      501//DP1108696
 *     source nsw-spatial-services · 2026-12-17T22:25:39.538Z · api · high · unverified
 */
export function printFacts(facts: readonly StoredFact[], io: Pick<Io, "stdout">): void {
  const width = Math.max(...facts.map((f) => f.key.length)) + 2;
  for (const fact of facts) {
    const verified = fact.verified_by ? `verified by ${fact.verified_by} ${fact.verified_at}` : "unverified";
    const provenance = [
      `source ${fact.source_id}`,
      fact.captured_at,
      fact.method,
      fact.confidence,
      verified,
      ...(fact.superseded_by ? ["superseded"] : []),
    ].join(" · ");
    io.stdout(`${fact.key.padEnd(width)}${showValue(fact)}\n`);
    io.stdout(`  ${provenance}\n`);
    if (fact.sources_tried) io.stdout(`  tried: ${fact.sources_tried.join(", ")}\n`);
    if (fact.note) io.stdout(`  note: ${fact.note}\n`);
    io.stdout(`  cite: ${fact.citation.url}${fact.citation.quote ? `  quote: ${fact.citation.quote}` : ""}\n`);
  }
}
