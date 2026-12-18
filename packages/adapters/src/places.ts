import type { Fact, FactKey, Property } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { HttpCache } from "./cache.ts";
import { cite, factMaker, uniqueBy, type Cite } from "./facts-helper.ts";
import { OSM_SOURCE, PLACES_RADIUS_M, distanceTo, fetchOsm, osmFailureNote, osmQuote, osmStamp, type OsmElement } from "./osm.ts";

/**
 * Everyday places within 2 km from OpenStreetMap (the same cached Overpass response as
 * the transport adapter): a count and the nearest few of each type, with straight-line
 * distance from the address point (to a node, or to the centre of a mapped area such as
 * a park). Supermarkets list every name found, so a later step can spot Asian grocers.
 * OSM coverage is uneven: a count is what is mapped, not necessarily all there is.
 */

const ADAPTER_ID = "places";
const NEAREST = 3;

interface PlaceType {
  key: FactKey;
  label: string;
  plural: string;
  match: (tags: Record<string, string>) => boolean;
  /** List every one found, not only the nearest few. */
  all?: boolean;
}

export const PLACE_TYPES: readonly PlaceType[] = [
  { key: "places.supermarkets", label: "supermarket", plural: "supermarkets", match: (t) => t.shop === "supermarket", all: true },
  { key: "places.shopping_centres", label: "shopping centre", plural: "shopping centres", match: (t) => t.shop === "mall" },
  { key: "places.parks", label: "park", plural: "parks", match: (t) => t.leisure === "park" },
  { key: "places.gyms", label: "gym", plural: "gyms", match: (t) => t.leisure === "fitness_centre" },
  { key: "places.childcare", label: "childcare or preschool", plural: "childcare centres and preschools", match: (t) => t.amenity === "childcare" || t.amenity === "kindergarten" },
  { key: "places.gps", label: "GP", plural: "GPs", match: (t) => t.amenity === "doctors" || t.healthcare === "doctor" },
  { key: "places.medical_centres", label: "medical centre or clinic", plural: "medical centres and clinics", match: (t) => t.amenity === "clinic" || t.healthcare === "centre" },
  { key: "places.pharmacies", label: "pharmacy", plural: "pharmacies", match: (t) => t.amenity === "pharmacy" || t.healthcare === "pharmacy" },
  { key: "places.places_of_worship", label: "place of worship", plural: "places of worship", match: (t) => t.amenity === "place_of_worship" },
];

export interface PlaceList {
  within_m: number;
  count: number;
  nearest: { name: string | null; distance_m: number; brand?: string; religion?: string }[];
}

export function createPlacesAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [OSM_SOURCE],
    produces: Object.fromEntries([...PLACE_TYPES.map((t) => [t.key, OSM_SOURCE.id]), ["places.nearby", OSM_SOURCE.id]]),
    fetch: (property, context) => fetchPlaceFacts(http, property, context),
  };
}

async function fetchPlaceFacts(http: HttpCache, property: Property, context?: AdapterContext): Promise<Fact[]> {
  const fact = factMaker(property.id, OSM_SOURCE.id, (context?.now ?? new Date()).toISOString());
  let result;
  try {
    result = await fetchOsm(http, property);
  } catch (error) {
    const note = osmFailureNote(error);
    return [...PLACE_TYPES.map((t) => fact.unknown(t.key, [], note)), fact.unknown("places.nearby", [], note)];
  }
  const { response, point, elements } = result;
  const facts: Fact[] = [];
  const counts: Record<string, number> = {};
  for (const type of PLACE_TYPES) {
    const found = elements
      .filter((e) => e.tags && type.match(e.tags))
      .map((e) => ({ e, d: distanceTo(point, e) }))
      .filter((x) => x.d <= PLACES_RADIUS_M)
      .sort((a, b) => a.d - b.d);
    // The same place mapped twice (a node and a building outline) counts once.
    const places = uniqueBy(found, (x) => `${(x.e.tags?.name ?? `#${x.e.id}`).toLowerCase()} ${Math.round(x.d / 100)}`);
    counts[type.label] = places.length;
    const shown = type.all ? places : places.slice(0, NEAREST);
    const value: PlaceList = {
      within_m: PLACES_RADIUS_M,
      count: places.length,
      nearest: shown.map(({ e, d }) => describe(e, d)),
    };
    const cites: Cite[] = shown.length > 0 ? shown.map(({ e }) => quote(response, e)) : [osmStamp(response)];
    facts.push(
      fact.value(type.key, { ...value }, cites, {
        note: `${type.all ? "Every one of the" : `How many, and the nearest ${NEAREST} of the`} ${type.plural} mapped in OpenStreetMap within ${PLACES_RADIUS_M / 1000} km (straight line from the address point).`,
      }),
    );
  }
  facts.push(
    fact.value("places.nearby", { within_m: PLACES_RADIUS_M, counts }, [osmStamp(response)], {
      note: "How many of each type OpenStreetMap has within 2 km; what is mapped, not necessarily all there is.",
    }),
  );
  return facts;
}

function describe(e: OsmElement, distance: number): PlaceList["nearest"][number] {
  return {
    name: e.tags?.name ?? null,
    distance_m: distance,
    ...(e.tags?.brand && e.tags.brand !== e.tags.name ? { brand: e.tags.brand } : {}),
    ...(e.tags?.religion ? { religion: e.tags.religion } : {}),
  };
}

function quote(response: Parameters<typeof cite>[0], e: OsmElement): Cite {
  const q = osmQuote(e);
  return cite(response, q.field, q.value);
}
