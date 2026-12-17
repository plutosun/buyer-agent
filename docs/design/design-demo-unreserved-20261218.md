# Buyer Agent Demo on Unreserved Listings: Scope and Design Plan

> Version 0.2 · 2026-12-18 · Owner: Jason · Implemented in work packages by sub-agents, one brief per package.
> Reads with: `demo-personas-20261218.md` (chosen listings and personas). The original PRD (`request-20260205.md`) and its review (`feedback-20260206.md`) are kept outside the repo, in `C:\pluto\buyer-agent\2026\`.
> v0.2: listings, personas, contracts, source registry (checked), costs and repo decided. See section 14.

---

## 1. Goal

Show Unreserved (Ben Williams) one buyer's journey, on 1–2 of their real NSW listings, from "I'm looking" to **a submitted offer**, driven by an AI buyer agent that:

- knows the property in depth (public data, transaction data, the property's own documents, the neighbourhood, the market);
- learns what this buyer needs and weighs each property against it;
- reviews the contract;
- estimates value from several data sources;
- turns interest into action: enquiry, inspection request, qualification pack, recorded inspection feedback, structured offer.

The pitch: every feature raises buyer conversion on a no-agent listing, and the seller sees better-qualified leads and firmer offers.

### Success criteria (demo level)

1. A 3-minute video and a live walk-through of the persona journey in section 3, in Chinese and English.
2. Every fact shown carries its source and capture date. Nothing is invented; unknowns are shown as unknown.
3. The flow works in Claude Desktop through the MCP server and in a simple web app.
4. No real vendor is contacted. Enquiries, inspection requests and offers go to a mock seller inbox.
5. No third party's personal data appears (contracts and captured pages are redacted).

## 2. Positioning

- The **buyer agent is Jason's independent product**. It works for the buyer. Unreserved listings are the best-integrated source (actions such as booking and offers are available there).
- Unreserved is the vendor's agency, so the demo shows two faces:
  - **Buyer view**: dossier, fit, value, contract review, qualification, offer.
  - **Seller/Unreserved view**: lead pipeline with readiness, inspection feedback, offers compared by certainty.
- Transparency is a selling point to vendors: fewer post-inspection renegotiations and collapsed contracts, faster unconditional offers. Treat it as a hypothesis to test with Ben.
- The agent gives information and fit against the buyer's stated priorities. Price advice is labelled as the buyer agent's estimate, never as Unreserved's.

## 3. Demo story (persona)

The steps below follow Persona A (the Chen family, Bradbury house). Persona B (Lily Zhang, Parramatta apartment) runs the same steps with a strata focus. Both personas are in `demo-personas-20261218.md`.

1. **Ask** (in Chinese, in Claude): describes needs → agent builds the buyer profile and confirms the weights.
2. **Match**: agent shows the 1–2 listings with a fit summary and what is unknown.
3. **Dossier**: property facts, planning and hazards, sales history, neighbourhood, terrain, crime, demographics, market context, each with source.
4. **Value**: estimated range from comparable sales, compared with the price guide, with the comps table.
5. **Contract**: plain-language summary, red/amber/green checklist with clause and page, questions for a conveyancer.
6. **Act**: agent drafts an enquiry from the unknowns and an inspection request → mock seller inbox.
7. **Qualify**: buyer passport: ID check (test mode), pre-approval extracted, FIRB and first-home checks, stamp duty, clearance-certificate status of the vendor.
8. **Inspect**: after the inspection, a consented recording of the feedback conversation → summary, concerns, questions, intent; profile weights updated.
9. **Offer**: structured offer (price, deposit, conditions, settlement, cooling-off choice, expiry) → mock seller inbox.
10. **Seller view**: Unreserved sees the lead's readiness, feedback and the offer next to other (seeded) offers, ranked by certainty.

## 4. Scope

Priority: **M** must for the first demo, **S** should, **C** could.

| ID | Feature | Pri | Demo depth |
|---|---|---|---|
| F1 | Property dossier (fact base with sources) | M | Real data for 1–2 listings |
| F2 | Buyer profile (needs, weights, deal-breakers) | M | Elicited in chat, editable in web |
| F3 | Fit assessment per criterion with explanation | M | Real scoring over F1 facts |
| F4 | Value estimate from comparable sales | M | Real comps, time-adjusted, range + explanation |
| F5 | Property self-analysis (photos, floor plan, strata docs, B&P report) | S | Photos + one document type |
| F6 | Market context and outlook (rates, city/suburb trend, news) | S | Sourced facts + scenarios, no point forecast |
| F7 | Contract review (NSW) | M | Jason's own contracts, redacted |
| F8 | Enquiry and inspection request | M | To mock seller inbox |
| F9 | Buyer qualification pack ("buyer passport") | M | ID test mode, pre-approval extraction, rules-based checks |
| F10 | Inspection feedback (consented recording → analysis) | M | Real recording of a role-played conversation |
| F11 | Offer builder and submission | M | To mock seller inbox |
| F12 | Seller pipeline view (leads, feedback, offers by certainty) | S | Seeded with 2–3 other buyers |
| F13 | 3D tour | C | Embed one phone-video capture |
| F14 | ChatGPT app (Apps SDK) | C | Same MCP server |

**Out of scope:** real payments, PEXA, real ATO/FIRB/Revenue NSW submissions, lender integration, real lockbox, production data licences, states other than NSW, mobile app, production security.

## 5. Architecture

```
            Claude Desktop / ChatGPT            Web app (Next.js, zh/en)
                     │ MCP                        │ HTTP
                     ▼                            ▼
              ┌──────────────── Buyer Agent API (TypeScript) ────────────────┐
              │ profile · fit · valuation · contract · qualification ·       │
              │ leads · feedback · offers · seller view                      │
              └──────┬───────────────┬──────────────────┬────────────────────┘
                     │               │                  │
              Fact store       LLM (Claude API)    Mock seller inbox
           (SQLite + raw files)                    (leads/offers)
                     ▲
       ┌─────────────┴──────────────┐
   Source adapters             Capture pipeline
 (gov APIs, open data)   (browser capture → extract → verify)
```

- One fact store; every feature reads facts from it, never directly from a source.
- Source adapters and captured pages produce the same `Fact` records, so a licensed provider can replace a capture later without touching features.

## 6. Data

### 6.1 Fact model

```
Source   { id, name, kind: api|capture|manual|derived|document, url, licence_note }
Fact     { id, property_id, key, value, unit, source_id, captured_at,
           method, confidence: high|medium|low,
           citations [{ url, page?, selector?, quote? }],
           sources_tried?, note?,
           verified_by?, verified_at?, stale_after? }
Property { id, slug, address, gnaf_pid, lot_plan, lat, lng, type: house|strata, listing_url }
```

- `key` comes from a fixed taxonomy (section 6.3), e.g. `planning.zone`, `hazard.flood`, `sales.history`, `strata.levy_quarterly`.
- A fact carries a list of citations, one per request, page or document it rests on. Facts obtained by api, capture or document need at least one.
- Facts are append-only. The current fact is per (property, key, source): a newer fact supersedes only the same source's fact for that key, so sources that disagree stay side by side. Choosing the value to show and flagging conflicts is the resolver's job (WP1).
- A fact is shown as unverified until Jason marks it checked in the verify screen.
- Missing facts are stored as `unknown` with the sources tried; they feed enquiries (F8).

### 6.2 Capture pipeline (for sources without an API)

1. **Source registry**: for each fact key, the chosen source(s) and how to get them. Jason decides the sources.
2. **Capture**: Jason opens the page in his own browser; a Playwright helper (headed, his profile, normal pace) or manual Save Page/Print to PDF stores `captures/<property>/<source>/<timestamp>.{html,png,pdf}` plus the URL. At 1–2 properties no automation beyond this is needed.
3. **Extract**: Claude reads the capture and returns facts in the schema with a quote or page per field (structured outputs).
4. **Verify**: web screen listing each fact with its capture; Jason confirms or corrects.
5. **Swap later**: when a licensed provider is bought (Cotality, PropTrack, Pricefinder, Domain API, Microburbs, Landchecker), write an adapter that emits the same keys. Captured raw files stay private and are not published.

### 6.3 Source registry (NSW, checked 2026-12-18)

Access types:
- **API**: public, no key.
- **DL**: bulk download.
- **KEY**: needs a free key.
- **COPY**: Jason saves the page from his own browser. No login unless noted.

"Tested" means a request was made on 2026-12-18. The other rows come from official pages read that day. Some sites blocked scripts from the test machine (REA sites, SQM, the VG download host, Geoscience Australia, overpass-api.de); Jason's browser may behave differently.

Base URLs:
- PLAN = `https://mapprod3.environment.nsw.gov.au/arcgis/rest/services`
- SIX = `https://maps.six.nsw.gov.au/arcgis/rest/services/public`
- SS = `https://portal.spatial.nsw.gov.au/server/rest/services`

Point query: `…/MapServer/{layer}/query?geometry=LON,LAT&geometryType=esriGeometryPoint&inSR=4326&outFields=*&f=json`. Add `&distance=500&units=esriSRUnit_Meter` for a radius.

| Group | Keys | Source | Access | Notes |
|---|---|---|---|---|
| Address, lot/plan | geocode, lot/plan, propid | Geocoder `maps.six.nsw.gov.au/services/public/Address_Location`; parcels SS/NSW_Land_Parcel_Property_Theme layer 8 (properties: layer 12); G-NAF (DL, 1.7 GB) only if needed | API | Tested |
| Planning | zone, FSR, height, min lot size, heritage | PLAN/Planning/Principal_Planning_Layers: 11 zoning, 4 FSR, 7 height, 14 min lot size, 8 heritage | API | Tested; CC BY |
| Hazards | bushfire, flood, acid sulfate, aircraft noise, coastal | Bushfire PLAN/ePlanning/Planning_Portal_Hazard layer 229; acid sulfate Planning/Protection layer 1; flood Planning/Hazard layer 1; coastal SEPP_Resilience_and_Hazards_2021 layers 6–7; NSW Flood Data Portal (CKAN API) for studies | API + COPY | **The flood layer covers only about 10 LGAs, and the aircraft-noise layer only a few LEPs.** Store each layer's coverage. Outside it, the fact is `unknown` (never "none"), filled from the council flood map (COPY) and the contract's s10.7 |
| Development | DAs nearby, granny flat approval | ePlanning Online DA API `api.apps1.nsw.gov.au/eplanning/data/v0/OnlineDA` (portal-lodged applications only); council DA tracker | API + COPY | Check the filter names in the API docs |
| Sales | price, contract date, area, strata flag by point or radius; land values | SIX/Valuation layer 1 (sales) and layer 5 (last 5 land values); VG bulk sales files (weekly and annual, by LGA) | API + DL (in a browser) | No beds, baths or type: take those from Domain property profiles (COPY). VG data is CC BY-NC-ND: fine for the demo; commercial use needs a PSI licence |
| Property | beds, baths, features, photos, floor plan, history, estimate | Unreserved listing (RSC payload in the page); Domain listing and property profile (no login); property.com.au and realestate.com.au in Jason's browser | COPY | Never show Unreserved's hidden numeric `price` field: it differs from the guide. Take status from the index badge, not `listingStatus` |
| Property (land) | lot, zoning, bushfire, land size, sales on the street | Landchecker free property report (Jason's choice, the site he called "property now"), together with property.com.au | COPY | Its pages contradict each other on whether sales history is free. Cross-check its planning facts against the PLAN layers |
| Strata | plan number, lots, managing agent, last annual report | NSW Strata search (no login) | COPY | Levies, by-laws, minutes and defects come only from the vendor's documents |
| Schools | catchment, nearby schools, NAPLAN | DoE catchments.zip (Data.NSW, CC BY); SS/NSW_FOI_Education_Facilities; My School pages | DL + API + COPY | My School terms bar comparative lists for commercial use: demo only, licence later |
| Places | shops, parks, gyms, childcare, medical | OSM Overpass, via a public mirror | API | The main instance discourages app use. Run once and cache in the fact store |
| Transport | commute times | TfNSW Trip Planner | KEY | Free; 60,000 requests a day, 5 a second |
| Terrain | elevation, slope, aspect | SIX/NSW_5M_Elevation ImageServer `getSamples`; compute slope and aspect from 3 or more samples | API | Tested |
| Infrastructure | transmission lines, main roads, rail | SS/NSW_Features_of_Interest_Category layer 6 (transmission lines); OSM roads and rail | API | Local poles and lines: Street View or photos (COPY) |
| Safety | crime by suburb and LGA | BOCSAR open data (SuburbData.zip, RCI by LGA), updated 14 Dec 2026 | DL | CC BY |
| People | age, income, household, language | ABS 2021 QuickStats, DataPacks (no registration), ABS Data API (no key) | API + DL | 2026 Census first release June 2027 |
| Connectivity | NBN type | nbn check-address page | COPY | |
| Market | cash rate, city index, clearance, rents, suburb medians | RBA `f1-data.csv`; NSW rental bond data (monthly XLSX by postcode); Cotality HVI PDF and weekly clearance release; Domain and Homely suburb profiles | DL + COPY | |
| News | suburb and LGA news | News search plus an LLM summary with links | API/COPY | |
| Documents | contract, s10.7, title, strata report, B&P report | Jason's redacted contracts as samples (section 14); the vendor's own documents only with the vendor's consent | document | |

### 6.4 Jason's copy list (per listing, about 1–2 hours each)

1. Unreserved listing page.
2. Domain listing page and property profile: sale and rent history, estimate and floor plan.
3. realestate.com.au or property.com.au property page, if his browser opens it.
4. Domain suburb profile, and the Homely suburb page.
5. Sold comparables: Domain property profiles for the 10–15 best VG comps (the code picks them from the VG API), to get beds and baths.
6. Council flood map: Campbelltown for Bradbury, Parramatta for Church St.
7. Council DA tracker: granny-flat approval and occupation certificate for 6 Creigan Rd.
8. NSW Strata search: both strata plan numbers for 459-463 Church St.
9. nbn address check.
10. My School pages for the catchment schools.
11. The latest Cotality HVI release and weekly clearance release (once for both listings).

Save each page in the browser (Save Page As or Print to PDF) into `captures/<property>/<source>/`. The pipeline does the rest.

## 7. Feature design

### F2 Buyer profile
- Criteria list from the taxonomy; each criterion: `target`, `weight 0–5`, `must`, `dealbreaker`.
- Elicited in chat (agent asks at most 3 questions at a time), editable in web.
- Also: budget, deposit, pre-approval amount/expiry, timeline, household, workplaces, language, first-home status, residency status.

### F3 Fit assessment
- For each criterion: score 0–1 from the facts, short explanation, cited facts.
- Overall = weighted mean of known criteria; any failed deal-breaker overrides with a clear flag.
- Unknown is not zero: unknown criteria are listed separately and turned into enquiry questions.
- Output a "what changes the picture" list (e.g. "if the flood flag is only the street, fit rises from X to Y").

### F4 Value estimate
- Comps: Valuer General sales within 12–24 months, radius 1–2 km, same type, land area band; beds/baths from captured sold listings where available.
- Time adjustment by the city/suburb index movement since each sale (the market fell about 8.5% from peak to Nov 2026, so old comps need it).
- Adjust for land area, beds, condition (from photos), aspect/slope; weighted median → range (P25–P75) + confidence.
- Show the comps table, adjustments and the price guide side by side.
- Backtest on 20–30 recent sales in the suburb held out; report median absolute error. Label: "estimate, not a valuation".

### F5 Property self-analysis (S)
- Photos → condition notes per room, likely renovation items with cost bands (ties to the renovation-quote idea).
- Strata minutes/report → levies, special levies, disputes, defects, sinking fund health.
- B&P report → major/minor defects summary.

### F6 Market context (S)
- Facts: cash rate path, city index trend, suburb median and days on market, clearance rate.
- Outlook as 2–3 scenarios with the sources each rests on. No single forecast number.

### F7 Contract review (NSW)
- Input: contract PDF (often scanned). Claude reads PDFs directly (limits: 32 MB per request, 600 pages); OCR fallback only if needed.
- Steps: identify form and edition (Law Society/REINSW contract, 2022 edition at the time of writing: check) → front-page particulars → special conditions → attachments.
- Checks:
  - Prescribed documents present (Conveyancing (Sale of Land) Regulation 2022, Schedule 1).
  - Special conditions that depart from the standard form, by category: deposit (amount, release, bond), completion and notice to complete, penalty/late interest, purchaser acknowledgements/no-reliance, warranties excluded, GST, tenancy, inclusions/exclusions, sunset (off-the-plan).
  - s10.7 certificate flags: heritage, flood, bushfire, contamination, road widening, acquisition.
  - Title: easements, covenants, caveats, mortgages to be discharged.
  - Strata items where relevant.
- Output: summary (zh/en), checklist red/amber/green with clause and page, questions for the conveyancer, "information, not legal advice".
- Test set: 10 of Jason's real contracts, redacted (section 14). Jason labels the known issues (he is an ex-licensed agent). Measure recall on the labelled issues. A conveyancer checks 2–3 if possible.
- Most files are scanned. Claude reads PDF pages as images, so the first pass turns every page into text with page numbers and stores it. Later review passes run over that text.

### F8 Enquiry and inspection request
- Enquiry drafted from unknown facts and buyer concerns; buyer edits; sent to the mock seller inbox.
- Inspection request with preferred slots and the buyer's readiness summary attached (with consent).

### F9 Buyer qualification pack ("buyer passport")
- Identity: Stripe Identity in test mode.
- Pre-approval: upload letter → lender, amount, expiry, conditions extracted → readiness.
- Borrowing ballpark: income, expenses, debts, dependants; serviceability at rate + APRA buffer (3 percentage points: verify); labelled general information, "speak to a broker".
- Foreign person check: if a foreign person and an established dwelling → not allowed (ATO, May 2026: ban extended to 30 June 2029; verify at build time).
- First home buyer eligibility and NSW transfer duty: rates and thresholds fetched from Revenue NSW at build time, stored with date; never from model memory.
- Clearance certificate: this is the **vendor's** document. The buyer pack shows whether the vendor has provided one; if not, the buyer must withhold 15% at settlement (foreign resident capital gains withholding).
- Deposit readiness and source-of-funds questions (prepares for AML checks).
- Consent log: each share (agent, conveyancer, broker) asks and records consent.

### F10 Inspection feedback
- Consent screen at check-in; the host also says it when recording starts. Only the host–buyer feedback conversation is recorded, not the whole walk-through.
- Recording → speech-to-text (Chinese/English, code-switching) → structured: likes, concerns, questions, price signals, intent 1–5, next step.
- Updates profile weights (e.g. a road-noise concern raises that weight) and the seller digest.
- If the buyer declines: host dictates a summary; same pipeline.
- Keep transcript and summary; delete audio after a set period.

### F11 Offer builder
- Fields: price, deposit, finance/B&P/subject-to-sale conditions, settlement days, cooling-off (keep or waive with s66W certificate), expiry, attachments (pre-approval).
- Guidance shows comps range, market context and how each condition affects the vendor's certainty. The buyer decides.
- Submitted to the mock seller inbox.

### F12 Seller pipeline view (S)
- Leads with readiness score, inspection feedback, offers compared by price, conditions, verified finance, settlement fit; net proceeds view.

## 8. MCP server and skill

Tools (names indicative):

| Tool | Purpose |
|---|---|
| `search_listings(criteria)` | Match the 1–2 demo listings against a profile |
| `get_dossier(property_id, sections?)` | Facts with sources |
| `update_profile(changes)` / `get_profile()` | Buyer profile |
| `assess_fit(property_id)` | F3 |
| `estimate_value(property_id)` | F4 |
| `review_contract(property_id)` | F7 |
| `draft_enquiry(property_id)` / `send_enquiry(...)` | F8 |
| `request_inspection(property_id, slots)` | F8 |
| `qualification_status()` / `calc_transfer_duty(...)` | F9 |
| `submit_feedback(recording_id)` | F10 |
| `build_offer(...)` / `submit_offer(...)` | F11 |

Skill (behaviour): cite facts with source and date; never invent; say what is unknown; information not legal/financial advice; ask at most 3 questions at a time; answer in the buyer's language; on price, show the range and its basis and let the buyer decide.

## 9. Tech decisions (one sub-agent task each, recommendation first)

| ID | Decision | Options | Recommendation and criterion |
|---|---|---|---|
| D1 | Language/stack | TypeScript monorepo (Next.js + MCP TS SDK) · Python FastAPI + separate web | TypeScript end to end; matches Jason's React skills and the existing Stagehand scraper |
| D2 | Store | SQLite + raw files · Postgres (Neon/Supabase) | SQLite for the demo; schema kept Postgres-compatible |
| D3 | LLM | Claude Opus 5.5 for reasoning, contract review and chat; option to use Haiku 5.5 for bulk extraction (Jason's call) | Structured outputs for every extraction; prompt caching on the dossier |
| D4 | Chat surface | Claude Desktop via MCP · web chat · ChatGPT app | Claude Desktop + web for the first demo; ChatGPT later |
| D5 | Capture | Playwright headed with Jason's profile · manual save | Both; same output folder |
| D6 | PDF/OCR | Claude PDF input · Azure Document Intelligence · Tesseract | Claude first; OCR fallback only if a contract fails |
| D7 | Speech-to-text | Azure Speech · OpenAI transcription · Deepgram · ElevenLabs | Pick by a test on 3 role-played zh/en recordings; no Everyoung code |
| D8 | Geo and maps | G-NAF + ArcGIS REST point queries + MapLibre/OSM tiles | No GIS server needed for point-in-polygon |
| D9 | ID check | Stripe Identity test mode in a Stripe sandbox (a sandbox needs no business verification) | Stripe's guide lists business verification and an Identity application as prerequisites, and it is unclear whether test mode works before that. Try it; if it is blocked, show a simulated ID step labelled "simulated". Live price for later: A$2.00 per check, first 50 free |
| D10 | Hosting | Local · private Vercel/Azure with basic auth | Local for build; private link for the meeting |
| D11 | i18n | zh-CN + en | Both from day one; dossier keys language-neutral |

## 10. Work packages

Each package gets its own sub-agent brief with acceptance checks. Order and rough effort (AI-assisted, including Jason's review):

| WP | Content | Depends on | Effort |
|---|---|---|---|
| WP0 | Pick listings, persona, source registry; repo skeleton; capture helper; fact schema | — | 6–8 h (Jason heavy) |
| WP1 | Source adapters (G-NAF, Planning layers, VG sales, BOCSAR, ABS, school zones, OSM, TfNSW, elevation); capture extraction; verify screen | WP0 | 8–12 h |
| WP2 | Profile + fit + MCP server + skill + web chat | WP1 | 8–10 h |
| WP3 | Contract review + test set | WP0 | 8–12 h |
| WP4 | Valuation + backtest + market context | WP1 | 5–8 h |
| WP5 | Qualification pack | WP2 | 5–8 h |
| WP6 | Enquiry, inspection request, consented feedback recording and analysis, mock seller inbox | WP2 | 5–8 h |
| WP7 | Offer builder + seller pipeline view | WP5, WP6 | 4–6 h |
| WP8 | Demo script, seed buyers, video, one-pager | all | 4–6 h |

Total about **53–78 hours**, 3–5 weeks part-time. WP2, WP3 and WP4 can run in parallel.

**Cut line if time is short:** WP0, WP1 (fewer sources), WP2, WP3, WP7 without the seller view, WP8 → about 35–45 hours.

## 11. Evaluation

- Contract review: recall on Jason-labelled issues across the test set; no hallucinated clauses (every item has clause and page).
- Valuation: median absolute error on held-out sales; shown in the demo.
- Dossier: 100% of shown facts have source and date; Jason verifies all facts for the demo listings.
- Fit: Jason reviews the persona's scores for sense; each score explains itself.
- Feedback: on 3 role-played recordings, Jason checks the summary against the audio.

## 12. Guardrails

- Mock seller inbox only. Do not contact the real vendor or post into Unreserved's systems; do not pose as a buyer to get documents.
- Redact personal data in contracts and captures.
- Rules and rates (duty, FHB, FIRB, withholding, APRA buffer) are fetched from official sources at build time and stored with the date.
- Labels: estimates are not valuations; contract review is information, not legal advice; borrowing ballpark is general information.
- Recording only with recorded consent; feedback conversation only; audio deleted after a set period.
- Build on Jason's own time, machine and accounts; no eOne or Everyoung code.
- Captured raw data stays private; data source choices are Jason's.
- Unreserved branding appears only in the private demo shown to Unreserved. Every screen shows a footer: "Concept demo by Jason Sun, not an Unreserved product". The demo is never published on a public URL.
- Use a personal Claude account and a personal Console organization for this project, not the eOne account.

## 13. Open questions for Jason

1. Recent contracts: get 2–3 on the 2022 form, from agency sites that publish them, a conveyancer you know, or later from Unreserved with the vendor's consent.
2. Commit email for the repo: it currently uses the `plutosun` GitHub no-reply address. Change it if you want another.

## 14. Decisions (2026-12-18)

**Listings** (details in `demo-personas-20261218.md`):
- House: 6 Creigan Rd, Bradbury ($1.1–1.2M, with a granny flat).
- Apartment: 42/459-463 Church St, Parramatta ($579k).
- Backup house: 19 Swift Ave, Leppington.

**Personas:**
- A, the Chen family: Bradbury, with grandparents moving into the granny flat.
- B, Lily Zhang: Parramatta, a first-home buyer with a cat.
- Both have 15 sample queries in journey order.

**Contracts** (from a survey of the files in `C:\pluto\buyer-agent`):
- Demo house contract: `05 UPDATED Contract 23Feb2021.pdf` (Mascot). It uses the 2019 form, has a text layer and 21 special conditions. Its s10.7 flags aircraft noise, flood and acid-sulfate soils, and it has a sunroom that may be unapproved. Backup: Rosebery.
- Demo strata contract: `Contract.pdf` (Brighton-Le-Sands). It is the only strata contract: scanned, 116 pages, with no strata inspection report.
- The demo shows these as "a sample contract of the same type". The vendors' documents are not requested.
- Test set (10): Mascot, Rosebery, Kingsford, Brighton-Le-Sands, North Ryde (Ford St, off the plan, s10.7 missing), Canley Vale (COS, ambiguous interest rate), Leumeah (`2621_001.pdf`), St Andrews (tenanted), Blacktown (survey annexure blank), Seven Hills (Vella, pool). Quakers Hill is a spare. The `69B_BECKENHAM…[1].pdf` file is a valuation report, not a contract.
- Building report: `Building and Timber Pest Inspection Report.pdf` (Kingsford, 2021) is the sample for F5.
- Gaps: no 2022-form contract; only Mascot and Rosebery are text-based throughout.
- Redaction: the survey lists the pages with personal data per file. Do a page-by-page pass before use.

**Repo:**
- `git@github.com:plutosun/buyer-agent.git` (private, created by Jason 2026-12-18), cloned to `C:\pluto\laosun\code\buyer-agent`.
- Remote `github-laosun:plutosun/buyer-agent.git`. Port 22 is blocked on this network, so the repo sets `core.sshCommand` to use ssh.github.com on port 443.
- The `gh` CLI on this machine is signed in to an Everyoung account, so don't use it for this repo.
- From now on, this repo's copy of the design is the one to update.

**Until Jason has a personal Console (later, his call):**
- There is no API key. WP0 needs none.
- LLM steps (extraction, contract review) write job files. Until then, a Claude Code sub-agent processes those files and writes results in the same format the API runner will produce, so nothing changes when the key arrives.

**Branding:** Unreserved branding in the private demo, with the footer in section 12.

**Accounts:**

| Account | Requirement | Cost |
|---|---|---|
| Claude subscription | Personal account. Ultra (formerly Max 20x): US$200/month, 10x Pro weekly usage, no 5-hour limit for verified accounts, **US$200/month of API credits** once a Console organization is linked to the plan. Max: US$100/month with US$100 credits. Pro: no credits. Credits do not roll over, and Claude Code usage comes from the plan, not the credits. | US$200/month |
| Anthropic API (Console) | Personal organization at platform.claude.com, linked to the Ultra plan for its credits. Set a monthly spend limit. | Covered by Ultra credits (estimate below) |
| TfNSW Open Data | Free: register, create an application, get a key | Free |
| Stripe | Sandbox without business verification; Identity may need approval (D9) | Free in test |

**Demo API cost (estimate, Claude Opus 5.5 at US$4 in / US$20 out per million tokens, cache reads US$0.20):**

| Use | Assumption | US$ |
|---|---|---|
| Capture extraction | about 100 pages × 20k tokens | about 12 (under 1 on Haiku 5.5) |
| Contract review | 10 contracts turned into text once, then about 8 tuning rounds | 30–45 (less with Batch, at half price) |
| Chat (build and demo) | about 300 turns, dossier cached | 20–30 |
| Fit, value, feedback, offer | small calls | about 10 |
| **Total for the build** | | **about 70–100** |

Speech-to-text and hosting are extra and small. Their prices were not checked.
