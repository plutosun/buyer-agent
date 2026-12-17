import type { Fact, Property, Source } from "@ba/core";

/**
 * A source adapter turns a property into facts from one source. Adapters and
 * capture extraction emit the same Fact records, so a licensed provider can
 * replace a capture later without touching features (design section 5).
 *
 * A value an adapter looked for and could not get
 * is an unknown fact (value null, method not_found), never a missing row.
 */
export interface Adapter {
  readonly id: string;
  readonly source: Source;
  fetch(property: Property): Promise<Fact[]>;
}
