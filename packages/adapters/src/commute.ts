import { z } from "zod";
import type { Fact, Property, Source } from "@ba/core";
import { AdapterSkipped, type Adapter, type AdapterContext } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import { cite, citeText, factMaker, type Cite } from "./facts-helper.ts";

/**
 * Public transport commutes from the TfNSW Trip Planner API (needs TFNSW_API_KEY in
 * .env; sent as a header that is never cached, cited or logged).
 *
 * A destination is a stop id, a "lat,lng" coordinate, or a name. A name is looked up
 * once with stop_finder (the best match is used and named in the fact). The trip is
 * planned from the property's address point to arrive by 08:30 on the next weekday
 * (Sydney time; public holidays are not skipped), and the journey that leaves home
 * latest is reported: door-to-door minutes, changes, walking minutes, modes and lines,
 * and when to leave.
 *
 * All destinations of a property live in one transport.commute fact. `ba enrich` plans
 * the two defaults plus any destination already in the fact; `ba commute` adds one.
 * Driving times are not available from TfNSW; no other routing service is used.
 */

export const TFNSW_TP_URL = "https://api.transport.nsw.gov.au/v1/tp";

export const TFNSW_TRIP_PLANNER_SOURCE: Source = {
  id: "tfnsw-trip-planner",
  name: "Transport for NSW Trip Planner API (stop_finder, trip)",
  kind: "api",
  url: "https://opendata.transport.nsw.gov.au/data/dataset/trip-planner-apis",
  licence_note: "CC BY 4.0 (TfNSW Open Data Hub dataset page), under the Open Data Portal terms and acceptable use policy; needs a free API key. Terms not re-read for WP1a.",
  tier: "official",
};

const ADAPTER_ID = "commute";
const NS = "commute";
const ARRIVE_BY = "0830";
const VERSION = "10.2.1.42";

export interface Destination {
  /** What the user asked for, as shown: "Sydney CBD (Town Hall station)". */
  label: string;
  /** A stop id, "lat,lng", or a name for stop_finder. */
  query: string;
}

export const DEFAULT_DESTINATIONS: readonly Destination[] = [
  { label: "Sydney CBD (Town Hall station)", query: "Town Hall Station" },
  { label: "Parramatta station", query: "Parramatta Station" },
];

const MODES: Record<number, string> = { 1: "train", 2: "metro", 4: "light rail", 5: "bus", 7: "coach", 9: "ferry", 11: "school bus", 99: "walk", 100: "walk", 101: "bicycle" };

const LocationSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  type: z.string().nullish(),
  coord: z.array(z.number()).nullish(),
  isBest: z.boolean().nullish(),
  matchQuality: z.number().nullish(),
});
const StopFinderSchema = z.looseObject({ locations: z.array(LocationSchema).nullish() });

const StopSchema = z.looseObject({
  name: z.string().nullish(),
  disassembledName: z.string().nullish(),
  departureTimePlanned: z.string().nullish(),
  departureTimeEstimated: z.string().nullish(),
  arrivalTimePlanned: z.string().nullish(),
  arrivalTimeEstimated: z.string().nullish(),
});
const LegSchema = z.looseObject({
  duration: z.number().nullish(),
  origin: StopSchema,
  destination: StopSchema,
  transportation: z
    .looseObject({
      disassembledName: z.string().nullish(),
      number: z.string().nullish(),
      product: z.looseObject({ class: z.number().nullish(), name: z.string().nullish() }).nullish(),
    })
    .nullish(),
  footPathInfo: z.array(z.looseObject({ duration: z.number().nullish(), position: z.string().nullish() })).nullish(),
});
const TripSchema = z.looseObject({
  journeys: z.array(z.looseObject({ legs: z.array(LegSchema) })).nullish(),
  systemMessages: z.unknown().optional(),
});
type Leg = z.infer<typeof LegSchema>;

export function createCommuteAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [TFNSW_TRIP_PLANNER_SOURCE],
    produces: { "transport.commute": TFNSW_TRIP_PLANNER_SOURCE.id },
    fetch: async (property, context) => {
      if (!context) throw new Error("The commute adapter needs the adapter context (the API key, today's date).");
      return [await commuteFact(http, property, context, [])];
    },
  };
}

/** The API key from the environment, or AdapterSkipped. */
function apiKey(context: AdapterContext): string {
  const key = context.env.TFNSW_API_KEY?.trim();
  if (!key) throw new AdapterSkipped("TFNSW_API_KEY is not set (add it to .env); commute times need a TfNSW Open Data key.");
  return key;
}

/** The next weekday after `now`'s date in Sydney, as YYYYMMDD and in words. */
export function nextWeekday(now: Date): { itdDate: string; label: string } {
  const sydney = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const day = new Date(`${sydney}T00:00:00Z`);
  do day.setUTCDate(day.getUTCDate() + 1);
  while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  const iso = day.toISOString().slice(0, 10);
  const words = day.toLocaleDateString("en-AU", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
  return { itdDate: iso.replace(/-/g, ""), label: words };
}

/** An API time (UTC, ISO) as Sydney "HH:MM". */
export function sydneyTime(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Australia/Sydney", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
}

const COORD = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

interface Resolved {
  type: "any" | "coord";
  name: string;
  value: string;
  cites: Cite[];
}

async function resolve(http: HttpCache, key: string, destination: Destination): Promise<Resolved | { error: string; cites: Cite[] }> {
  const coord = COORD.exec(destination.query);
  if (coord) {
    const [lat, lng] = [Number(coord[1]), Number(coord[2])];
    return { type: "coord", name: `${lat}, ${lng}`, value: `${lng}:${lat}:EPSG:4326`, cites: [] };
  }
  if (/^\d+$/.test(destination.query.trim())) return { type: "any", name: `stop ${destination.query.trim()}`, value: destination.query.trim(), cites: [] };
  const params = new URLSearchParams({
    outputFormat: "rapidJSON",
    type_sf: "any",
    name_sf: destination.query,
    coordOutputFormat: "EPSG:4326",
    TfNSWSF: "true",
    version: VERSION,
  });
  const response = await http.get(NS, `${TFNSW_TP_URL}/stop_finder?${params}`, `stop-finder-${destination.query}`, {
    secretHeaders: { authorization: `apikey ${key}` },
  });
  const locations = StopFinderSchema.parse(JSON.parse(response.body)).locations ?? [];
  const best = locations.find((l) => l.isBest) ?? [...locations].sort((a, b) => (b.matchQuality ?? 0) - (a.matchQuality ?? 0))[0];
  if (!best) return { error: `TfNSW's stop finder has no place called "${destination.query}".`, cites: [cite(response)] };
  const cites = [cite(response, "id", best.id)];
  // Stops are planned by id; any other kind of place by its coordinate.
  if (best.type === "stop" || !best.coord || best.coord.length < 2) return { type: "any", name: best.name, value: best.id, cites };
  const [lat, lng] = best.coord as [number, number];
  return { type: "coord", name: best.name, value: `${lng}:${lat}:EPSG:4326`, cites };
}

function mode(leg: Leg): string {
  const cls = leg.transportation?.product?.class;
  return cls === null || cls === undefined ? "unknown" : (MODES[cls] ?? leg.transportation?.product?.name ?? `class ${cls}`);
}
const isWalk = (leg: Leg) => mode(leg) === "walk";
const departs = (stop: Leg["origin"]) => stop.departureTimePlanned ?? stop.departureTimeEstimated ?? null;
const arrives = (stop: Leg["destination"]) => stop.arrivalTimePlanned ?? stop.arrivalTimeEstimated ?? null;

export interface CommuteResult {
  destination: string;
  resolved_as: string;
  arrive_by: string;
  leave_at: string;
  arrive_at: string;
  total_min: number;
  changes: number;
  walking_min: number;
  modes: string[];
  first_service: { mode: string; line: string | null; departs: string; from: string | null } | null;
  legs: { mode: string; line: string | null; from: string | null; to: string | null; departs: string | null; arrives: string | null }[];
  /** Minutes of the walk-only journey the planner offered, if it offered one. */
  on_foot_min: number | null;
  journeys_found: number;
}

/** Summarises a journey's legs. */
export function summariseJourney(legs: readonly Leg[]): Omit<CommuteResult, "destination" | "resolved_as" | "arrive_by" | "journeys_found" | "on_foot_min"> | null {
  const start = legs[0] ? departs(legs[0].origin) : null;
  const end = legs.at(-1) ? arrives(legs.at(-1)!.destination) : null;
  if (!start || !end) return null;
  const rides = legs.filter((l) => !isWalk(l));
  // Walking: the walking legs, plus walks folded into a ride (to or from its stop).
  const walkSeconds =
    legs.filter(isWalk).reduce((s, l) => s + (l.duration ?? 0), 0) +
    rides.flatMap((l) => l.footPathInfo ?? []).reduce((s, f) => s + (f.duration ?? 0), 0);
  const first = rides[0];
  return {
    leave_at: sydneyTime(start),
    arrive_at: sydneyTime(end),
    total_min: Math.round((Date.parse(end) - Date.parse(start)) / 60_000),
    changes: Math.max(0, rides.length - 1),
    walking_min: Math.round(walkSeconds / 60),
    modes: [...new Set(legs.map(mode))],
    first_service:
      first && departs(first.origin)
        ? { mode: mode(first), line: first.transportation?.disassembledName ?? null, departs: sydneyTime(departs(first.origin)!), from: first.origin.disassembledName ?? first.origin.name ?? null }
        : null,
    legs: legs.map((l) => ({
      mode: mode(l),
      line: isWalk(l) ? null : (l.transportation?.disassembledName ?? null),
      from: l.origin.disassembledName ?? l.origin.name ?? null,
      to: l.destination.disassembledName ?? l.destination.name ?? null,
      departs: departs(l.origin) ? sydneyTime(departs(l.origin)!) : null,
      arrives: arrives(l.destination) ? sydneyTime(arrives(l.destination)!) : null,
    })),
  };
}

/** Plans one commute; an error string when it cannot. */
export async function planCommute(
  http: HttpCache,
  key: string,
  property: Property,
  destination: Destination,
  now: Date,
): Promise<{ result: CommuteResult; cites: Cite[] } | { error: string; cites: Cite[] }> {
  if (property.lat === null || property.lng === null) return { error: `${property.slug} has no address point.`, cites: [] };
  const target = await resolve(http, key, destination);
  if ("error" in target) return target;
  const day = nextWeekday(now);
  const params = new URLSearchParams({
    outputFormat: "rapidJSON",
    coordOutputFormat: "EPSG:4326",
    depArrMacro: "arr",
    itdDate: day.itdDate,
    itdTime: ARRIVE_BY,
    type_origin: "coord",
    name_origin: `${property.lng.toFixed(6)}:${property.lat.toFixed(6)}:EPSG:4326`,
    type_destination: target.type,
    name_destination: target.value,
    calcNumberOfTrips: "5",
    TfNSWTR: "true",
    version: VERSION,
  });
  const response: CachedResponse = await http.get(NS, `${TFNSW_TP_URL}/trip?${params}`, `trip-${property.slug}-${destination.query}`, {
    secretHeaders: { authorization: `apikey ${key}` },
    timeoutMs: 60_000,
  });
  const journeys = TripSchema.parse(JSON.parse(response.body)).journeys ?? [];
  const deadline = `${day.itdDate.slice(0, 4)}-${day.itdDate.slice(4, 6)}-${day.itdDate.slice(6)}`;
  const summaries = journeys
    .map((j) => ({ legs: j.legs, summary: summariseJourney(j.legs) }))
    .filter((j): j is typeof j & { summary: NonNullable<typeof j.summary> } => j.summary !== null && j.summary.arrive_at <= "08:30");
  if (summaries.length === 0) {
    return { error: `The trip planner found no journey to ${target.name} arriving by 08:30 on ${day.label}.`, cites: [...target.cites, cite(response)] };
  }
  // The journey that leaves home latest; on a tie, the one that arrives first.
  const best = [...summaries].sort((a, b) => b.summary.leave_at.localeCompare(a.summary.leave_at) || a.summary.arrive_at.localeCompare(b.summary.arrive_at))[0]!;
  const firstDeparture = departs(best.legs[0]!.origin)!;
  // The planner also offers a walk-only journey when walking is reasonable.
  const walk = summaries.find((j) => j.legs.every(isWalk));
  return {
    result: {
      destination: destination.label,
      resolved_as: target.name,
      arrive_by: `${day.label} 08:30 (${deadline})`,
      ...best.summary,
      on_foot_min: walk ? walk.summary.total_min : null,
      journeys_found: summaries.length,
    },
    cites: [...target.cites, citeText(response, `"departureTimePlanned":"${firstDeparture}"`, `trip to ${target.name}: first departure of the journey used`)],
  };
}

/** The destinations already in a property's commute fact. */
export function storedDestinations(facts: readonly Fact[]): Destination[] {
  const current = facts.find((f) => f.key === "transport.commute" && f.source_id === TFNSW_TRIP_PLANNER_SOURCE.id);
  const value = current?.value as { destinations?: { destination?: unknown; query?: unknown }[] } | null | undefined;
  return (value?.destinations ?? [])
    .filter((d): d is { destination: string; query: string } => typeof d.destination === "string" && typeof d.query === "string")
    .map((d) => ({ label: d.destination, query: d.query }));
}

/**
 * The property's commute fact: the defaults, the destinations it already has, and
 * `extra`, each planned (from the cache where it can be).
 */
export async function commuteFact(http: HttpCache, property: Property, context: AdapterContext, extra: readonly Destination[]): Promise<Fact> {
  const key = apiKey(context);
  const fact = factMaker(property.id, TFNSW_TRIP_PLANNER_SOURCE.id, context.now.toISOString());
  const wanted = new Map<string, Destination>();
  for (const d of [...DEFAULT_DESTINATIONS, ...storedDestinations(context.facts), ...extra]) wanted.set(d.query.toLowerCase(), d);
  const destinations: Record<string, unknown>[] = [];
  const cites: Cite[] = [];
  const problems: string[] = [];
  for (const d of wanted.values()) {
    const planned = await planCommute(http, key, property, d, context.now);
    cites.push(...planned.cites);
    if ("error" in planned) {
      problems.push(planned.error);
      destinations.push({ destination: d.label, query: d.query, status: "unknown", reason: planned.error });
    } else destinations.push({ ...planned.result, query: d.query });
  }
  if (destinations.every((d) => d.status === "unknown")) return fact.unknown("transport.commute", cites, problems.join(" "));
  return fact.value("transport.commute", { mode: "public transport", destinations: destinations as NonNullable<Fact["value"]> }, cites, {
    confidence: problems.length ? "medium" : "high",
    note:
      "Public transport from the address point, arriving by 08:30 on the next weekday (timetable, Sydney time; holidays not skipped); the journey that leaves home latest. Driving times are not available from TfNSW." +
      (problems.length ? ` Not planned: ${problems.join(" ")}` : ""),
  });
}
