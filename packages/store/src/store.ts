import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import {
  FactSchema,
  MarketSaleSchema,
  PropertySchema,
  SourceSchema,
  VerificationSchema,
  type Fact,
  type FactInput,
  type FactKey,
  type MarketSale,
  type MarketSaleInput,
  type Property,
  type PropertyType,
  type Source,
  type SourceInput,
  type Verification,
  type VerificationInput,
} from "@ba/core";
import { MIGRATIONS } from "./migrations.ts";

/** Fields of a property that `upsertProperty` sets. Omitted fields keep their stored value. */
export interface PropertyUpsert {
  slug: string;
  address: string;
  gnaf_pid?: string | null;
  lot_plan?: string | null;
  lat?: number | null;
  lng?: number | null;
  type?: PropertyType | null;
  listing_url?: string | null;
}

export interface AddFactsResult {
  /** Facts inserted. Each supersedes the current fact with the same key and source, if any. */
  added: Fact[];
  /** Facts skipped because they equal the current fact with the same key and source. */
  unchanged: number;
}

export interface GetFactsOptions {
  /** Return every version, oldest first, instead of the current fact per key and source. */
  history?: boolean;
}

interface FactRow {
  id: string;
  property_id: string;
  key: string;
  value_json: string;
  unit: string | null;
  source_id: string;
  captured_at: string;
  method: string;
  confidence: string;
  citations_json: string;
  sources_tried_json: string | null;
  note: string | null;
  verified_by: string | null;
  verified_at: string | null;
  stale_after: string | null;
  recorded_at: string;
  superseded_by: string | null;
}

/** A fact plus the store's own bookkeeping. */
export type StoredFact = Fact & { recorded_at: string; superseded_by: string | null };

/**
 * The fact store. SQLite through better-sqlite3 for the demo (ADR 0002).
 * The methods are async although the driver is synchronous, so that callers
 * do not change when the store moves to Postgres.
 */
export class FactStore {
  readonly #db: Database.Database;
  #lastRecordedAt = 0;

  private constructor(db: Database.Database) {
    this.#db = db;
  }

  /** Opens (and creates, if needed) the database at `path`, or in memory for ":memory:". */
  static open(path: string): FactStore {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path);
    db.pragma("foreign_keys = ON");
    db.pragma("journal_mode = WAL");
    const store = new FactStore(db);
    store.#migrate();
    return store;
  }

  close(): void {
    this.#db.close();
  }

  schemaVersion(): number {
    const row = this.#db.prepare("select max(version) as v from schema_migrations").get() as {
      v: number | null;
    };
    return row.v ?? 0;
  }

  #migrate(): void {
    this.#db.exec(`create table if not exists schema_migrations (
      version     integer primary key,
      name        text not null,
      applied_at  text not null
    )`);
    const applied = new Set(
      (this.#db.prepare("select version from schema_migrations").all() as { version: number }[]).map(
        (r) => r.version,
      ),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.#db.transaction(() => {
        this.#db.exec(migration.sql);
        this.#db
          .prepare("insert into schema_migrations (version, name, applied_at) values (?, ?, ?)")
          .run(migration.version, migration.name, new Date().toISOString());
      })();
    }
  }

  /** Strictly increasing ISO timestamps, so history order is the insert order. */
  #nextRecordedAt(): string {
    const now = Math.max(Date.now(), this.#lastRecordedAt + 1);
    this.#lastRecordedAt = now;
    return new Date(now).toISOString();
  }

  // ------------------------------------------------------------ sources

  async upsertSource(source: SourceInput): Promise<Source> {
    const s = SourceSchema.parse(source);
    this.#db
      .prepare(
        `insert into sources (id, name, kind, url, licence_note, tier)
         values (@id, @name, @kind, @url, @licence_note, @tier)
         on conflict (id) do update set
           name = excluded.name, kind = excluded.kind, url = excluded.url,
           licence_note = excluded.licence_note, tier = excluded.tier`,
      )
      .run(s);
    return s;
  }

  async getSource(id: string): Promise<Source | null> {
    const row = this.#db.prepare("select * from sources where id = ?").get(id);
    return row ? SourceSchema.parse(row) : null;
  }

  async listSources(): Promise<Source[]> {
    return this.#db
      .prepare("select * from sources order by id")
      .all()
      .map((row) => SourceSchema.parse(row));
  }

  // ------------------------------------------------------------ properties

  async upsertProperty(input: PropertyUpsert): Promise<Property> {
    const now = new Date().toISOString();
    const existing = this.#db.prepare("select * from properties where slug = ?").get(input.slug) as
      | Property
      | undefined;
    const keep = <T>(value: T | undefined, stored: T | undefined | null): T | null =>
      value === undefined ? (stored ?? null) : value;
    const property = PropertySchema.parse({
      id: existing?.id ?? randomUUID(),
      slug: input.slug,
      address: input.address,
      gnaf_pid: keep(input.gnaf_pid, existing?.gnaf_pid),
      lot_plan: keep(input.lot_plan, existing?.lot_plan),
      lat: keep(input.lat, existing?.lat),
      lng: keep(input.lng, existing?.lng),
      type: keep(input.type, existing?.type),
      listing_url: keep(input.listing_url, existing?.listing_url),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    this.#db
      .prepare(
        `insert into properties
           (id, slug, address, gnaf_pid, lot_plan, lat, lng, type, listing_url, created_at, updated_at)
         values
           (@id, @slug, @address, @gnaf_pid, @lot_plan, @lat, @lng, @type, @listing_url, @created_at, @updated_at)
         on conflict (id) do update set
           slug = excluded.slug, address = excluded.address, gnaf_pid = excluded.gnaf_pid,
           lot_plan = excluded.lot_plan, lat = excluded.lat, lng = excluded.lng, type = excluded.type,
           listing_url = excluded.listing_url, updated_at = excluded.updated_at`,
      )
      .run(property);
    return property;
  }

  /** By id or slug. */
  async getProperty(idOrSlug: string): Promise<Property | null> {
    const row = this.#db
      .prepare("select * from properties where id = ? or slug = ?")
      .get(idOrSlug, idOrSlug);
    return row ? PropertySchema.parse(row) : null;
  }

  async listProperties(): Promise<Property[]> {
    return this.#db
      .prepare("select * from properties order by slug")
      .all()
      .map((row) => PropertySchema.parse(row));
  }

  // ------------------------------------------------------------ facts

  /**
   * Appends facts. "Current" is per (property, key, source): a new fact supersedes only
   * the current fact with the same key AND the same source, which stays in the history.
   * Facts from different sources for one key stay current side by side; choosing one to
   * show is a resolver's job, not the store's. A fact equal to the current one from its
   * source is skipped, so re-running an adapter on a cached response adds nothing.
   */
  async addFacts(inputs: readonly FactInput[]): Promise<AddFactsResult> {
    const facts = inputs.map((input) => FactSchema.parse(input));
    const findCurrent = this.#db.prepare(
      "select * from facts where property_id = ? and key = ? and source_id = ? and superseded_by is null",
    );
    const insert = this.#db.prepare(
      `insert into facts
         (id, property_id, key, value_json, unit, source_id, captured_at, method, confidence,
          citations_json, sources_tried_json, note, verified_by, verified_at, stale_after,
          recorded_at, superseded_by)
       values
         (@id, @property_id, @key, @value_json, @unit, @source_id, @captured_at, @method, @confidence,
          @citations_json, @sources_tried_json, @note, @verified_by, @verified_at, @stale_after,
          @recorded_at, null)`,
    );
    const supersede = this.#db.prepare("update facts set superseded_by = ? where id = ?");

    const result: AddFactsResult = { added: [], unchanged: 0 };
    this.#db.transaction(() => {
      for (const fact of facts) {
        const row = toRow(fact, this.#nextRecordedAt());
        const current = findCurrent.get(fact.property_id, fact.key, fact.source_id) as FactRow | undefined;
        if (current && sameContent(current, row)) {
          result.unchanged++;
          continue;
        }
        insert.run(row);
        if (current) supersede.run(fact.id, current.id);
        result.added.push(fact);
      }
    })();
    return result;
  }

  /**
   * The current fact for each (key, source) pair, or for one key; ordered by key, then
   * source. With `history`, every version, oldest first within each (key, source).
   */
  async getFacts(propertyId: string, key?: FactKey, options: GetFactsOptions = {}): Promise<StoredFact[]> {
    const where = ["property_id = @propertyId"];
    if (key) where.push("key = @key");
    if (!options.history) where.push("superseded_by is null");
    const rows = this.#db
      .prepare(`select * from facts where ${where.join(" and ")} order by key, source_id, recorded_at`)
      .all(key ? { propertyId, key } : { propertyId }) as FactRow[];
    return rows.map(fromRow);
  }

  /** One fact by id, current or not. */
  async getFact(id: string): Promise<StoredFact | null> {
    const row = this.#db.prepare("select * from facts where id = ?").get(id) as FactRow | undefined;
    return row ? fromRow(row) : null;
  }

  // ------------------------------------------------------------ market sales

  /**
   * Replaces the sales one source returned for a property with a new set. Market sales
   * are public records collected for the valuation, not facts about the property, so
   * the latest collection is the one kept.
   */
  async replaceMarketSales(
    propertyId: string,
    sourceId: string,
    inputs: readonly MarketSaleInput[],
  ): Promise<MarketSale[]> {
    const sales = inputs.map((input) => MarketSaleSchema.parse(input));
    const wrong = sales.find((s) => s.property_id !== propertyId || s.source_id !== sourceId);
    if (wrong) {
      throw new Error(
        `A market sale for ${wrong.property_id}/${wrong.source_id} was given to ${propertyId}/${sourceId}.`,
      );
    }
    const insert = this.#db.prepare(
      `insert into market_sales
         (id, property_id, source_id, address, price, contract_date, settlement_date, sale_date,
          area_m2, strata, dealing_number, source_property_id, distance_m, lat, lng, captured_at,
          citations_json, note, recorded_at)
       values
         (@id, @property_id, @source_id, @address, @price, @contract_date, @settlement_date, @sale_date,
          @area_m2, @strata, @dealing_number, @source_property_id, @distance_m, @lat, @lng, @captured_at,
          @citations_json, @note, @recorded_at)`,
    );
    this.#db.transaction(() => {
      this.#db
        .prepare("delete from market_sales where property_id = ? and source_id = ?")
        .run(propertyId, sourceId);
      const recordedAt = this.#nextRecordedAt();
      for (const { citations, strata, ...rest } of sales) {
        insert.run({
          ...rest,
          strata: strata ? 1 : 0,
          citations_json: JSON.stringify(citations),
          recorded_at: recordedAt,
        });
      }
    })();
    return sales;
  }

  /** Sales collected for a property, nearest first. */
  async getMarketSales(propertyId: string, sourceId?: string): Promise<MarketSale[]> {
    const filter = sourceId ? " and source_id = @sourceId" : "";
    const rows = this.#db
      .prepare(`select * from market_sales where property_id = @propertyId${filter} order by distance_m, sale_date desc`)
      .all(sourceId ? { propertyId, sourceId } : { propertyId }) as MarketSaleRow[];
    return rows.map(({ citations_json, strata, recorded_at: _recordedAt, ...rest }) =>
      MarketSaleSchema.parse({ ...rest, strata: strata === 1, citations: JSON.parse(citations_json) }),
    );
  }

  // ------------------------------------------------------------ verifications

  /** Records Jason's check of a fact. The fact row itself is not touched. */
  async addVerification(input: VerificationInput): Promise<Verification> {
    const v = VerificationSchema.parse(input);
    const fact = await this.getFact(v.fact_id);
    if (!fact || fact.property_id !== v.property_id || fact.key !== v.key) {
      throw new Error(`No fact ${v.fact_id} with key ${v.key} for property ${v.property_id}.`);
    }
    this.#db
      .prepare(
        `insert into verifications
           (id, property_id, fact_id, key, action, correction_fact_id, verified_by, verified_at, note)
         values
           (@id, @property_id, @fact_id, @key, @action, @correction_fact_id, @verified_by, @verified_at, @note)`,
      )
      .run(v);
    return v;
  }

  /** Every verification for a property, oldest first. */
  async getVerifications(propertyId: string): Promise<Verification[]> {
    return this.#db
      .prepare("select * from verifications where property_id = ? order by verified_at, id")
      .all(propertyId)
      .map((row) => VerificationSchema.parse(row));
  }
}

type MarketSaleRow = Omit<MarketSale, "citations" | "strata"> & {
  citations_json: string;
  strata: number;
  recorded_at: string;
};

function toRow(fact: Fact, recordedAt: string): Omit<FactRow, "superseded_by"> {
  return {
    id: fact.id,
    property_id: fact.property_id,
    key: fact.key,
    value_json: JSON.stringify(fact.value),
    unit: fact.unit,
    source_id: fact.source_id,
    captured_at: fact.captured_at,
    method: fact.method,
    confidence: fact.confidence,
    citations_json: JSON.stringify(fact.citations),
    sources_tried_json: fact.sources_tried ? JSON.stringify(fact.sources_tried) : null,
    note: fact.note,
    verified_by: fact.verified_by,
    verified_at: fact.verified_at,
    stale_after: fact.stale_after,
    recorded_at: recordedAt,
  };
}

const CONTENT_COLUMNS = [
  "value_json",
  "unit",
  "source_id",
  "captured_at",
  "method",
  "confidence",
  "citations_json",
  "sources_tried_json",
  "note",
  "stale_after",
] as const;

function sameContent(a: Omit<FactRow, "superseded_by">, b: Omit<FactRow, "superseded_by">): boolean {
  return CONTENT_COLUMNS.every((column) => a[column] === b[column]);
}

function fromRow(row: FactRow): StoredFact {
  const fact = FactSchema.parse({
    id: row.id,
    property_id: row.property_id,
    key: row.key,
    value: JSON.parse(row.value_json),
    unit: row.unit,
    source_id: row.source_id,
    captured_at: row.captured_at,
    method: row.method,
    confidence: row.confidence,
    citations: JSON.parse(row.citations_json),
    sources_tried: row.sources_tried_json ? JSON.parse(row.sources_tried_json) : null,
    note: row.note,
    verified_by: row.verified_by,
    verified_at: row.verified_at,
    stale_after: row.stale_after,
  });
  return { ...fact, recorded_at: row.recorded_at, superseded_by: row.superseded_by };
}
