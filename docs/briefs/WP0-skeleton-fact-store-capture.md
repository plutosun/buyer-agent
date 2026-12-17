# WP0 brief: repo skeleton, fact store, capture helper, first adapter

> For the sub-agent that implements WP0. Written 2026-12-18.

## Read first

- `docs/design/design-demo-unreserved-20261218.md`: sections 5 (architecture), 6 (data: fact model, capture pipeline, source registry), 9 (tech decisions), 10 (work packages) and 14 (decisions).
- `docs/design/demo-personas-20261218.md`: the two demo listings.

## Goal

Lay the base that every later package builds on:
- a TypeScript monorepo;
- the fact store with provenance;
- a capture helper Jason uses to save pages from his browser;
- one real source adapter, proving the path from an address to facts in the store.

At the end, these two commands work for both demo listings and print the facts with their sources:

```
ba property add "6 Creigan Rd, Bradbury NSW" --listing-url <url>
ba facts <property>
```

## Decisions already made (record each as a short ADR in `docs/adr/`)

- **D1:** a TypeScript monorepo on pnpm workspaces. Node 24 and pnpm 10 are installed.
- **D2:** SQLite for the demo, with the schema kept Postgres-compatible: plain types, ISO-8601 text timestamps, no SQLite-only tricks.
  - Pick the driver by one test: it installs and runs on Windows with no native build tools. Candidates are the built-in `node:sqlite` (check its stability status in Node 24) and `better-sqlite3` (check that prebuilt binaries exist for Node 24 on Windows x64).
  - Write down what you checked.
- **Tests:** vitest.
- **Validation:** zod schemas, as the single definition of each type.

## Deliverables

1. **Workspace layout** (adjust names if you have a good reason, and say why):
   - `packages/core`:
     - Types and zod schemas for `Source`, `Fact` and `Property` (design section 6.1).
     - The fact-key taxonomy as a typed constant list, covering the groups in section 6.3. Start with the keys the first adapters need, plus one key per group.
     - An unknown fact is a `Fact` with `value: null`, `method: "not_found"` and the sources tried.
   - `packages/store`:
     - Migrations and schema.
     - `upsertProperty`, `addFacts` (append-only: a newer fact for the same key supersedes the older one, and history is kept), `getFacts(propertyId, key?)` (latest per key by default), and `listProperties`.
   - `packages/adapters`:
     - The adapter interface: `id`, its `Source`, and `fetch(property) → Fact[]`.
     - A raw-response cache under `data/cache/`, so repeated runs don't call the service again.
     - The first adapter, NSW address and parcel. Geocode with `https://maps.six.nsw.gov.au/services/public/Address_Location?houseNumber=&roadName=&roadType=&suburb=&postCode=&projection=EPSG:4326` (returns lat/lon and propid). Get the lot/plan from `https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Land_Parcel_Property_Theme/MapServer/8/query?geometry=LON,LAT&geometryType=esriGeometryPoint&inSR=4326&outFields=*&f=json`.
     - For a strata unit, note in your report what the parcel layer returns: the whole building's plan, not the unit's lot.
   - `apps/cli`, the `ba` command:
     - `property add "<address>" [--listing-url]`: parse the address, run the address adapter, and store the property and its facts.
     - `facts <property> [--key]`: print facts with source, date, method and confidence.
     - `capture <property> <source> <url>`: open a **headed** Playwright Chromium with a persistent profile in `.profile/` (Jason signs in there himself when a site needs it). Wait for Jason to press Enter in the terminal, then save `page.html`, a full-page `page.png`, `page.pdf` and `meta.json` (url, final url, title, captured_at, source, property) to `captures/<property-slug>/<source>/<timestamp>/`. Jason drives the page; the helper only saves. No automation of navigation, scrolling or clicking.
     - `capture import <property> <source> <file...> [--url]`: copy files Jason saved by hand into the same structure, with `meta.json`.
2. **Seed** both demo listings with `ba property add`, using the listing URLs in the personas doc. Report the facts the store holds for each.
3. **Tests:**
   - Schema validation, including rejection of a fact without a source.
   - Store round-trip, including supersede and history.
   - Adapter parsing against **recorded fixtures**: record each real response once and save it under `packages/adapters/test/fixtures/`. They are public government data for these two addresses, so they are fine to commit.
   - Capture `meta.json` writing, tested with `capture import` and a local file. Don't open real third-party sites in tests.
   - One live smoke test for the address adapter, skipped unless `LIVE=1`.
4. **ADRs:** `docs/adr/0001-typescript-monorepo.md` and `0002-sqlite-fact-store.md`, 10–20 lines each.
5. **README:** add a "Develop" section with the commands to install, test, run the CLI and capture.

## Rules

- **Where to work:** a git worktree at `c:\tmp\buyer-agent-wp0` on a new branch `feature/wp0-skeleton` from `main` of `C:\pluto\laosun\code\buyer-agent`.
- **Committing:** commit there in small steps with clear messages. Use the repo's configured author, and add no Co-Authored-By line. **Do not push.**
- **Never commit** `captures/`, `data/`, `.profile/`, `.env` or a database file. Check `git status` before each commit.
- **Out of scope:** no web app, no MCP server, no LLM or Claude API calls. Those belong to later packages.
- **Public APIs:** a handful of requests per service, cached. Send no personal data.
- **Windows:** this is Windows with Git Bash and PowerShell. If you write a Python helper (you shouldn't need one), write it to a file first; never feed Python through a bash heredoc.
- **Dependencies:** keep them few and mainstream, and pin exact versions. Before adding one, check for known advisories on that version (`pnpm audit` after install).
- **Tests:** run `pnpm test` and the type check at the end, and paste the summary lines into your report.

## Report back (under about 600 words)

- What you built (tree of packages and files that matter).
- The SQLite driver chosen, and the check that decided it.
- Test and type-check results: the actual summary lines.
- The facts stored for each demo listing: key, value and source.
- What you did not verify, and anything in the design that turned out wrong or unclear.
- The commits on the branch (`git log --oneline main..`).
