import { randomUUID } from "node:crypto";
import { z } from "zod";
import { FACT_KEY_LIST } from "./fact-keys.ts";

/** Lowercase letters, digits and single hyphens: safe as an id and as a folder name. */
export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "use lowercase letters, digits and single hyphens");

/** ISO-8601 timestamp with a zone, stored as text (Postgres-compatible). */
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------- Source

export const SOURCE_KINDS = ["api", "capture", "manual", "derived", "document"] as const;
export const SourceKindSchema = z.enum(SOURCE_KINDS);

/**
 * Who stands behind a source, for the resolver's rank (design 6.1, WP1a):
 * - manual: Jason's own entries and corrections in the verify screen;
 * - official: a government body publishing its own records;
 * - listing: the listing of the property for sale (Unreserved);
 * - third_party: anyone else (portals, OpenStreetMap, data brokers).
 * A source that does not say is ranked lowest.
 */
export const SOURCE_TIERS = ["manual", "official", "listing", "third_party"] as const;
export const SourceTierSchema = z.enum(SOURCE_TIERS);
export type SourceTier = z.infer<typeof SourceTierSchema>;

export const SourceSchema = z.object({
  id: SlugSchema,
  name: z.string().min(1),
  kind: SourceKindSchema,
  url: z.url().nullable(),
  licence_note: z.string().min(1).nullable(),
  tier: SourceTierSchema.default("third_party"),
});
export type Source = z.infer<typeof SourceSchema>;
/** What a caller supplies: the tier may be left out. */
export type SourceInput = z.input<typeof SourceSchema>;

// ---------------------------------------------------------------- Fact

export const FactKeySchema = z.enum(FACT_KEY_LIST);

export const CONFIDENCES = ["high", "medium", "low"] as const;
export const ConfidenceSchema = z.enum(CONFIDENCES);
export type Confidence = z.infer<typeof ConfidenceSchema>;

/** How the value was obtained. `not_found` marks an unknown: value null, sources tried listed. */
export const FACT_METHODS = [
  "api",
  "capture_extract",
  "manual",
  "derived",
  "document_extract",
  "not_found",
] as const;
export const FactMethodSchema = z.enum(FACT_METHODS);
export type FactMethod = z.infer<typeof FactMethodSchema>;

export const CitationSchema = z.object({
  /** The exact URL the value came from (for an API, the request URL). */
  url: z.url(),
  page: z.number().int().positive().optional(),
  selector: z.string().min(1).optional(),
  /** Verbatim text from the source. */
  quote: z.string().min(1).optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

/** Methods that read a source and so must cite it: at least one citation. */
export const CITED_METHODS: readonly FactMethod[] = ["api", "capture_extract", "document_extract"];

export const FactSchema = z
  .object({
    id: z.uuid().default(() => randomUUID()),
    property_id: z.string().min(1),
    key: FactKeySchema,
    /** Any JSON value; null only for an unknown (method not_found). */
    value: z.json(),
    unit: z.string().min(1).nullable().default(null),
    /** Required: a fact without a source is rejected. */
    source_id: SlugSchema,
    captured_at: IsoDateTimeSchema,
    method: FactMethodSchema,
    confidence: ConfidenceSchema,
    /**
     * Where the value came from: one entry per request, page or document it rests on
     * (two quotes from one response are two entries).
     * At least one for api, capture_extract and document_extract; an unknown cites what
     * was tried; manual and derived facts may have none.
     */
    citations: z.array(CitationSchema).default([]),
    /** For an unknown: every source tried, including source_id. */
    sources_tried: z.array(SlugSchema).nullable().default(null),
    /** Why a value is uncertain or unknown, in plain words. Not a quote from the source. */
    note: z.string().min(1).nullable().default(null),
    verified_by: z.string().min(1).nullable().default(null),
    verified_at: IsoDateTimeSchema.nullable().default(null),
    stale_after: IsoDateTimeSchema.nullable().default(null),
  })
  .superRefine((fact, ctx) => {
    if (CITED_METHODS.includes(fact.method) && fact.citations.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["citations"],
        message: `a fact obtained by ${fact.method} has at least one citation`,
      });
    }
    if (fact.method === "not_found") {
      if (fact.value !== null) {
        ctx.addIssue({ code: "custom", path: ["value"], message: "a not_found fact has value null" });
      }
      if (!fact.sources_tried || fact.sources_tried.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["sources_tried"],
          message: "a not_found fact lists the sources tried",
        });
      } else if (!fact.sources_tried.includes(fact.source_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["sources_tried"],
          message: "sources_tried includes source_id",
        });
      }
    } else if (fact.value === null) {
      ctx.addIssue({
        code: "custom",
        path: ["method"],
        message: "an unknown value is stored with method not_found, never as a plain null",
      });
    }
    if ((fact.verified_by === null) !== (fact.verified_at === null)) {
      ctx.addIssue({
        code: "custom",
        path: ["verified_at"],
        message: "verified_by and verified_at are set together",
      });
    }
  });

/** A stored fact: every field present. */
export type Fact = z.infer<typeof FactSchema>;
/** What an adapter or a test supplies: id and the nullable fields may be left out. */
export type FactInput = z.input<typeof FactSchema>;

export function makeFact(input: FactInput): Fact {
  return FactSchema.parse(input);
}

/** An unknown: value null, method not_found, the sources tried. */
export function unknownFact(
  input: Omit<FactInput, "value" | "method" | "sources_tried"> & { sources_tried?: string[] },
): Fact {
  return FactSchema.parse({
    ...input,
    value: null,
    method: "not_found",
    sources_tried: input.sources_tried ?? [input.source_id],
  });
}

// ---------------------------------------------------------------- Property

export const PROPERTY_TYPES = ["house", "strata"] as const;
export const PropertyTypeSchema = z.enum(PROPERTY_TYPES);
export type PropertyType = z.infer<typeof PropertyTypeSchema>;

export const PropertySchema = z.object({
  id: z.string().min(1),
  /** Stable, human-readable handle: used on the command line and in capture paths. */
  slug: SlugSchema,
  address: z.string().min(1),
  gnaf_pid: z.string().min(1).nullable(),
  lot_plan: z.string().min(1).nullable(),
  lat: z.number().min(-90).max(90).nullable(),
  lng: z.number().min(-180).max(180).nullable(),
  type: PropertyTypeSchema.nullable(),
  listing_url: z.url().nullable(),
  created_at: IsoDateTimeSchema,
  updated_at: IsoDateTimeSchema,
});
export type Property = z.infer<typeof PropertySchema>;

// ---------------------------------------------------------------- Market sale

/**
 * A sale near a property: a market record kept for the valuation (WP4), not a fact
 * about the property. One row per sale record the source returned.
 */
export const MarketSaleSchema = z.object({
  id: z.uuid().default(() => randomUUID()),
  /** The property this record was collected for (its comparables). */
  property_id: z.string().min(1),
  source_id: SlugSchema,
  address: z.string().min(1),
  price: z.number().nonnegative().nullable(),
  /** ISO dates (YYYY-MM-DD). The source may give only one date without saying which. */
  contract_date: z.iso.date().nullable(),
  settlement_date: z.iso.date().nullable(),
  /** The date the source gives for the sale, whichever kind it is. */
  sale_date: z.iso.date(),
  area_m2: z.number().nonnegative().nullable(),
  strata: z.boolean(),
  dealing_number: z.string().min(1).nullable(),
  /** The source's own property id, when it has one. */
  source_property_id: z.string().min(1).nullable(),
  distance_m: z.number().nonnegative(),
  lat: z.number().min(-90).max(90).nullable(),
  lng: z.number().min(-180).max(180).nullable(),
  captured_at: IsoDateTimeSchema,
  citations: z.array(CitationSchema).min(1),
  note: z.string().min(1).nullable().default(null),
});
export type MarketSale = z.infer<typeof MarketSaleSchema>;
export type MarketSaleInput = z.input<typeof MarketSaleSchema>;

// ---------------------------------------------------------------- Verification

/**
 * Jason's check of one fact, kept apart from the fact rows (facts are never edited).
 * accepted: the fact is right as stored. corrected: it was wrong; the correction is a
 * new manual fact (correction_fact_id) that cites the original.
 */
export const VERIFICATION_ACTIONS = ["accepted", "corrected"] as const;
export const VerificationSchema = z
  .object({
    id: z.uuid().default(() => randomUUID()),
    property_id: z.string().min(1),
    fact_id: z.uuid(),
    key: FactKeySchema,
    action: z.enum(VERIFICATION_ACTIONS),
    correction_fact_id: z.uuid().nullable().default(null),
    verified_by: z.string().min(1),
    verified_at: IsoDateTimeSchema,
    note: z.string().min(1).nullable().default(null),
  })
  .superRefine((v, ctx) => {
    if ((v.action === "corrected") !== (v.correction_fact_id !== null)) {
      ctx.addIssue({
        code: "custom",
        path: ["correction_fact_id"],
        message: "a correction names the new fact; an acceptance does not",
      });
    }
  });
export type Verification = z.infer<typeof VerificationSchema>;
export type VerificationInput = z.input<typeof VerificationSchema>;

// ---------------------------------------------------------------- Capture

export const CaptureFileSchema = z.object({
  name: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type CaptureFile = z.infer<typeof CaptureFileSchema>;

/** meta.json, written next to every capture. */
export const CaptureMetaSchema = z.object({
  schema_version: z.literal(1),
  /** The URL the capture is of: the page opened, or --url on import. */
  url: z.url().nullable(),
  /** The URL the browser showed when the page was saved; null for an import. */
  final_url: z.url().nullable(),
  title: z.string().nullable(),
  captured_at: IsoDateTimeSchema,
  /** browser: saved by `ba capture`; import: files saved by hand, copied by `ba capture import`. */
  method: z.enum(["browser", "import"]),
  source: SlugSchema,
  property: SlugSchema,
  files: z.array(CaptureFileSchema).min(1),
  /** Anything that could not be saved, e.g. a PDF the browser refused to print. */
  warnings: z.array(z.string()),
});
export type CaptureMeta = z.infer<typeof CaptureMetaSchema>;
