import { z } from "zod";
import {
  parseAddress,
  type Fact,
  type ParsedAddress,
  type Property,
  type PropertyType,
  type Source,
} from "@ba/core";
import type { Adapter } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import { parseArcgisJson } from "./arcgis.ts";
import { cite, factMaker, uniqueBy } from "./facts-helper.ts";
import { haversineMetres, ringsCentroid, webMercatorToLngLat, type LngLat, type Rings } from "./geo.ts";

/**
 * NSW address and parcel adapter.
 *
 * 1. The SIX Maps geocoder turns the street address into address points and propids.
 * 2. The cadastre (NSW Land Parcel and Property Theme, layer 8 "Lot") returns the
 *    parcel under each point: lot/plan and plan area.
 *
 * Both services are NSW Spatial Services, so the adapter has one Source; every fact
 * cites the exact request URL.
 */

export const NSW_SPATIAL_SOURCE: Source = {
  id: "nsw-spatial-services",
  name: "NSW Spatial Services: SIX Maps geocoder, cadastre, 5 m elevation and features of interest",
  kind: "api",
  url: "https://www.spatial.nsw.gov.au/",
  licence_note:
    "Public NSW government services, no key. Spatial Services publishes its data under CC BY 4.0 (© Spatial Services, Department of Customer Service); terms not re-read for WP1a.",
  tier: "official",
};

export const GEOCODER_URL = "https://maps.six.nsw.gov.au/services/public/Address_Location";
export const PARCEL_LAYER_URL =
  "https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Land_Parcel_Property_Theme/MapServer/8/query";

const ADAPTER_ID = "nsw-address";

// ------------------------------------------------------------------ responses

const GeocoderAddressSchema = z.looseObject({
  propid: z.number(),
  houseNumberString: z.string(),
  roadName: z.string(),
  roadType: z.string().nullish(),
  suburbName: z.string(),
  postCode: z.number().nullish(),
  council: z.string().nullish(),
  shortAddressString: z.string(),
  addressPoint: z.looseObject({
    coordRefSys: z.string(),
    centreX: z.number(),
    centreY: z.number(),
  }),
});
type GeocoderAddress = z.infer<typeof GeocoderAddressSchema>;

const GeocoderResponseSchema = z.looseObject({
  addressResult: z.looseObject({
    numRecs: z.number(),
    searchMethod: z.looseObject({ methodDescriptions: z.array(z.string()) }).optional(),
    addresses: z.array(GeocoderAddressSchema).nullish(),
  }),
});

const ParcelSchema = z.looseObject({
  lotidstring: z.string(),
  lotnumber: z.string().nullable(),
  sectionnumber: z.string().nullable(),
  planlabel: z.string(),
  planlotarea: z.number().nullable(),
  planlotareaunits: z.string().nullable(),
});
type Parcel = z.infer<typeof ParcelSchema>;

const ParcelResponseSchema = z.looseObject({
  spatialReference: z.looseObject({ wkid: z.number().optional(), latestWkid: z.number().optional() }).optional(),
  features: z.array(
    z.looseObject({
      attributes: ParcelSchema,
      geometry: z.looseObject({ rings: z.array(z.array(z.array(z.number()))) }).nullish(),
    }),
  ),
});

// ------------------------------------------------------------------ urls

export function geocoderUrl(address: ParsedAddress): string {
  const params = new URLSearchParams({
    houseNumber: address.houseNumber,
    roadName: address.roadName,
    roadType: address.roadType,
    suburb: address.suburb,
    postCode: address.postcode ?? "",
    projection: "EPSG:4326",
  });
  return `${GEOCODER_URL}?${params}`;
}

export function parcelUrl(lng: number, lat: number): string {
  return (
    `${PARCEL_LAYER_URL}?geometry=${lng},${lat}&geometryType=esriGeometryPoint&inSR=4326` +
    `&outFields=*&f=json`
  );
}

// ------------------------------------------------------------------ lookup

interface ParcelHit {
  parcel: Parcel;
  /** The parcel polygon as [lng, lat] rings. */
  rings: Rings;
  response: CachedResponse;
}

interface Lookup {
  address: ParsedAddress;
  geocodeResponse: CachedResponse;
  /** Every address record the geocoder returned. */
  returned: GeocoderAddress[];
  /** The records that match the address asked for, one per propid. */
  matches: GeocoderAddress[];
  /** One parcel query per match. */
  parcelResponses: CachedResponse[];
  /** The distinct parcels under the address points. */
  parcels: ParcelHit[];
}

/** Geocode, then one parcel query per matching address point. Requests are cached. */
async function lookup(http: HttpCache, property: Property): Promise<Lookup> {
  const address = parseAddress(property.address);
  const geocodeResponse = await http.get(
    ADAPTER_ID,
    geocoderUrl(address),
    `geocode ${address.houseNumber} ${address.roadName} ${address.suburb}`,
  );
  const geocode = GeocoderResponseSchema.parse(JSON.parse(geocodeResponse.body));
  const returned = geocode.addressResult.addresses ?? [];
  // The geocoder answers with the closest house number when the number does not
  // exist, so keep only the records that match what was asked.
  const matches = uniqueBy(
    returned.filter((a) => sameAddress(a, address)),
    (a) => a.propid,
  );

  const parcelResponses: CachedResponse[] = [];
  const hits: ParcelHit[] = [];
  for (const match of matches) {
    const { lat, lng } = point(match);
    const url = parcelUrl(lng, lat);
    const response = await http.get(ADAPTER_ID, url, `parcel ${lng.toFixed(5)} ${lat.toFixed(5)}`);
    const parsed = ParcelResponseSchema.parse(parseArcgisJson(response));
    const wkid = parsed.spatialReference?.latestWkid ?? parsed.spatialReference?.wkid;
    parcelResponses.push(response);
    for (const feature of parsed.features) {
      hits.push({ parcel: feature.attributes, rings: toLngLatRings(feature.geometry?.rings ?? [], wkid), response });
    }
  }
  return {
    address,
    geocodeResponse,
    returned,
    matches,
    parcelResponses,
    parcels: uniqueBy(hits, (h) => h.parcel.lotidstring),
  };
}

function toLngLatRings(rings: number[][][], wkid: number | undefined): Rings {
  const mercator = wkid === 3857 || wkid === 102100;
  return rings.map((ring) =>
    ring.map((p) => (mercator ? webMercatorToLngLat(p[0]!, p[1]!) : ([p[0]!, p[1]!] as [number, number]))),
  );
}

/**
 * The NSW property ids (Valuer General propid) of the address, from the same cached
 * geocoder request as the address adapter. A strata address has one per strata building.
 */
export async function fetchPropids(http: HttpCache, property: Property): Promise<{ propids: number[]; response: CachedResponse }> {
  const found = await lookup(http, property);
  return { propids: found.matches.map((m) => m.propid), response: found.geocodeResponse };
}

/** The property's own land, as the cadastre has it: for a strata unit, the strata plans' footprint. */
export interface Lot {
  /** The first matching address point. */
  point: LngLat;
  /** All parcels' rings together (a multi-part polygon for two strata plans). */
  rings: Rings;
  centroid: LngLat;
  lotIds: string[];
  strata: boolean;
  /** The parcel responses the geometry came from, to cite. */
  responses: CachedResponse[];
}

/**
 * The lot polygon(s) under the property's address points, from the same (cached)
 * requests as the address adapter. Null when the address or its parcel is not found.
 * For a strata unit this is the strata plan's footprint, not the unit.
 */
export async function fetchLot(http: HttpCache, property: Property): Promise<Lot | null> {
  const found = await lookup(http, property);
  const first = found.matches[0];
  if (!first) return null;
  const strataPlans = found.parcels.filter((p) => isStrataPlanParcel(p.parcel));
  // A house: the one lot under the point. Several lots: all of them (the property spans them).
  const parcels = strataPlans.length > 0 ? strataPlans : found.parcels;
  const rings = parcels.flatMap((p) => p.rings);
  if (rings.length === 0) return null;
  return {
    point: point(first),
    rings,
    centroid: ringsCentroid(rings),
    lotIds: parcels.map((p) => p.parcel.lotidstring),
    strata: strataPlans.length > 0,
    responses: uniqueBy(parcels.map((p) => p.response), (r) => r.url),
  };
}

// ------------------------------------------------------------------ adapter

export interface AddressPropertyUpdate {
  lat: number | null;
  lng: number | null;
  lot_plan: string | null;
  type: PropertyType;
}

export function createNswAddressAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [NSW_SPATIAL_SOURCE],
    produces: {
      "address.formatted": NSW_SPATIAL_SOURCE.id,
      "address.geocode": NSW_SPATIAL_SOURCE.id,
      "address.propid": NSW_SPATIAL_SOURCE.id,
      "parcel.lot_plan": NSW_SPATIAL_SOURCE.id,
    },
    fetch: (property) => fetchAddressFacts(http, property),
  };
}

async function fetchAddressFacts(http: HttpCache, property: Property): Promise<Fact[]> {
  const { address, geocodeResponse, returned, matches, parcelResponses, parcels } = await lookup(http, property);
  const fact = factMaker(property.id, NSW_SPATIAL_SOURCE.id);

  if (matches.length === 0) {
    const shown = returned.map((a) => a.shortAddressString).join("; ") || "nothing";
    const note = `The geocoder has no address matching "${property.address}" (it returned: ${shown}).`;
    return (["address.geocode", "address.propid", "parcel.lot_plan"] as const).map((key) =>
      fact.unknown(key, [cite(geocodeResponse)], note),
    );
  }

  const facts: Fact[] = [];
  const first = matches[0]!;
  const many = matches.length > 1;
  const spread = many ? maxDistanceMetres(matches.map(point)) : 0;
  const buildingNote = address.unit
    ? `The geocoder has no unit numbers: this is the building's address, not unit ${address.unit}'s.`
    : null;

  facts.push(
    fact.value(
      "address.formatted",
      formatGeocoded(first),
      [cite(geocodeResponse, "shortAddressString", first.shortAddressString)],
      { note: buildingNote },
    ),
    fact.value(
      "address.geocode",
      { ...point(first), crs: first.addressPoint.coordRefSys },
      [cite(geocodeResponse, "centreY", first.addressPoint.centreY)],
      {
        confidence: many ? "medium" : "high",
        note: many
          ? `${matches.length} address records match; their points are up to ${Math.round(spread)} m apart. This is the first record's point.`
          : null,
      },
    ),
    fact.value(
      "address.propid",
      many ? matches.map((a) => a.propid) : first.propid,
      matches.map((a) => cite(geocodeResponse, "propid", a.propid)),
      {
        confidence: many ? "medium" : "high",
        note: many
          ? `The address has ${matches.length} NSW property ids${address.unit ? `; which one holds unit ${address.unit} is not known from the geocoder` : ""}.`
          : null,
      },
    ),
  );
  if (first.council) {
    facts.push(fact.value("address.lga", first.council, [cite(geocodeResponse, "council", first.council)]));
  }
  if (first.postCode != null) {
    facts.push(
      fact.value("address.postcode", String(first.postCode), [cite(geocodeResponse, "postCode", first.postCode)]),
    );
  }

  const triedParcels = parcelResponses.map((r) => cite(r));
  const strataPlans = parcels.filter((p) => isStrataPlanParcel(p.parcel));

  if (strataPlans.length > 0) {
    // A strata unit's lot is a 3D lot of the strata plan; the parcel layer holds only
    // the plan's footprint (its common property), with no lot number.
    const labels = strataPlans.map((p) => p.parcel.planlabel);
    const lotIds = strataPlans.map((p) => p.parcel.lotidstring).join(", ");
    facts.push(
      fact.unknown(
        "parcel.lot_plan",
        strataPlans.map((p) => cite(p.response, "lotidstring", p.parcel.lotidstring)),
        `The parcel layer returns the strata plan's footprint (${lotIds}), not ${address.unit ? `unit ${address.unit}'s` : "the unit's"} own lot. Take the lot from the title or NSW Strata search.`,
      ),
      fact.value(
        "strata.plan_number",
        labels.length === 1 ? labels[0]! : labels,
        strataPlans.map((p) => cite(p.response, "planlabel", p.parcel.planlabel)),
        {
          confidence: labels.length === 1 ? "high" : "medium",
          note:
            labels.length === 1
              ? null
              : `The address spans ${labels.length} strata plans (${labels.join(", ")})${address.unit ? `; which one holds unit ${address.unit} is not known from this layer` : ""}.`,
        },
      ),
    );
  } else if (parcels.length === 0) {
    facts.push(fact.unknown("parcel.lot_plan", triedParcels, "The parcel layer has no lot at the address point."));
  } else if (parcels.length === 1) {
    const { parcel, response } = parcels[0]!;
    facts.push(
      fact.value("parcel.lot_plan", parcel.lotidstring, [cite(response, "lotidstring", parcel.lotidstring)]),
    );
    if (parcel.planlotarea != null && parcel.planlotareaunits === "Meters") {
      facts.push(
        fact.value("land.area", parcel.planlotarea, [cite(response, "planlotarea", parcel.planlotarea)], {
          unit: "m2",
          note: "Lot area as recorded on the plan (planlotarea).",
        }),
      );
    }
  } else {
    facts.push(
      fact.value(
        "parcel.lot_plan",
        parcels.map((p) => p.parcel.lotidstring),
        parcels.map((p) => cite(p.response, "lotidstring", p.parcel.lotidstring)),
        {
          confidence: "low",
          note: `The address points fall on ${parcels.length} lots; which ones the property covers is not known from this layer.`,
        },
      ),
    );
  }

  return facts;
}

/** What `ba property add` stores on the property row, derived from the adapter's facts. */
export function propertyUpdateFromFacts(address: ParsedAddress, facts: readonly Fact[]): AddressPropertyUpdate {
  const byKey = new Map(facts.map((f) => [f.key, f]));
  const geocode = byKey.get("address.geocode")?.value as { lat: number; lng: number } | null | undefined;
  const lotPlan = byKey.get("parcel.lot_plan")?.value;
  const isStrata = address.unit !== null || byKey.get("strata.plan_number") !== undefined;
  return {
    lat: geocode?.lat ?? null,
    lng: geocode?.lng ?? null,
    lot_plan: typeof lotPlan === "string" ? lotPlan : null,
    type: isStrata ? "strata" : "house",
  };
}

// ------------------------------------------------------------------ helpers

function sameAddress(record: GeocoderAddress, address: ParsedAddress): boolean {
  const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return (
    norm(record.houseNumberString) === norm(address.houseNumber) &&
    norm(record.roadName) === norm(address.roadName) &&
    norm(record.suburbName) === norm(address.suburb) &&
    (address.roadType === "" || norm(record.roadType) === norm(address.roadType))
  );
}

function formatGeocoded(a: GeocoderAddress): string {
  const road = [a.roadName, a.roadType].filter(Boolean).join(" ");
  const locality = ["NSW", a.postCode].filter((x) => x != null).join(" ");
  return `${a.houseNumberString} ${road}, ${a.suburbName} ${locality}`;
}

function point(a: GeocoderAddress): LngLat {
  return { lat: a.addressPoint.centreY, lng: a.addressPoint.centreX };
}

function isStrataPlanParcel(parcel: Parcel): boolean {
  return parcel.planlabel.startsWith("SP");
}

function maxDistanceMetres(points: LngLat[]): number {
  let max = 0;
  for (const a of points) for (const b of points) max = Math.max(max, haversineMetres(a, b));
  return max;
}
