import { z } from "zod";
import type { Property, Source } from "@ba/core";
import { CacheMissError, HttpError, type CachedResponse, type HttpCache } from "./cache.ts";
import { distanceToLinesMetres, haversineMetres, type LngLat, type Ring } from "./geo.ts";
import { cite, citeText, round, type Cite } from "./facts-helper.ts";

/**
 * OpenStreetMap through an Overpass API mirror. overpass-api.de refused requests from
 * this network; the maps.vk.com mirror answered (checked 2026-12-17). One query per
 * property, cached, serves both the transport and the places adapters:
 *
 * - places within 2 km (shops, parks, gyms, childcare, doctors, pharmacies, shopping
 *   centres, places of worship) and train or metro stations within 5 km, as points
 *   (a way's centre);
 * - main roads and railway lines within 200 m, with their geometry, to measure the
 *   distance from the address point.
 */

export const OVERPASS_URL = "https://maps.vk.com/osm/tools/overpass/api/interpreter";

export const OSM_SOURCE: Source = {
  id: "openstreetmap",
  name: "OpenStreetMap, via the maps.vk.com Overpass API mirror",
  kind: "api",
  url: "https://www.openstreetmap.org/",
  licence_note: "© OpenStreetMap contributors, Open Database Licence (ODbL) 1.0: attribute, and share alike any database made from it.",
  tier: "third_party",
};

const NS = "osm";
export const PLACES_RADIUS_M = 2000;
export const STATION_RADIUS_M = 5000;
export const CORRIDOR_M = 200;

export const MAIN_ROADS = ["motorway", "trunk", "primary", "secondary"] as const;
export const RAIL = ["rail", "light_rail", "subway"] as const;

export function overpassQuery(point: LngLat): string {
  const at = (m: number) => `(around:${m},${point.lat.toFixed(6)},${point.lng.toFixed(6)})`;
  const near = at(PLACES_RADIUS_M);
  return [
    // The mirror answers 504 at once to the same query declaring [timeout:90]; 25 s is accepted (2026-12-18).
    "[out:json][timeout:25];",
    "(",
    `nwr[shop~"^(supermarket|mall)$"]${near};`,
    `nwr[amenity~"^(pharmacy|doctors|clinic|childcare|kindergarten|place_of_worship)$"]${near};`,
    `nwr[healthcare~"^(doctor|centre|pharmacy)$"]${near};`,
    `nwr[leisure~"^(park|fitness_centre)$"]${near};`,
    `nwr[railway=station]${at(STATION_RADIUS_M)};`,
    ");",
    "out center tags;",
    "(",
    `way[highway~"^(${MAIN_ROADS.join("|")})(_link)?$"]${at(CORRIDOR_M)};`,
    `way[railway~"^(${RAIL.join("|")})$"]${at(CORRIDOR_M)};`,
    ");",
    "out tags geom;",
  ].join("");
}

export function overpassUrl(point: LngLat): string {
  return `${OVERPASS_URL}?data=${encodeURIComponent(overpassQuery(point))}`;
}

const ElementSchema = z.looseObject({
  type: z.enum(["node", "way", "relation"]),
  id: z.number(),
  lat: z.number().optional(),
  lon: z.number().optional(),
  center: z.looseObject({ lat: z.number(), lon: z.number() }).optional(),
  geometry: z.array(z.looseObject({ lat: z.number(), lon: z.number() }).nullable()).optional(),
  tags: z.record(z.string(), z.string()).optional(),
});
export type OsmElement = z.infer<typeof ElementSchema>;

const OverpassSchema = z.looseObject({
  elements: z.array(ElementSchema),
  remark: z.string().optional(),
});

export class OverpassError extends Error {
  override name = "OverpassError";
}

export interface OsmResult {
  response: CachedResponse;
  point: LngLat;
  elements: OsmElement[];
}

/** The property's Overpass response (cached). Throws when the mirror answers with an error page or a timeout remark. */
export async function fetchOsm(http: HttpCache, property: Property): Promise<OsmResult> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const point: LngLat = { lat: property.lat, lng: property.lng };
  const response = await http.get(NS, overpassUrl(point), `overpass ${property.slug}`, { timeoutMs: 120_000 });
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    throw new OverpassError(`The Overpass mirror did not answer with JSON (${response.content_type ?? "no content type"}).`);
  }
  const parsed = OverpassSchema.parse(json);
  if (parsed.remark && /runtime error|timed out|out of memory/i.test(parsed.remark)) {
    throw new OverpassError(`The Overpass mirror gave up: ${parsed.remark}`);
  }
  return { response, point, elements: parsed.elements };
}

/** Metres from the point to an element: to its line for a way with geometry, else to its node or centre. */
export function distanceTo(point: LngLat, element: OsmElement): number {
  if (element.geometry && element.geometry.length > 0) {
    const line: Ring = element.geometry.filter((g) => g !== null).map((g) => [g!.lon, g!.lat] as [number, number]);
    return round(distanceToLinesMetres(point, [line]));
  }
  const at = element.center ?? (element.lat !== undefined && element.lon !== undefined ? { lat: element.lat, lon: element.lon } : null);
  return at ? round(haversineMetres(point, { lat: at.lat, lng: at.lon })) : Number.POSITIVE_INFINITY;
}

/** The text a citation quotes for an element: its name if it has one, else its id. */
export function osmQuote(element: OsmElement): { field: string; value: string | number } {
  const name = element.tags?.name;
  return name ? { field: "name", value: name } : { field: "id", value: element.id };
}

/** Why the mirror could not be used, in a sentence for an unknown's note. */
export function osmFailureNote(error: unknown): string {
  const reason =
    error instanceof HttpError
      ? `it answered HTTP ${error.status}`
      : error instanceof CacheMissError
        ? "the response is not in the offline cache"
      : error instanceof Error
        ? error.message.replace(/https?:\/\/\S+/g, "").trim()
        : String(error);
  return `OpenStreetMap could not be read through the Overpass mirror (${OVERPASS_URL}): ${reason}. Run ba enrich again later.`;
}

/** A citation of the response as a whole: its "data as of" stamp. */
export function osmStamp(response: CachedResponse): Cite {
  const stamp = /"timestamp_osm_base":s?"[^"]+"/.exec(response.body)?.[0];
  return stamp ? citeText(response, stamp) : cite(response);
}
