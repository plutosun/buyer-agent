/**
 * Schema migrations. The SQL is kept Postgres-compatible (ADR 0002): plain
 * types (text, double precision), ISO-8601 text timestamps, text ids, JSON as
 * text, standard CHECK / REFERENCES / partial indexes, and no SQLite-only
 * features (no AUTOINCREMENT, no rowid, no WITHOUT ROWID, no STRICT).
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "sources, properties, facts",
    sql: `
create table sources (
  id            text primary key,
  name          text not null,
  kind          text not null check (kind in ('api', 'capture', 'manual', 'derived', 'document')),
  url           text,
  licence_note  text
);

create table properties (
  id           text primary key,
  slug         text not null unique,
  address      text not null,
  gnaf_pid     text,
  lot_plan     text,
  lat          double precision,
  lng          double precision,
  type         text check (type in ('house', 'strata')),
  listing_url  text,
  created_at   text not null,
  updated_at   text not null
);

-- Append-only. A newer fact supersedes the current one by setting its
-- superseded_by; nothing is deleted or edited otherwise. Since migration 2,
-- "current" is per (property_id, key, source_id).
create table facts (
  id                  text primary key,
  property_id         text not null references properties (id),
  key                 text not null,
  value_json          text not null,
  unit                text,
  source_id           text not null references sources (id),
  captured_at         text not null,
  method              text not null,
  confidence          text not null check (confidence in ('high', 'medium', 'low')),
  citation_json       text not null,
  sources_tried_json  text,
  note                text,
  verified_by         text,
  verified_at         text,
  stale_after         text,
  recorded_at         text not null,
  superseded_by       text references facts (id)
);

create index facts_property_key on facts (property_id, key, recorded_at);
create index facts_current on facts (property_id, key) where superseded_by is null;
`,
  },
  {
    version: 2,
    name: "current fact per property, key and source",
    // A newer fact supersedes only the current fact with the same key AND source, so
    // facts from different sources for one key stay current side by side.
    sql: `
drop index facts_current;
create index facts_current on facts (property_id, key, source_id) where superseded_by is null;
`,
  },
  {
    version: 3,
    name: "citations: a list instead of one citation",
    // A fact can rest on several requests or pages. Existing single citations become
    // one-element lists. RENAME COLUMN and || work in both SQLite and Postgres.
    sql: `
alter table facts rename column citation_json to citations_json;
update facts set citations_json = '[' || citations_json || ']';
`,
  },
  {
    version: 4,
    name: "source tier, market sales, verifications",
    // tier ranks sources for the resolver. market_sales holds sales near a property
    // (records for the valuation, not facts about the property). verifications holds
    // Jason's checks; fact rows are never edited. The only source stored before this
    // migration is WP0's address source, an official one.
    sql: `
alter table sources add column tier text not null default 'third_party'
  check (tier in ('manual', 'official', 'listing', 'third_party'));
update sources set tier = 'official' where id = 'nsw-spatial-services';

create table market_sales (
  id                  text primary key,
  property_id         text not null references properties (id),
  source_id           text not null references sources (id),
  address             text not null,
  price               double precision,
  contract_date       text,
  settlement_date     text,
  sale_date           text not null,
  area_m2             double precision,
  strata              smallint not null check (strata in (0, 1)),
  dealing_number      text,
  source_property_id  text,
  distance_m          double precision not null,
  lat                 double precision,
  lng                 double precision,
  captured_at         text not null,
  citations_json      text not null,
  note                text,
  recorded_at         text not null
);
create index market_sales_property on market_sales (property_id, source_id, sale_date);

create table verifications (
  id                  text primary key,
  property_id         text not null references properties (id),
  fact_id             text not null references facts (id),
  key                 text not null,
  action              text not null check (action in ('accepted', 'corrected')),
  correction_fact_id  text references facts (id),
  verified_by         text not null,
  verified_at         text not null,
  note                text
);
create index verifications_fact on verifications (property_id, fact_id);
`,
  },
];
