# WP1a brief: government data adapters, resolver, verify

> For the sub-agent that implements WP1a. Written 2026-12-18.
>
> WP1 is split in two:
> - **WP1a (this brief):** every source that code can call. No key, no login.
> - **WP1b (later):** extraction from the pages Jason captures. Deterministic parsers for Unreserved and Domain pages, plus LLM extraction jobs. It starts once captures exist.

## Read first

- `docs/design/design-demo-unreserved-20261218.md`: sections 6 (fact model, source registry 6.3), 7 (what F3, F4 and F6 will need from these facts) and 14.
- `docs/adr/` and the WP0 code: `packages/core`, `packages/store`, `packages/adapters`, `apps/cli`. Follow the patterns WP0 set:
  - the adapter interface and raw-response cache;
  - recorded fixtures;
  - every fact has at least one citation with a verbatim quote;
  - append-only facts, current per (property, key, source).

## Goal

For both demo properties (`bradbury`, `parramatta`, already seeded with WP0's address adapter), one command fills the dossier from every public source that needs no key:

```
ba enrich <property> [--only <adapter>]
ba dossier <property>
```

`ba dossier` prints the facts grouped by taxonomy group, showing the resolved value, its source and any conflict. Unknowns are listed at the end with the sources tried.

## Adapters (in this order; each a separate commit with its fixtures and tests)

Base URLs, as in design 6.3:
- PLAN = `https://mapprod3.environment.nsw.gov.au/arcgis/rest/services`
- SIX = `https://maps.six.nsw.gov.au/arcgis/rest/services/public`
- SS = `https://portal.spatial.nsw.gov.au/server/rest/services`

Before relying on a layer id, read the MapServer's JSON (`?f=json`) to confirm the layer ids and field names. The ids in 6.3 were read once and may be off.

1. **Planning controls:** PLAN/Planning/Principal_Planning_Layers, with zoning, FSR, height of buildings, minimum lot size and heritage.
   - Facts: `planning.zone` (code and name), `planning.fsr`, `planning.height_m`, `planning.min_lot_size_m2`, `planning.heritage_item` / `planning.heritage_conservation_area`.
   - Also record heritage items within 100 m, with their distance.
2. **Hazards with coverage:**
   - Layers: bushfire prone land (PLAN/ePlanning/Planning_Portal_Hazard), flood planning (Planning/Hazard), acid sulfate soils (Planning/Protection), aircraft noise (Planning/Protection) and coastal (SEPP_Resilience_and_Hazards_2021).
   - **The core rule:** a hazard fact says "none" only when the layer demonstrably covers the property's area (for example, it has features for that LGA or EPI). Otherwise the fact is unknown, with a note that the layer has no data there.
   - Find a reliable coverage test per layer and explain it in the code and the report. A wrong "no flood risk" is the worst error this package can make.
3. **Elevation, slope, aspect:** SIX/NSW_5M_Elevation ImageServer (`getSamples` or `identify`).
   - Sample the parcel: centroid plus points across it, using the parcel geometry from WP0's layer.
   - Facts: elevation at the centroid, slope in % across the lot, aspect of the fall, and min/max on the lot.
4. **Sales:**
   - Source: SIX/Valuation layer 1 (sales) and layer 5 (land values). Confirm ids and fields first.
   - Nearby sales are **market records, not facts about the subject property.** Store them in a new table (address, price, contract date, settlement date, area, strata flag, dealing number, distance, source and citation) for the valuation in WP4.
   - Take the sales within 1.5 km over the last 24 months; widen to 2.5 km if there are fewer than 20.
   - Facts about the subject: its own sales history and its land values (latest and history).
   - Strata: for Parramatta, record what the layer returns for the building and its units.
5. **Schools:**
   - The NSW DoE school intake zones (catchments.zip on Data.NSW) give the primary and secondary catchment schools by point-in-polygon.
   - SS/NSW_FOI_Education_Facilities gives nearby schools with distances.
   - The big download goes into `data/downloads/` through a `ba data fetch <dataset>` command, never into git. Tests use a small trimmed fixture.
6. **Transmission lines and transport:**
   - SS/NSW_Features_of_Interest_Category transmission lines within 500 m (nearest distance).
   - From OpenStreetMap through an Overpass mirror (overpass-api.de refused requests from this network; `maps.vk.com/osm/tools/overpass/api/interpreter` worked): main roads and rail within 200 m, and the nearest train or metro station with distance.
7. **Places (OSM):**
   - Within 2 km: supermarkets (record the name, so a later step can spot Asian grocers), parks, gyms, childcare, GPs and medical centres, pharmacies, shopping centres, places of worship.
   - Facts: counts plus the nearest few of each type with distance.
   - One Overpass query per property, cached.
8. **Crime:** BOCSAR open data (`bocsarblob.blob.core.windows.net/bocsar-open-data/`, SuburbData.zip and the LGA file).
   - Facts: for the suburb, the last 24 months against the prior 24 for the main offence groups, plus the LGA rate per 100,000 against the NSW rate where available.
   - Download through `ba data fetch`.
9. **People (ABS 2021):**
   - Use the ABS Data API (no key) or the DataPacks for the suburb (SAL).
   - Facts: population, median age, median weekly household income, household composition, dwelling structure (separate house / semi / flat shares), owner/renter split, the top 5 languages spoken at home, and the share of Mandarin and Cantonese speakers.
10. **Market:**
    - RBA cash rate from `rba.gov.au/statistics/tables/csv/f1-data.csv`: the current rate and its last 12 months of changes.
    - NSW rental bond data (the monthly XLSX by postcode): median weekly rent by dwelling type and bedrooms for postcodes 2560 and 2150.
    - These are area facts; attach them to the property with the area named in the fact.
11. **Development applications:** the ePlanning Online DA API (`https://api.apps1.nsw.gov.au/eplanning/data/v0/OnlineDA`).
    - Applications on the subject lot (the granny flat at Bradbury), and within 200 m in the last 3 years.
    - Note in the facts that the API covers only portal-lodged applications.
    - The filter names were not verified; read the API's documentation.

TfNSW commute is not in WP1a: the key isn't issued yet. Add an adapter stub that reads `TFNSW_API_KEY` from `.env`. It is skipped with a clear message when the key is missing. Don't build it against guesses.

## Resolver and dossier

- **Source rank per taxonomy group:** official government sources first, then the listing, then third-party sites.
- **Conflict rule:**
  - numbers within a tolerance per key (for example land area ±2%) agree;
  - otherwise the resolved value comes from the higher rank and the conflict is shown.
- **Unknowns:** an unknown from one source and a value from another resolve to the value. The unknown is still listed.
- Expose the resolver from a package other code can call. WP2's fit assessment will use it.
- `ba dossier <property> [--json]`.

## Verify

`ba verify <property>` walks through the unverified resolved facts, showing value, source and citation. Jason can:
- **accept:** records verified_by and verified_at;
- **correct:** stores a new fact with method `manual`, a note and the original as a citation;
- **skip.**

Store verifications in their own table rather than editing fact rows. `ba dossier` marks verified facts.

## Rules

- **Where to work:** worktree `c:\tmp\buyer-agent-wp1a`, new branch `feature/wp1a-gov-adapters` from `main` of `C:\pluto\laosun\code\buyer-agent`.
  - You may copy `data/cache/` from `C:\pluto\laosun\code\buyer-agent\data\cache` to avoid repeat requests.
  - Don't change files in the main checkout.
- **Commits:** small, with the repo's configured author. No Co-Authored-By line. **Do not push.**
- **Requests:** a handful per service per property, cached. Fixtures are trimmed recorded responses; public government data is fine to commit. Big downloads stay in `data/downloads/`.
- **Licence:** record each Source's licence note (CC BY, CC BY-NC-ND for the Valuer General, ODbL for OSM, and so on).
- **Dependencies:** few and pinned. Run `pnpm audit` after adding any; for spreadsheet parsing in particular, check advisories on the exact version.
- **Out of scope:** no LLM calls, no web app, no MCP server.
- **When a source fails or blocks:** keep the adapter, store unknown with the reason, and report it. Don't work around blocks.
- **Before reporting:** run `pnpm test` and `pnpm typecheck` at the end. For each new test, break the code it covers once and watch the test fail.

## Report back (under about 800 words)

- Adapters built, and for each: the facts produced for both properties (key, resolved value, source), and anything that failed or blocked.
- The coverage test used for each hazard layer, and what it concluded for Bradbury (Campbelltown) and Parramatta.
- The number of nearby sales stored per property.
- The test and type-check summary lines, and `git log --oneline main..`.
- What you did not verify, and any design point to decide.

## Status (2026-12-18, branch `feature/wp1a-gov-adapters`)

- [x] Foundation: source tier, market sales and verifications tables (7b9f967)
- [x] 1. Planning controls, and `ba enrich` (e520e41)
- [x] 2. Hazards with a coverage test per layer (e264b00)
- [x] 3. Elevation, slope, aspect (92dd3f7)
- [x] 4. Sales: subject history and land values as facts, nearby sales as market records (a95e089)
- [x] 5. Schools, and `ba data fetch` (c7ce0bd)
- [x] 6. Transmission lines and transport (7972315)
- [x] 7. Places (fca9fea)
- [x] 8. Crime (c9265dc)
- [x] 9. People (817d4fa)
- [x] 10. Market: RBA cash rate and rental bond medians (95fad10)
- [x] 11. Development applications (1701a82)
- [x] 12. TfNSW commute, and `ba commute`: built against the real API once the key was issued, instead of the stub (6d875fc)
- [x] Resolver package `@ba/resolver` (3f4edf6)
- [x] `ba dossier [--json]` (f1544bc)
- [x] `ba verify`: accept, correct, skip (af50713)
- [x] README "Develop" section
