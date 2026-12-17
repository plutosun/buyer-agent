import { z } from "zod";
import type { Fact, Property, Source } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import {
  arcgisUrl,
  parseCount,
  parseFeatures,
  pointGeometry,
  polygonGeometry,
  ringsOf,
  sqlString,
  withinMetres,
} from "./arcgis.ts";
import { cite, factMaker, round, type Cite } from "./facts-helper.ts";
import { distanceBetweenRingsMetres, type LngLat, type Rings } from "./geo.ts";
import { fetchLot } from "./nsw-address.ts";

/**
 * Planning controls from the NSW Planning Portal's Principal Planning Layers: the LEP
 * that applies, zoning, floor space ratio, height of buildings, minimum lot size and
 * heritage, each read at the address point; plus heritage items and conservation
 * areas within 100 m of the lot.
 *
 * Layer ids and fields were read from the MapServer's JSON on 2026-12-18:
 * 1 Local Environmental Plan, 4 Floor Space Ratio (FSR), 7 Height of Building
 * (MAX_B_H, UNITS), 8 Heritage (LAY_CLASS, H_ID, H_NAME, SIG), 11 Land Zoning
 * (SYM_CODE, LAY_CLASS), 14 Minimum Lot Size (LOT_SIZE, UNITS). Each has EPI_NAME.
 *
 * "No control here" is only stated where the layer demonstrably has the LEP's map:
 * when the point hits nothing, the layer is asked how many features it holds for the
 * same LEP. None means the layer has no data for that LEP, so the fact is unknown.
 */

export const PLAN_BASE = "https://mapprod3.environment.nsw.gov.au/arcgis/rest/services";
export const PRINCIPAL_LAYERS = `${PLAN_BASE}/Planning/Principal_Planning_Layers/MapServer`;

export const NSW_PLANNING_SOURCE: Source = {
  id: "nsw-planning-spatial",
  name: "NSW Planning Portal spatial services (Principal Planning Layers, Hazard, Protection, SEPP Resilience and Hazards)",
  kind: "api",
  url: PLAN_BASE,
  licence_note:
    "Public NSW Department of Planning map services, no key. Data published under CC BY 4.0 (design 6.3); terms not re-read for WP1a.",
  tier: "official",
};

const ADAPTER_ID = "planning";

const PLANNING_KEYS = [
  "planning.epi",
  "planning.zone",
  "planning.fsr",
  "planning.height_m",
  "planning.min_lot_size_m2",
  "planning.heritage_item",
  "planning.heritage_conservation_area",
  "planning.heritage_nearby",
] as const;
const NS = "planning";

// ------------------------------------------------------------------ the LEP at a point

const LepSchema = z.looseObject({ EPI_NAME: z.string(), LGA_NAME: z.string().nullish() });

export interface Lep {
  epiName: string;
  lgaName: string | null;
  /** The LEP's land, generalised to about 50 m: enough to tell whether something lies in the same LGA. */
  rings: Rings;
  response: CachedResponse;
}

/** The LEP that applies at a point (layer 1), with its outline; null when none. Shared with the hazard adapter. */
export async function fetchLep(http: HttpCache, point: LngLat): Promise<{ lep: Lep | null; response: CachedResponse }> {
  const url = arcgisUrl(`${PRINCIPAL_LAYERS}/1`, "query", {
    ...pointGeometry(point),
    spatialRel: "esriSpatialRelIntersects",
    outFields: "EPI_NAME,LGA_NAME",
    returnGeometry: true,
    maxAllowableOffset: 0.0005,
    geometryPrecision: 5,
    outSR: 4326,
  });
  const response = await http.get(NS, url, `lep ${point.lng.toFixed(5)} ${point.lat.toFixed(5)}`);
  const feature = parseFeatures(response, LepSchema).features[0];
  if (!feature) return { lep: null, response };
  return {
    lep: {
      epiName: feature.attributes.EPI_NAME,
      lgaName: feature.attributes.LGA_NAME ?? null,
      rings: ringsOf(feature.geometry),
      response,
    },
    response,
  };
}

/** How many features a layer holds for an EPI (optionally within a distance of a point). */
export async function countForEpi(
  http: HttpCache,
  layerUrl: string,
  epiName: string,
  label: string,
  options: { near?: { point: LngLat; metres: number }; namespace?: string } = {},
): Promise<{ count: number; response: CachedResponse }> {
  const { near, namespace = NS } = options;
  const url = arcgisUrl(layerUrl, "query", {
    where: `EPI_NAME=${sqlString(epiName)}`,
    ...(near ? { ...pointGeometry(near.point), ...withinMetres(near.metres) } : {}),
    returnCountOnly: true,
  });
  const response = await http.get(namespace, url, label);
  return { count: parseCount(response), response };
}

// ------------------------------------------------------------------ adapter

export function createPlanningAdapter(http: HttpCache): Adapter {
  const s = NSW_PLANNING_SOURCE.id;
  return {
    id: ADAPTER_ID,
    sources: [NSW_PLANNING_SOURCE],
    produces: Object.fromEntries(PLANNING_KEYS.map((key) => [key, s])),
    fetch: (property, context) => fetchPlanningFacts(http, property, context),
  };
}

const ZoneSchema = z.looseObject({ EPI_NAME: z.string(), SYM_CODE: z.string().nullish(), LAY_CLASS: z.string().nullish() });
const FsrSchema = z.looseObject({ EPI_NAME: z.string(), FSR: z.number().nullish() });
const HeightSchema = z.looseObject({ EPI_NAME: z.string(), MAX_B_H: z.number().nullish(), UNITS: z.string().nullish() });
const LotSizeSchema = z.looseObject({ EPI_NAME: z.string(), LOT_SIZE: z.number().nullish(), UNITS: z.string().nullish() });
const HeritageSchema = z.looseObject({
  EPI_NAME: z.string(),
  LAY_CLASS: z.string().nullish(),
  H_ID: z.string().nullish(),
  H_NAME: z.string().nullish(),
  SIG: z.string().nullish(),
});
type Heritage = z.infer<typeof HeritageSchema>;

const HERITAGE_RADIUS_M = 100;
/** Asked of the server with a margin: its buffer may not be geodesic. Distances are then measured here. */
const HERITAGE_QUERY_M = 150;

async function fetchPlanningFacts(http: HttpCache, property: Property, _context?: AdapterContext): Promise<Fact[]> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const point: LngLat = { lat: property.lat, lng: property.lng };
  const fact = factMaker(property.id, NSW_PLANNING_SOURCE.id);
  const facts: Fact[] = [];

  const { lep, response: lepResponse } = await fetchLep(http, point);
  if (!lep) {
    const note = "The LEP layer has no plan at the address point, so no LEP control can be read.";
    return PLANNING_KEYS.map((key) => fact.unknown(key, [cite(lepResponse)], note));
  }
  facts.push(fact.value("planning.epi", lep.epiName, [cite(lep.response, "EPI_NAME", lep.epiName)]));

  const atPoint = async <S extends z.ZodType>(layer: number, schema: S, outFields: string) => {
    const url = arcgisUrl(`${PRINCIPAL_LAYERS}/${layer}`, "query", {
      ...pointGeometry(point),
      spatialRel: "esriSpatialRelIntersects",
      outFields,
      returnGeometry: false,
    });
    const response = await http.get(NS, url, `layer ${layer} ${point.lng.toFixed(5)} ${point.lat.toFixed(5)}`);
    // Only the LEP that applies at the point counts (a SEPP or an old plan may overlap).
    const features = parseFeatures(response, schema).features.filter(
      (f) => (f.attributes as { EPI_NAME: string }).EPI_NAME === lep.epiName,
    );
    return { response, features: features.map((f) => f.attributes as z.infer<S>) };
  };

  /** No feature at the point: "none" if the layer holds this LEP's map, else unknown. */
  const noHit = async (layer: number, what: string, response: CachedResponse) => {
    const { count, response: countResponse } = await countForEpi(
      http,
      `${PRINCIPAL_LAYERS}/${layer}`,
      lep.epiName,
      `count layer ${layer} ${lep.epiName}`,
    );
    const cites: Cite[] = [cite(response), cite(countResponse, "count", count)];
    return count > 0
      ? {
          covered: true as const,
          cites,
          note: `The ${lep.epiName} ${what} map shows nothing at the address point; the layer holds ${count} ${what} features for this LEP, so it has the map.`,
        }
      : {
          covered: false as const,
          cites,
          note: `The ${what} layer has no data for ${lep.epiName}, so whether a control applies is not known from it. Check the LEP maps on the NSW legislation site.`,
        };
  };

  // Zoning
  const zone = await atPoint(11, ZoneSchema, "EPI_NAME,SYM_CODE,LAY_CLASS");
  const z0 = zone.features[0];
  if (z0?.SYM_CODE) {
    facts.push(
      fact.value(
        "planning.zone",
        { code: z0.SYM_CODE, name: z0.LAY_CLASS ?? null },
        [cite(zone.response, "SYM_CODE", z0.SYM_CODE), cite(zone.response, "LAY_CLASS", z0.LAY_CLASS)],
        zone.features.length > 1 ? { confidence: "medium", note: `The point touches ${zone.features.length} zones; this is the first.` } : {},
      ),
    );
  } else {
    const miss = await noHit(11, "land zoning", zone.response);
    facts.push(fact.unknown("planning.zone", miss.cites, miss.note));
  }

  // FSR, height, minimum lot size: a number, or "none" where the LEP's map sets none here.
  const numeric = [
    { key: "planning.fsr", layer: 4, schema: FsrSchema, fields: "EPI_NAME,FSR", what: "floor space ratio", field: "FSR", unit: ":1" },
    { key: "planning.height_m", layer: 7, schema: HeightSchema, fields: "EPI_NAME,MAX_B_H,UNITS", what: "height of buildings", field: "MAX_B_H", unit: "m" },
    { key: "planning.min_lot_size_m2", layer: 14, schema: LotSizeSchema, fields: "EPI_NAME,LOT_SIZE,UNITS", what: "minimum lot size", field: "LOT_SIZE", unit: "m2" },
  ] as const;
  for (const spec of numeric) {
    const hit = await atPoint(spec.layer, spec.schema, spec.fields);
    const attrs = hit.features[0] as Record<string, unknown> | undefined;
    const value = attrs?.[spec.field];
    const units = typeof attrs?.UNITS === "string" ? attrs.UNITS : null;
    if (typeof value === "number") {
      const unitOk =
        spec.unit === ":1" || (spec.unit === "m" && (units === null || units === "m")) || (spec.unit === "m2" && (units === null || /m²|m2|square/i.test(units)));
      if (!unitOk) {
        facts.push(
          fact.unknown(spec.key, [cite(hit.response, spec.field, value)], `The ${spec.what} is given in "${units}", which this adapter does not convert.`),
        );
        continue;
      }
      facts.push(fact.value(spec.key, value, [cite(hit.response, spec.field, value)], { unit: spec.unit }));
    } else {
      const miss = await noHit(spec.layer, spec.what, hit.response);
      facts.push(miss.covered ? fact.value(spec.key, "none", miss.cites, { note: miss.note }) : fact.unknown(spec.key, miss.cites, miss.note));
    }
  }

  // Heritage at the point: the property is (in) an item or a conservation area.
  const heritage = await atPoint(8, HeritageSchema, "EPI_NAME,LAY_CLASS,H_ID,H_NAME,SIG");
  const items = heritage.features.filter((h) => isItem(h));
  const areas = heritage.features.filter((h) => isArea(h));
  const heritageMiss = items.length === 0 || areas.length === 0 ? await noHit(8, "heritage", heritage.response) : null;
  if (items.length > 0) {
    facts.push(
      fact.value(
        "planning.heritage_item",
        { status: "listed", items: items.map(describeHeritage) },
        items.map((h) => cite(heritage.response, "H_NAME", h.H_NAME)),
      ),
    );
  } else if (heritageMiss?.covered) {
    facts.push(fact.value("planning.heritage_item", { status: "none" }, heritageMiss.cites, { note: heritageMiss.note }));
  } else {
    facts.push(fact.unknown("planning.heritage_item", heritageMiss!.cites, heritageMiss!.note));
  }
  if (areas.length > 0) {
    facts.push(
      fact.value(
        "planning.heritage_conservation_area",
        { status: "in_area", areas: areas.map((h) => h.H_NAME ?? h.LAY_CLASS ?? "unnamed") },
        areas.map((h) => cite(heritage.response, "H_NAME", h.H_NAME)),
      ),
    );
  } else if (heritageMiss?.covered) {
    facts.push(fact.value("planning.heritage_conservation_area", { status: "none" }, heritageMiss.cites, { note: heritageMiss.note }));
  } else {
    facts.push(fact.unknown("planning.heritage_conservation_area", heritageMiss!.cites, heritageMiss!.note));
  }

  // Heritage within 100 m of the lot (of the address point if the lot is not found).
  const lot = await fetchLot(http, property);
  const from: Rings = lot ? lot.rings : [[[point.lng, point.lat]]];
  const nearUrl = arcgisUrl(`${PRINCIPAL_LAYERS}/8`, "query", {
    ...(lot ? polygonGeometry(lot.rings) : pointGeometry(point)),
    ...withinMetres(HERITAGE_QUERY_M),
    spatialRel: "esriSpatialRelIntersects",
    outFields: "EPI_NAME,LAY_CLASS,H_ID,H_NAME,SIG",
    returnGeometry: true,
    outSR: 4326,
  });
  const nearResponse = await http.get(NS, nearUrl, `heritage near ${property.slug}`);
  const near = parseFeatures(nearResponse, HeritageSchema)
    .features.map((f) => ({ h: f.attributes, distance: distanceBetweenRingsMetres(from, ringsOf(f.geometry), point) }))
    .filter((x) => x.distance <= HERITAGE_RADIUS_M)
    .sort((a, b) => a.distance - b.distance);
  const coveredNear = near.length > 0 || heritageMiss?.covered !== false;
  const nearNote = `Measured from the ${lot ? (lot.strata ? "strata plan footprint" : "lot boundary") : "address point"}; 0 m means the heritage land touches or overlaps it.`;
  if (coveredNear) {
    facts.push(
      fact.value(
        "planning.heritage_nearby",
        {
          within_m: HERITAGE_RADIUS_M,
          items: near.map(({ h, distance }) => ({ ...describeHeritage(h), distance_m: round(distance) })),
        },
        near.length > 0 ? near.map(({ h }) => cite(nearResponse, "H_NAME", h.H_NAME)) : [cite(nearResponse), ...(heritageMiss?.cites.slice(1) ?? [])],
        { note: near.length > 0 ? nearNote : `No heritage item or conservation area within ${HERITAGE_RADIUS_M} m. ${nearNote}` },
      ),
    );
  } else {
    facts.push(fact.unknown("planning.heritage_nearby", [cite(nearResponse), ...heritageMiss!.cites], heritageMiss!.note));
  }
  return facts;
}

function isItem(h: Heritage): boolean {
  return /^item/i.test(h.LAY_CLASS ?? "");
}

function isArea(h: Heritage): boolean {
  return /conservation area/i.test(h.LAY_CLASS ?? "");
}

function describeHeritage(h: Heritage) {
  return { id: h.H_ID ?? null, name: h.H_NAME ?? null, class: h.LAY_CLASS ?? null, significance: h.SIG ?? null };
}
