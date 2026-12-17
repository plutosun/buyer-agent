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
];
