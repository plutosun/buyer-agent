import { FACT_GROUPS, FACT_KEYS, FACT_KEY_LIST, type Fact, type FactGroup, type FactKey, type Source, type SourceTier, type Verification } from "@ba/core";

/**
 * Picks one value per fact key from the facts every source gave (design 6.4).
 *
 * - Sources are ranked by tier for the key's taxonomy group: manual (Jason's own entry
 *   or correction) first, then official, listing and third-party sources. Within a
 *   tier: higher confidence, then the newer capture.
 * - Two values agree when they are equal; numbers within the key's tolerance (land
 *   area ±2%), strings ignoring case and spacing. Otherwise the higher-ranked value is
 *   resolved and every other is listed as a conflict.
 * - An unknown from one source and a value from another resolve to the value; the
 *   unknown is still listed. A key with only unknowns resolves to unknown.
 * - A fact Jason corrected never wins; the correction (a manual fact) does. A resolved
 *   fact is verified when it has an acceptance, or is itself a correction.
 *
 * Pure: give it the current facts, the sources and the verifications.
 */

export const DEFAULT_TIER_ORDER: readonly SourceTier[] = ["manual", "official", "listing", "third_party"];

/** The tier order per taxonomy group. Every group uses the default today; WP2 may change one. */
export const GROUP_TIER_ORDER: Readonly<Record<FactGroup, readonly SourceTier[]>> = Object.fromEntries(
  FACT_GROUPS.map((g) => [g, DEFAULT_TIER_ORDER]),
) as Record<FactGroup, readonly SourceTier[]>;

export interface Tolerance {
  /** Agree when |a - b| <= relative * max(|a|, |b|). */
  relative?: number;
  /** Agree when |a - b| <= absolute. */
  absolute?: number;
}

/** Numeric tolerance per key; a key not listed must match exactly. */
export const TOLERANCES: Readonly<Partial<Record<FactKey, Tolerance>>> = {
  "land.area": { relative: 0.02 },
  "terrain.elevation": { absolute: 1 },
  "terrain.slope_pct": { absolute: 1 },
  "infrastructure.transmission_line_distance": { absolute: 10 },
};

export interface SourceInfo {
  id: string;
  name: string | null;
  tier: SourceTier;
}

export interface Candidate {
  fact: Fact;
  source: SourceInfo;
}

export interface ResolvedKey {
  key: FactKey;
  group: FactGroup;
  status: "value" | "unknown";
  /** The resolved value (null when unknown). */
  value: Fact["value"];
  unit: string | null;
  chosen: Candidate | null;
  /** Other sources whose value agrees with the resolved one. */
  agreeing: Candidate[];
  /** Other sources with a different value, highest rank first. */
  conflicts: Candidate[];
  /** Values Jason corrected; the correction replaces them. */
  corrected: Candidate[];
  /** Sources that looked and found nothing. */
  unknowns: Candidate[];
  /** The verification that covers the resolved fact, if any. */
  verification: Verification | null;
}

const CONFIDENCE_RANK = { high: 0, medium: 1, low: 2 } as const;

function normalise(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Stable JSON with sorted object keys, for comparing structured values. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Whether two values of a key agree (see the tolerances). */
export function valuesAgree(key: FactKey, a: Fact["value"], b: Fact["value"]): boolean {
  if (typeof a === "number" && typeof b === "number") {
    const t = TOLERANCES[key] ?? {};
    const diff = Math.abs(a - b);
    if (diff === 0) return true;
    if (t.absolute !== undefined && diff <= t.absolute) return true;
    if (t.relative !== undefined && diff <= t.relative * Math.max(Math.abs(a), Math.abs(b))) return true;
    return false;
  }
  if (typeof a === "string" && typeof b === "string") return normalise(a) === normalise(b);
  return canonical(a) === canonical(b);
}

function sourceInfo(sourceId: string, sources: ReadonlyMap<string, Source>): SourceInfo {
  const s = sources.get(sourceId);
  // A source missing from the registry ranks last.
  return { id: sourceId, name: s?.name ?? null, tier: s?.tier ?? "third_party" };
}

/** Orders candidates best first: tier for the group, then confidence, then newer capture. */
function compare(group: FactGroup) {
  const order = GROUP_TIER_ORDER[group];
  return (a: Candidate, b: Candidate): number =>
    order.indexOf(a.source.tier) - order.indexOf(b.source.tier) ||
    CONFIDENCE_RANK[a.fact.confidence] - CONFIDENCE_RANK[b.fact.confidence] ||
    b.fact.captured_at.localeCompare(a.fact.captured_at) ||
    a.source.id.localeCompare(b.source.id);
}

/** Resolves one key from its current facts (one per source). */
export function resolveKey(
  key: FactKey,
  facts: readonly Fact[],
  sources: ReadonlyMap<string, Source>,
  verifications: readonly Verification[] = [],
): ResolvedKey {
  const group = FACT_KEYS[key].group;
  const correctedIds = new Set(verifications.filter((v) => v.action === "corrected").map((v) => v.fact_id));
  const candidates = facts.filter((f) => f.key === key).map((fact) => ({ fact, source: sourceInfo(fact.source_id, sources) }));
  const sorted = [...candidates].sort(compare(group));
  const unknowns = sorted.filter((c) => c.fact.value === null);
  const corrected = sorted.filter((c) => c.fact.value !== null && correctedIds.has(c.fact.id));
  const known = sorted.filter((c) => c.fact.value !== null && !correctedIds.has(c.fact.id));
  const chosen = known[0] ?? null;
  const others = known.slice(1);
  const agreeing = chosen ? others.filter((c) => valuesAgree(key, chosen.fact.value, c.fact.value)) : [];
  const conflicts = chosen ? others.filter((c) => !valuesAgree(key, chosen.fact.value, c.fact.value)) : [];
  const verification = chosen
    ? ([...verifications]
        .filter((v) => (v.action === "accepted" && v.fact_id === chosen.fact.id) || (v.action === "corrected" && v.correction_fact_id === chosen.fact.id))
        .sort((a, b) => b.verified_at.localeCompare(a.verified_at))[0] ?? null)
    : null;
  return {
    key,
    group,
    status: chosen ? "value" : "unknown",
    value: chosen ? chosen.fact.value : null,
    unit: chosen?.fact.unit ?? null,
    chosen,
    agreeing,
    conflicts,
    corrected,
    unknowns,
    verification,
  };
}

/**
 * Resolves every key that has at least one fact, in taxonomy order (by group, then key).
 * `facts` should be the current facts (one per key and source), as the store returns them.
 */
export function resolveFacts(
  facts: readonly Fact[],
  sources: readonly Source[],
  verifications: readonly Verification[] = [],
): ResolvedKey[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const keys = new Set(facts.map((f) => f.key));
  return FACT_KEY_LIST.filter((k) => keys.has(k))
    .sort((a, b) => FACT_GROUPS.indexOf(FACT_KEYS[a].group) - FACT_GROUPS.indexOf(FACT_KEYS[b].group))
    .map((k) => resolveKey(k, facts, byId, verifications));
}
