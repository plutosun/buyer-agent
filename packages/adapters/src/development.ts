import { z } from "zod";
import { parseAddress, type Fact, type Property, type Source } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import { lgaKey } from "./crime.ts";
import { citeText, factMaker, type Cite } from "./facts-helper.ts";
import { haversineMetres } from "./geo.ts";

/**
 * Development applications from the NSW ePlanning Online DA API (no key). The API has no
 * spatial or suburb filter: it is asked for every application lodged with the
 * property's council in the last three years (its filters go in a request header, which
 * the cache records as the URL's fragment), 1,000 a page, and the applications are
 * placed by the coordinates each carries.
 *
 * - development.subject_das: applications on the property itself: the same lot and plan,
 *   or the same street number (or a number in its range), street and suburb.
 * - development.nearby_das: applications within 200 m, nearest first, the property's own
 *   left out.
 *
 * Coverage: only applications lodged through the NSW Planning Portal (from 10 Dec 2018).
 * Councils' own systems may hold others, so "none found" is not "none".
 */

export const ONLINE_DA_URL = "https://api.apps1.nsw.gov.au/eplanning/data/v0/OnlineDA";

export const NSW_ONLINE_DA_SOURCE: Source = {
  id: "nsw-eplanning-online-da",
  name: "NSW Planning Portal Online DA API (development applications lodged through the portal)",
  kind: "api",
  url: ONLINE_DA_URL,
  licence_note: "Published by the NSW Department of Planning as open data on Data.NSW; the API document states no licence. Not verified for WP1a.",
  tier: "official",
};

const ADAPTER_ID = "development";
const NS = "development";
const NEARBY_M = 200;
const YEARS = 3;
const PAGE_SIZE = 1000;
const MAX_PAGES = 8;

/** Council names as the API's CouncilName filter takes them (API document, appendix 1). */
export const DA_COUNCILS = [
  "Albury City Council", "Armidale Regional Council", "Ballina Shire Council", "Balranald Shire Council",
  "Bathurst Regional Council", "Bayside Council", "Bega Valley Shire Council", "Bellingen Shire Council",
  "Berrigan Shire Council", "Blacktown City Council", "Bland Shire Council", "Blayney Shire Council",
  "Blue Mountains City Council", "Bogan Shire Council", "Bourke Shire Council", "Brewarrina Shire Council",
  "Broken Hill City Council", "Burwood Council", "Byron Shire Council", "Cabonne Shire Council", "Camden Council",
  "Campbelltown City Council", "Canterbury-Bankstown Council", "Carrathool Shire Council", "Central Coast Council",
  "Central Darling Shire Council", "Cessnock City Council", "City of Canada Bay Council",
  "City of Parramatta Council", "Clarence Valley Council", "Cobar Shire Council", "Coffs Harbour City Council",
  "Coolamon Shire Council", "Coonamble Shire Council", "Cootamundra-Gundagai Regional Council",
  "Council of the City of Sydney", "Cowra Shire Council", "Cumberland Council", "Dubbo Regional Council",
  "Dungog Shire Council", "Edward River Council", "Eurobodalla Shire Council", "Fairfield City Council",
  "Federation Council", "Forbes Shire Council", "Georges River Council", "Gilgandra Shire Council",
  "Glen Innes Severn Shire Council", "Goulburn Mulwaree Council", "Greater Hume Shire Council",
  "Griffith City Council", "Gunnedah Shire Council", "Gwydir Shire Council", "Hawkesbury City Council",
  "Hay Shire Council", "Hilltops Council", "Inner West Council", "Inverell Shire Council", "Junee Shire Council",
  "Kempsey Shire Council", "Ku-ring-gai Council", "Kyogle Council", "Lachlan Shire Council",
  "Lake Macquarie City Council", "Lane Cove Municipal Council", "Leeton Shire Council", "Lismore City Council",
  "Lithgow City Council", "Liverpool City Council", "Liverpool Plains Shire Council", "Lockhart Shire Council",
  "Maitland City Council", "Mid-Coast Council", "Mid-Western Regional Council", "Moree Plains Shire Council",
  "Mosman Municipal Council", "Murray River Council", "Murrumbidgee Council", "Muswellbrook Shire Council",
  "Nambucca Valley Council", "Narrabri Shire Council", "Narrandera Shire Council", "Narromine Shire Council",
  "Newcastle City Council", "North Sydney Council", "Northern Beaches Council", "Oberon Council",
  "Orange City Council", "Parkes Shire Council", "Penrith City Council", "Port Macquarie-Hastings Council",
  "Port Stephens Council", "Queanbeyan-Palerang Regional Council", "Randwick City Council",
  "Richmond Valley Council", "Ryde City Council", "Shellharbour City Council", "Shoalhaven City Council",
  "Singleton Council", "Snowy Monaro Regional Council", "Snowy Valleys Council", "Strathfield Municipal Council",
  "Sutherland Shire Council", "Tamworth Regional Council", "Temora Shire Council", "Tenterfield Shire Council",
  "The Council of the Municipality of Hunters Hill", "The Council of the Municipality of Kiama",
  "The Council of the Shire of Hornsby", "The Hills Shire Council", "Tweed Shire Council",
  "Upper Hunter Shire Council", "Upper Lachlan Shire Council", "Uralla Shire Council", "Wagga Wagga City Council",
  "Walcha Council", "Walgett Shire Council", "Warren Shire Council", "Warrumbungle Shire Council",
  "Waverley Council", "Weddin Shire Council", "Wentworth Shire Council", "Willoughby City Council",
  "Wingecarribee Shire Council", "Wollondilly Shire Council", "Wollongong City Council",
  "Woollahra Municipal Council", "Yass Valley Council",
];

const CoverageNote = "Covers applications lodged through the NSW Planning Portal only (from Dec 2018); councils' own systems may hold others.";

const ApplicationSchema = z.looseObject({
  PlanningPortalApplicationNumber: z.string(),
  CouncilApplicationNumber: z.string().nullish(),
  LodgementDate: z.string().nullish(),
  DeterminationDate: z.string().nullish(),
  ApplicationStatus: z.string().nullish(),
  ApplicationType: z.string().nullish(),
  CostOfDevelopment: z.number().nullish(),
  NumberOfNewDwellings: z.number().nullish(),
  NumberOfStoreys: z.number().nullish(),
  DevelopmentType: z.array(z.looseObject({ DevelopmentType: z.string() })).nullish(),
  Location: z
    .array(
      z.looseObject({
        FullAddress: z.string().nullish(),
        X: z.string().nullish(),
        Y: z.string().nullish(),
        StreetNumber1: z.string().nullish(),
        StreetNumber2: z.string().nullish(),
        StreetName: z.string().nullish(),
        Suburb: z.string().nullish(),
        Lot: z.array(z.looseObject({ Lot: z.string().nullish(), PlanLabel: z.string().nullish() })).nullish(),
      }),
    )
    .nullish(),
});
type Application = z.infer<typeof ApplicationSchema>;

const PageSchema = z.looseObject({
  TotalPages: z.number(),
  TotalCount: z.number(),
  Application: z.array(ApplicationSchema).nullish(),
});

export function createDevelopmentAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [NSW_ONLINE_DA_SOURCE],
    produces: { "development.subject_das": NSW_ONLINE_DA_SOURCE.id, "development.nearby_das": NSW_ONLINE_DA_SOURCE.id },
    fetch: (property, context) => fetchDevelopmentFacts(http, property, context),
  };
}

/** The council's name in the API's list, for an LGA name as the address layer gives it. */
export function daCouncilName(lga: string): string | null {
  const key = lgaKey(lga);
  return DA_COUNCILS.find((c) => lgaKey(c) === key) ?? null;
}

/** "459-463" as [459, 463]; "6" as [6, 6]; letters are dropped ("12A" is 12). */
export function numberRange(text: string | null | undefined): [number, number] | null {
  const m = /^(\d+)[A-Z]?(?:\s*-\s*(\d+)[A-Z]?)?$/i.exec((text ?? "").trim());
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return [Math.min(a, b), Math.max(a, b)];
}

const norm = (s: string | null | undefined) => (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Whether an application is on the property: the same lot and plan, or the same address. */
export function isOnProperty(application: Application, property: Property): boolean {
  const [lot, , plan] = (property.lot_plan ?? "").split("/");
  const address = parseAddress(property.address);
  const range = numberRange(address.houseNumber);
  return (application.Location ?? []).some((loc) => {
    if (lot && plan && (loc.Lot ?? []).some((l) => norm(l.Lot) === norm(lot) && norm(l.PlanLabel) === norm(plan))) return true;
    const theirs = numberRange([loc.StreetNumber1, loc.StreetNumber2].filter(Boolean).join("-"));
    return (
      range !== null &&
      theirs !== null &&
      theirs[0] <= range[1] &&
      range[0] <= theirs[1] &&
      norm(loc.StreetName) === norm(address.roadName) &&
      norm(loc.Suburb) === norm(address.suburb)
    );
  });
}

function summary(application: Application, distance: number | null) {
  const location = application.Location?.[0];
  return {
    pan: application.PlanningPortalApplicationNumber,
    council_ref: application.CouncilApplicationNumber ?? null,
    address: location?.FullAddress ?? null,
    ...(distance === null ? {} : { distance_m: Math.round(distance) }),
    lodged: application.LodgementDate ?? null,
    status: application.ApplicationStatus ?? null,
    type: application.ApplicationType ?? null,
    development: (application.DevelopmentType ?? []).map((d) => d.DevelopmentType),
    cost: application.CostOfDevelopment ?? null,
    new_dwellings: application.NumberOfNewDwellings ?? null,
    storeys: application.NumberOfStoreys ?? null,
  };
}

async function fetchDevelopmentFacts(http: HttpCache, property: Property, context?: AdapterContext): Promise<Fact[]> {
  if (!context) throw new Error("The development adapter needs the adapter context (today's date, the LGA).");
  if (property.lat === null || property.lng === null) throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  const fact = factMaker(property.id, NSW_ONLINE_DA_SOURCE.id, context.now.toISOString());
  const lga = context.facts.find((f) => f.key === "address.lga" && typeof f.value === "string")?.value as string | undefined;
  const council = lga ? daCouncilName(lga) : null;
  if (!council) {
    const note = lga ? `The Online DA API lists no council matching the LGA "${lga}".` : "The property has no address.lga fact yet; run `ba property add` first.";
    return [fact.unknown("development.subject_das", [], note), fact.unknown("development.nearby_das", [], note)];
  }

  const from = new Date(context.now);
  from.setUTCFullYear(from.getUTCFullYear() - YEARS);
  const since = from.toISOString().slice(0, 10);
  const filters = JSON.stringify({ filters: { CouncilName: [council], LodgementDateFrom: since } });
  const responses: CachedResponse[] = [];
  const applications: Application[] = [];
  let total = 0;
  let pages = 0;
  let read = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await http.get(NS, ONLINE_DA_URL, `da-${council}-p${page}`, {
      headers: { PageSize: String(PAGE_SIZE), PageNumber: String(page), filters },
      timeoutMs: 120_000,
    });
    responses.push(response);
    const parsed = PageSchema.parse(JSON.parse(response.body));
    applications.push(...(parsed.Application ?? []));
    total = parsed.TotalCount;
    pages = parsed.TotalPages;
    read = page;
    if (page >= parsed.TotalPages) break;
  }
  // Pages left unread (more than MAX_PAGES): the search did not cover the council.
  const truncated = read < pages;

  const here = { lat: property.lat, lng: property.lng };
  const placed = applications.map((a) => {
    const loc = (a.Location ?? []).find((l) => Number.isFinite(Number(l.X)) && Number.isFinite(Number(l.Y)) && l.X && l.Y);
    return { application: a, distance: loc ? haversineMetres(here, { lng: Number(loc.X), lat: Number(loc.Y) }) : null };
  });
  const unplaced = placed.filter((p) => p.distance === null).length;
  const subject = placed.filter((p) => isOnProperty(p.application, property));
  const subjectPans = new Set(subject.map((p) => p.application.PlanningPortalApplicationNumber));
  const nearby = placed
    .filter((p) => p.distance !== null && p.distance <= NEARBY_M && !subjectPans.has(p.application.PlanningPortalApplicationNumber))
    .sort((a, b) => a.distance! - b.distance!);

  const cites = (list: typeof placed): Cite[] => {
    const out: Cite[] = [];
    for (const p of list) {
      const pan = `"PlanningPortalApplicationNumber":"${p.application.PlanningPortalApplicationNumber}"`;
      const response = responses.find((r) => r.body.includes(pan));
      if (response) out.push(citeText(response, pan));
    }
    // With nothing to quote, cite the requests that were searched.
    return out.length ? out : responses.map((r) => ({ evidence: r }));
  };
  const searched = `the ${total} applications lodged with ${council} since ${since}${truncated ? ` (only the first ${read} of ${pages} pages were read)` : ""}${unplaced ? `, ${unplaced} without coordinates` : ""}`;
  const confidence = truncated ? "medium" : "high";
  const facts: Fact[] = [];
  const empty = (key: "development.subject_das" | "development.nearby_das", what: string) =>
    fact.value(key, { status: "none_found", searched_since: since, council }, [citeText(responses[0]!, `"TotalCount":${total}`, "applications searched"), ...cites([])], {
      confidence: truncated ? "low" : "medium",
      note: `No application ${what} among ${searched}. ${CoverageNote}`,
    });

  facts.push(
    subject.length
      ? fact.value("development.subject_das", { count: subject.length, applications: subject.map((p) => summary(p.application, null)) }, cites(subject), {
          confidence,
          note: `Applications on this lot or address among ${searched}. ${CoverageNote}`,
        })
      : empty("development.subject_das", "on this lot or address"),
  );
  facts.push(
    nearby.length
      ? fact.value(
          "development.nearby_das",
          { within_m: NEARBY_M, count: nearby.length, applications: nearby.map((p) => summary(p.application, p.distance)) },
          cites(nearby),
          { confidence, note: `Applications within ${NEARBY_M} m (the property's own left out), nearest first, among ${searched}. ${CoverageNote}` },
        )
      : empty("development.nearby_das", `within ${NEARBY_M} m`),
  );
  return facts;
}

