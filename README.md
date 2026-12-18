# buyer-agent

An AI buyer agent for NSW residential property. It works for the buyer: it builds a sourced dossier on a property, learns what the buyer needs, assesses fit, estimates value, reviews the contract, and carries the buyer through enquiry, inspection, qualification and an offer.

The first milestone is a private demo on two Unreserved Real Estate listings.

- Design: [docs/design/design-demo-unreserved-20261218.md](docs/design/design-demo-unreserved-20261218.md)
- Listings and personas: [docs/design/demo-personas-20261218.md](docs/design/demo-personas-20261218.md)
- Work-package briefs: [docs/briefs/](docs/briefs/)

## Data rules

- Every fact carries its source, capture date and method. Unknown is stored as unknown, never guessed.
- Captured pages (`captures/`), the database and raw data (`data/`) and the browser profile (`.profile/`) are private and are never committed.
- Contracts and other documents with personal data stay outside the repo and are redacted before use.

## Develop

Needs Node 24.14 or later and pnpm 10. Run everything from the repository root.

```bash
pnpm install                     # install the workspace
pnpm test                        # unit tests (recorded fixtures, no network)
pnpm typecheck                   # tsc, no emit
LIVE=1 pnpm test                 # also the live smoke test against the NSW services (Git Bash)
$env:LIVE=1; pnpm test           # the same in PowerShell
```

The CLI runs straight from TypeScript (no build step):

```bash
pnpm --silent ba property add "6 Creigan Rd, Bradbury NSW" --listing-url <url>
pnpm --silent ba property list
pnpm --silent ba facts bradbury                       # current facts with source, date, method, confidence
pnpm --silent ba facts bradbury --key parcel.lot_plan --history
```

A property can be named by its slug (`6-creigan-road-bradbury-nsw`) or any unique part of it (`bradbury`).

### Enrich, dossier, verify

```bash
pnpm --silent ba data fetch school-catchments bocsar-suburb bocsar-lga-rankings rental-bond   # once: big public downloads
pnpm --silent ba enrich bradbury                      # every public source; --only <adapter> for one
pnpm --silent ba commute parramatta "Parramatta CBD"  # public transport by 08:30 next weekday (plus Town Hall and Parramatta stations)
pnpm --silent ba dossier bradbury                     # one resolved value per fact by group, conflicts, unknowns at the end
pnpm --silent ba dossier bradbury --json              # the same for other code (the resolver itself is @ba/resolver)
pnpm --silent ba verify bradbury --by jason           # accept, correct or skip each unverified resolved fact
```

- Adapters: planning, hazards, terrain, sales, schools, transport, places, crime, people, market, development, commute. Each records its sources with their licence notes. A source that fails or blocks is stored as unknown, with the reason.
- The resolver ranks sources per taxonomy group: manual (corrections from `ba verify`), then official, then the listing, then third-party sites. Numbers within a tolerance per key agree (land area 2%); any other difference is shown as a conflict.
- Nearby sales are market records for the valuation, not facts; `ba dossier` shows how many are stored.
- `ba verify` never edits a fact. An acceptance is a row in `verifications`; a correction is a new manual fact that cites the original.
- The commute adapter needs `TFNSW_API_KEY=...` in `.env` (a free TfNSW Open Data key); without it, it is skipped with a message. The key is sent as a header and never cached, logged or written to a fixture.

### Capture

Install the browser once: `pnpm --filter @ba/cli exec playwright install --no-shell chromium`.

```bash
pnpm --silent ba capture bradbury domain-profile https://www.domain.com.au/...
```

This opens Chromium with the persistent profile in `.profile/`. Sign in there if a site needs it, browse to the page, then press Enter in the terminal: the helper saves `page.html`, a full-page `page.png`, `page.pdf` and `meta.json` to `captures/<property>/<source>/<timestamp>/`. Press Enter again to save another page; type `q` and Enter to finish. The helper never clicks, scrolls or navigates for you.

For pages saved by hand (Save Page As, Print to PDF):

```bash
pnpm --silent ba capture import bradbury council-flood-map "C:/Users/me/Downloads/Flood map.pdf" --url https://...
```

### Files

- `data/buyer-agent.sqlite`: the fact store (`BA_DB` overrides). `data/cache/`: raw API responses, so repeated runs do not call a service again.
- `captures/`, `.profile/`: captures and the browser profile.
- All of these are git-ignored. `BA_ROOT` points the CLI at another root (the tests use a temporary one).
- `data/downloads/`: the datasets `ba data fetch` downloads (`BA_DOWNLOADS_DIR` overrides); `ba data list` shows what is there.
- Adapter test fixtures are recorded with `node packages/adapters/scripts/record-fixtures.ts` (WP0) and `node packages/adapters/scripts/record-wp1a-fixtures.ts <adapter>...` (WP1a: trimmed copies of the cached responses). The small download fixtures come from `node packages/adapters/scripts/make-download-fixtures.ts`.
