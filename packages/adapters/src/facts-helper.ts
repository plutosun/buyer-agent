import { makeFact, unknownFact, type Citation, type Confidence, type Fact, type FactKey } from "@ba/core";

/**
 * Something a fact rests on: an API response (a CachedResponse fits) or the part of a
 * downloaded file that was read. `body` is the text quotes are checked against.
 */
export interface Evidence {
  url: string;
  fetched_at: string;
  body: string;
}

/** A JSON field to quote: `"field":value`, the first occurrence equal to `value`. */
export interface FieldQuote {
  field: string;
  value: string | number;
}

/** One piece of evidence a fact rests on, with what to quote from it. */
export interface Cite {
  evidence: Evidence;
  /** A JSON field, or literal text, to quote. Dropped when it is not in the body. */
  quote?: FieldQuote | string;
  /** Where in the evidence, in words (a sheet and row, a layer), when the URL alone does not say. */
  selector?: string;
}

/** Cite evidence, quoting `"field":value` from it. */
export function cite(evidence: Evidence, field?: string, value?: string | number | null): Cite {
  return field !== undefined && value !== undefined && value !== null
    ? { evidence, quote: { field, value } }
    : { evidence };
}

/** Cite evidence, quoting literal text from it. */
export function citeText(evidence: Evidence, text: string, selector?: string): Cite {
  return selector === undefined ? { evidence, quote: text } : { evidence, quote: text, selector };
}

/**
 * The text `"field":value` exactly as it appears in the raw response, for the first
 * occurrence whose value equals the one used. Undefined if it cannot be found, so a
 * citation never carries a quote that is not in the source.
 */
export function quoteFrom(body: string, { field, value }: FieldQuote): string | undefined {
  if (typeof value === "string") {
    for (const text of [`"${field}":${JSON.stringify(value)}`, `"${field}": ${JSON.stringify(value)}`]) {
      if (body.includes(text)) return text;
    }
    return undefined;
  }
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`"${escaped}":\\s?"?(-?[0-9][0-9.eE+-]*)"?`, "g");
  for (const match of body.matchAll(pattern)) {
    if (Number(match[1]) === value) return match[0];
  }
  return undefined;
}

export function toCitations(cites: readonly Cite[]): Citation[] {
  const citations = cites.map(({ evidence, quote, selector }): Citation => {
    const text =
      quote === undefined
        ? undefined
        : typeof quote === "string"
          ? evidence.body.includes(quote)
            ? quote
            : undefined
          : quoteFrom(evidence.body, quote);
    return {
      url: evidence.url,
      ...(selector === undefined ? {} : { selector }),
      ...(text === undefined ? {} : { quote: text }),
    };
  });
  return uniqueBy(citations, (c) => `${c.url}\n${c.selector ?? ""}\n${c.quote ?? ""}`);
}

export interface ValueOptions {
  unit?: string | null;
  confidence?: Confidence;
  note?: string | null;
  /** "api" by default; "document_extract" for a value read from a downloaded file, "derived" for one computed from other facts. */
  method?: "api" | "document_extract" | "derived";
}

export interface FactMaker {
  value(key: FactKey, value: NonNullable<Fact["value"]>, cites: readonly Cite[], options?: ValueOptions): Fact;
  /** An unknown, citing what was tried (may be nothing when the request itself failed). */
  unknown(key: FactKey, cites: readonly Cite[], note: string): Fact;
}

/** Makes facts for one property from one source. A fact is as old as the oldest evidence it rests on. */
export function factMaker(propertyId: string, sourceId: string, fallbackCapturedAt?: string): FactMaker {
  const common = (cites: readonly Cite[]) => {
    const capturedAt = cites.map((c) => c.evidence.fetched_at).sort()[0] ?? fallbackCapturedAt;
    if (!capturedAt) throw new Error("A fact with no evidence needs a capture time.");
    return {
      property_id: propertyId,
      source_id: sourceId,
      captured_at: capturedAt,
      citations: toCitations(cites),
    };
  };
  return {
    value(key, value, cites, options = {}) {
      return makeFact({
        ...common(cites),
        key,
        value,
        unit: options.unit ?? null,
        method: options.method ?? "api",
        confidence: options.confidence ?? "high",
        note: options.note ?? null,
      });
    },
    unknown(key, cites, note) {
      return unknownFact({ ...common(cites), key, confidence: "low", note });
    },
  };
}

export function uniqueBy<T, K>(items: readonly T[], key: (item: T) => K): T[] {
  const seen = new Set<K>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function round(value: number, digits = 0): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
