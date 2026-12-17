import { z } from "zod";
import {
  makeFact,
  parseAddress,
  unknownFact,
  type Confidence,
  type Fact,
  type FactKey,
  type ParsedAddress,
  type Property,
  type PropertyType,
  type Source,
} from "@ba/core";
import type { Adapter } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";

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
  name: "NSW Spatial Services: SIX Maps address geocoder and cadastre (Land Parcel and Property Theme)",
  kind: "api",
  url: "https://www.spatial.nsw.gov.au/",
  licence_note: "Public NSW government services, no key. Licence terms not yet checked.",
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
  features: z.array(z.looseObject({ attributes: ParcelSchema })),
});

/** ArcGIS reports errors as HTTP 200 with an error object. */
const ArcGisErrorSchema = z.looseObject({
  error: z.looseObject({ code: z.number(), message: z.string() }),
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
    source: NSW_SPATIAL_SOURCE,
    fetch: (property) => fetchAddressFacts(http, property),
  };
}

async function fetchAddressFacts(http: HttpCache, property: Property): Promise<Fact[]> {
  const address = parseAddress(property.address);
  const geocodeUrl = geocoderUrl(address);
  const geocodeResponse = await http.get(
    ADAPTER_ID,
    geocodeUrl,
    `geocode ${address.houseNumber} ${address.roadName} ${address.suburb}`,
  );
  const geocode = GeocoderResponseSchema.parse(JSON.parse(geocodeResponse.body));

  const fact = factMaker(property.id);
  const returned = geocode.addressResult.addresses ?? [];
  // The geocoder answers with the closest house number when the number does not
  // exist, so keep only the records that match what was asked.
  const matches = uniqueBy(
    returned.filter((a) => sameAddress(a, address)),
    (a) => a.propid,
  );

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
    facts.push(
      fact.value("address.lga", first.council, [cite(geocodeResponse, "council", first.council)]),
    );
  }
  if (first.postCode != null) {
    facts.push(
      fact.value("address.postcode", String(first.postCode), [cite(geocodeResponse, "postCode", first.postCode)]),
    );
  }

  // One parcel query per distinct address point.
  const parcelResults: { response: CachedResponse; parcels: Parcel[] }[] = [];
  for (const match of matches) {
    const { lat, lng } = point(match);
    const url = parcelUrl(lng, lat);
    const response = await http.get(ADAPTER_ID, url, `parcel ${lng.toFixed(5)} ${lat.toFixed(5)}`);
    const json: unknown = JSON.parse(response.body);
    const failure = ArcGisErrorSchema.safeParse(json);
    if (failure.success) {
      const { code, message } = failure.data.error;
      throw new Error(`Parcel layer error ${code}: ${message} (${url})`);
    }
    const parsed = ParcelResponseSchema.parse(json);
    parcelResults.push({ response, parcels: parsed.features.map((f) => f.attributes) });
  }
  const triedParcels = parcelResults.map((r) => cite(r.response));
  const parcels = uniqueBy(
    parcelResults.flatMap((r) => r.parcels.map((parcel) => ({ parcel, response: r.response }))),
    (p) => p.parcel.lotidstring,
  );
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
    facts.push(
      fact.unknown("parcel.lot_plan", triedParcels, "The parcel layer has no lot at the address point."),
    );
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

/** One response a fact rests on, and optionally the field to quote from it. */
interface Cite {
  response: CachedResponse;
  quote?: QuoteSpec;
}

interface QuoteSpec {
  field: string;
  value: string | number;
}

function cite(response: CachedResponse, field?: string, value?: string | number): Cite {
  return field !== undefined && value !== undefined ? { response, quote: { field, value } } : { response };
}

function factMaker(propertyId: string) {
  /** A fact is as old as the oldest response it rests on. */
  const common = (cites: readonly Cite[]) => ({
    property_id: propertyId,
    source_id: NSW_SPATIAL_SOURCE.id,
    captured_at: cites.map((c) => c.response.fetched_at).sort()[0]!,
    citations: uniqueBy(
      cites.map(({ response, quote }) => {
        const text = quote ? quoteFrom(response.body, quote) : undefined;
        return text ? { url: response.url, quote: text } : { url: response.url };
      }),
      (c) => `${c.url}\n${c.quote ?? ""}`,
    ),
  });
  return {
    value(
      key: FactKey,
      value: NonNullable<Fact["value"]>,
      cites: readonly Cite[],
      options: { unit?: string; confidence?: Confidence; note?: string | null } = {},
    ): Fact {
      return makeFact({
        ...common(cites),
        key,
        value,
        unit: options.unit ?? null,
        method: "api",
        confidence: options.confidence ?? "high",
        note: options.note ?? null,
      });
    },
    /** An unknown, citing every request that was tried. */
    unknown(key: FactKey, cites: readonly Cite[], note: string): Fact {
      return unknownFact({ ...common(cites), key, confidence: "low", note });
    },
  };
}

/**
 * The text `"field":value` exactly as it appears in the raw response, for the first
 * occurrence whose value equals the one used. Undefined if it cannot be found, so a
 * citation never carries a quote that is not in the source.
 */
function quoteFrom(body: string, { field, value }: QuoteSpec): string | undefined {
  if (typeof value === "string") {
    const text = `"${field}":${JSON.stringify(value)}`;
    return body.includes(text) ? text : undefined;
  }
  const pattern = new RegExp(`"${field}":(-?[0-9][0-9.eE+-]*)`, "g");
  for (const match of body.matchAll(pattern)) {
    if (Number(match[1]) === value) return match[0];
  }
  return undefined;
}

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

function point(a: GeocoderAddress): { lat: number; lng: number } {
  return { lat: a.addressPoint.centreY, lng: a.addressPoint.centreX };
}

function isStrataPlanParcel(parcel: Parcel): boolean {
  return parcel.planlabel.startsWith("SP");
}

function uniqueBy<T, K>(items: readonly T[], key: (item: T) => K): T[] {
  const seen = new Set<K>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function maxDistanceMetres(points: { lat: number; lng: number }[]): number {
  let max = 0;
  for (const a of points) for (const b of points) max = Math.max(max, haversineMetres(a, b));
  return max;
}

function haversineMetres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}
