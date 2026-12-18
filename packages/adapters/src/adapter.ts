import type { Fact, FactKey, MarketSaleInput, Property, Source } from "@ba/core";
import type { DownloadStore } from "./downloads.ts";

/**
 * What an adapter may read besides the property row: the facts already stored (an
 * earlier adapter's LGA or postcode), the time "now" for windows such as "the last 24
 * months" (fixed in tests), big downloaded files, and the environment (API keys).
 */
export interface AdapterContext {
  facts: readonly Fact[];
  now: Date;
  downloads: DownloadStore;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * A source adapter turns a property into facts. Adapters and capture extraction emit
 * the same Fact records, so a licensed provider can replace a capture later without
 * touching features (design section 5).
 *
 * A value an adapter looked for and could not get is an unknown fact (value null,
 * method not_found), never a missing row.
 */
export interface Adapter {
  readonly id: string;
  /** Every source whose facts this adapter emits. */
  readonly sources: readonly Source[];
  /**
   * The keys this adapter answers, each with the source that answers it. When the
   * adapter fails as a whole (a service is down or blocks), `ba enrich` stores each of
   * these as unknown with the reason.
   */
  readonly produces: Partial<Record<FactKey, string>>;
  fetch(property: Property, context?: AdapterContext): Promise<Fact[]>;
}

/** An adapter that also collects market records (sales near the property). */
export interface MarketAdapter extends Adapter {
  /** The source the market sales are filed under. */
  readonly marketSource: string;
  collect(property: Property, context?: AdapterContext): Promise<{ facts: Fact[]; marketSales: MarketSaleInput[] }>;
}

export function isMarketAdapter(adapter: Adapter): adapter is MarketAdapter {
  return typeof (adapter as Partial<MarketAdapter>).collect === "function";
}

/** Thrown when an adapter cannot run at all for a reason that is not the source's fault (no API key). */
export class AdapterSkipped extends Error {
  override name = "AdapterSkipped";
}
