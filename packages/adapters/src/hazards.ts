import { z } from "zod";
import type { Fact, FactKey, Property } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import {
  arcgisUrl,
  multipointGeometry,
  parseCount,
  parseFeatures,
  pointGeometry,
  polygonGeometry,
  ringsOf,
  withinMetres,
  type Params,
} from "./arcgis.ts";
import { cite, factMaker, type Cite } from "./facts-helper.ts";
import { pointInRings, samplePointsInRings, type LngLat } from "./geo.ts";
import { fetchLot, type Lot } from "./nsw-address.ts";
import { NSW_PLANNING_SOURCE, PLAN_BASE, countForEpi, fetchLep, type Lep } from "./planning.ts";

/**
 * Hazard overlays: bushfire prone land, flood planning, acid sulfate soils, aircraft
 * noise (ANEF) and the coastal zone.
 *
 * A wrong "no flood risk" is the worst error this package can make, so every layer has
 * a coverage test, and a hazard is "none" only when the test shows the layer holds the
 * map for the property's area. Otherwise the fact is unknown, with the reason.
 *
 * Coverage tests (layers and fields read from the MapServers' JSON on 2026-12-18):
 *
 * - Flood planning (Planning/Hazard layer 1, per EPI): the property's LEP must have
 *   flood planning features in the layer within 2 km of the property. Flood maps are
 *   sometimes made for one precinct, so features elsewhere in the LGA do not show the
 *   map reaches this street. Many LEPs map no flood land at all (the flood planning
 *   area is then set by council flood studies and shown on the s10.7 certificate).
 * - Acid sulfate soils (Planning/Protection layer 1, per EPI) and aircraft noise
 *   (Planning/Protection layer 2, per EPI): the property's LEP must have features in the
 *   layer. Both are LGA-wide map series (ASS classes 1-5; ANEF contours for the airports
 *   the LEP maps), so a lot outside them is outside the map's classes.
 * - Bushfire prone land (ePlanning/Planning_Portal_Hazard layer 229, council-certified
 *   maps, no EPI or LGA field): the layer must hold features within 3 km of the property
 *   that lie inside the same LEP (council) area, from layer 1 of the planning layers. A
 *   loaded neighbouring council's map does not count.
 * - Coastal zone (SEPP (Resilience and Hazards) 2021, Land Application Map layer 1,
 *   which carries every coastal management area map): the SEPP is one statewide map
 *   whose four areas together are the coastal zone, so finding its coastal map features
 *   within 20 km shows the map is loaded for this stretch of coast. The Coastal
 *   Vulnerability Area has no map yet, which the note says.
 *
 * When the lot intersects a mapped area, points spread across the lot at least 2 m in
 * from its boundary tell "affected" (some of the lot is inside) from "edge" (only the
 * boundary touches: often a mapping offset).
 */

const ADAPTER_ID = "hazards";
const NS = "hazards";

export const HAZARD_LAYERS = {
  flood: `${PLAN_BASE}/Planning/Hazard/MapServer/1`,
  acidSulfate: `${PLAN_BASE}/Planning/Protection/MapServer/1`,
  aircraftNoise: `${PLAN_BASE}/Planning/Protection/MapServer/2`,
  bushfire: `${PLAN_BASE}/ePlanning/Planning_Portal_Hazard/MapServer/229`,
  coastal: `${PLAN_BASE}/Planning/SEPP_Resilience_and_Hazards_2021/MapServer/1`,
} as const;

const FLOOD_NEAR_M = 2000;
const BUSHFIRE_NEAR_M = 3000;
const COASTAL_NEAR_M = 20_000;
const INTERIOR_INSET_M = 2;

const COASTAL_WHERE = "MAP_NAME LIKE '%Coastal%'";

export type HazardStatus = "affected" | "edge" | "none";
export interface HazardValue {
  status: HazardStatus;
  categories?: string[];
}

interface Coverage {
  covered: boolean;
  cites: Cite[];
  note: string;
}

interface Spec {
  id: string;
  key: FactKey;
  what: string;
  layerUrl: string;
  outFields: string;
  where?: string;
  /** The category of one mapped feature, as stored ("Class 5", "Vegetation Buffer", ...). */
  category: (attributes: Record<string, unknown>) => { field: string; raw: string | number; label: string } | null;
  coverage: (input: CoverageInput) => Promise<Coverage>;
  caveat: string;
}

interface CoverageInput {
  http: HttpCache;
  property: Property;
  point: LngLat;
  lep: Lep | null;
  lepResponse: CachedResponse;
}

const AttributesSchema = z.record(z.string(), z.unknown());

const CERTIFICATE = "The s10.7 planning certificate from the council is the legal statement.";

/** An EPI-based layer is covered when the property's LEP has features in it (optionally near the property). */
function epiCoverage(layerUrl: string, what: string, nearMetres?: number) {
  return async ({ http, property, point, lep, lepResponse }: CoverageInput): Promise<Coverage> => {
    if (!lep) {
      return { covered: false, cites: [cite(lepResponse)], note: `No LEP applies at the address point, so the ${what} map's coverage cannot be shown.` };
    }
    if (nearMetres !== undefined) {
      const near = await countForEpi(http, layerUrl, lep.epiName, `${what} near ${property.slug}`, {
        near: { point, metres: nearMetres },
        namespace: NS,
      });
      if (near.count > 0) {
        return {
          covered: true,
          cites: [cite(near.response, "count", near.count)],
          note: `Not on the ${lep.epiName} ${what} map; the map has ${near.count} mapped area(s) within ${nearMetres / 1000} km, so it covers this area. ${CERTIFICATE}`,
        };
      }
    }
    const all = await countForEpi(http, layerUrl, lep.epiName, `${what} count ${lep.epiName}`, { namespace: NS });
    if (all.count === 0) {
      return {
        covered: false,
        cites: [cite(all.response, "count", 0)],
        note: `The ${what} layer has no map for ${lep.epiName}, so it cannot show whether the lot is affected. ${CERTIFICATE}`,
      };
    }
    if (nearMetres !== undefined) {
      return {
        covered: false,
        cites: [cite(all.response, "count", all.count)],
        note: `${lep.epiName} has a ${what} map (${all.count} areas), but none within ${nearMetres / 1000} km of the property, so it may not have been studied here. ${CERTIFICATE}`,
      };
    }
    return {
      covered: true,
      cites: [cite(all.response, "count", all.count)],
      note: `Not on the ${lep.epiName} ${what} map; the layer holds ${all.count} ${what} areas for this LEP, so it has the map. ${CERTIFICATE}`,
    };
  };
}

const BushfireNearSchema = z.looseObject({ OBJECTID: z.number() });

async function bushfireCoverage({ http, property, point, lep, lepResponse }: CoverageInput): Promise<Coverage> {
  if (!lep) {
    return { covered: false, cites: [cite(lepResponse)], note: "No LEP (council area) found at the address point, so the bushfire map's coverage cannot be shown." };
  }
  const url = arcgisUrl(HAZARD_LAYERS.bushfire, "query", {
    ...pointGeometry(point),
    ...withinMetres(BUSHFIRE_NEAR_M),
    spatialRel: "esriSpatialRelIntersects",
    outFields: "OBJECTID",
    returnGeometry: true,
    maxAllowableOffset: 0.002,
    geometryPrecision: 4,
    outSR: 4326,
  });
  const response = await http.get(NS, url, `bushfire near ${property.slug}`);
  const features = parseFeatures(response, BushfireNearSchema).features;
  const inside = features.find((f) => ringsOf(f.geometry).some((ring) => ring.some((p) => pointInRings(p, lep.rings))));
  if (inside) {
    return {
      covered: true,
      cites: [cite(response, "OBJECTID", inside.attributes.OBJECTID), cite(lep.response, "EPI_NAME", lep.epiName)],
      note: `Not bushfire prone land. The certified bushfire map is loaded here: the layer has ${features.length} mapped area(s) within ${BUSHFIRE_NEAR_M / 1000} km, at least one inside the ${lep.lgaName ?? lep.epiName} area. ${CERTIFICATE}`,
    };
  }
  return {
    covered: false,
    cites: [cite(response), cite(lep.response, "EPI_NAME", lep.epiName)],
    note: `The bushfire prone land layer has no mapped area within ${BUSHFIRE_NEAR_M / 1000} km inside the ${lep.lgaName ?? lep.epiName} area, so it cannot show that the council's map is loaded here. ${CERTIFICATE}`,
  };
}

async function coastalCoverage({ http, property, point }: CoverageInput): Promise<Coverage> {
  const url = arcgisUrl(HAZARD_LAYERS.coastal, "query", {
    where: COASTAL_WHERE,
    ...pointGeometry(point),
    ...withinMetres(COASTAL_NEAR_M),
    spatialRel: "esriSpatialRelIntersects",
    returnCountOnly: true,
  });
  const response = await http.get(NS, url, `coastal near ${property.slug}`);
  const count = parseCount(response);
  return count > 0
    ? {
        covered: true,
        cites: [cite(response, "count", count)],
        note: `Not in the coastal zone: the lot is on none of the SEPP (Resilience and Hazards) 2021 coastal management area maps, which have ${count} mapped areas within ${COASTAL_NEAR_M / 1000} km. The Coastal Vulnerability Area has no map yet.`,
      }
    : {
        covered: false,
        cites: [cite(response, "count", 0)],
        note: `No coastal management area is mapped within ${COASTAL_NEAR_M / 1000} km, so the layer cannot show where the coastal zone ends here (the property is probably inland of it).`,
      };
}

function text(attributes: Record<string, unknown>, field: string): string | null {
  const v = attributes[field];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

const SPECS: readonly Spec[] = [
  {
    id: "bushfire",
    key: "hazard.bushfire",
    what: "bushfire prone land",
    layerUrl: HAZARD_LAYERS.bushfire,
    outFields: "Category,d_Category",
    category: (a) => {
      const raw = text(a, "d_Category");
      return raw ? { field: "d_Category", raw, label: raw } : null;
    },
    coverage: bushfireCoverage,
    caveat: "Bushfire prone land: building work must meet Planning for Bush Fire Protection (a BAL assessment).",
  },
  {
    id: "flood",
    key: "hazard.flood",
    what: "flood planning",
    layerUrl: HAZARD_LAYERS.flood,
    outFields: "EPI_NAME,LAY_CLASS",
    category: (a) => {
      const raw = text(a, "LAY_CLASS");
      return raw ? { field: "LAY_CLASS", raw, label: raw } : null;
    },
    coverage: epiCoverage(HAZARD_LAYERS.flood, "flood planning", FLOOD_NEAR_M),
    caveat: "On the LEP's flood planning map: flood-related development controls apply.",
  },
  {
    id: "acid-sulfate",
    key: "hazard.acid_sulfate",
    what: "acid sulfate soils",
    layerUrl: HAZARD_LAYERS.acidSulfate,
    outFields: "EPI_NAME,LAY_CLASS",
    category: (a) => {
      const raw = text(a, "LAY_CLASS");
      return raw ? { field: "LAY_CLASS", raw, label: raw.trim() } : null;
    },
    coverage: epiCoverage(HAZARD_LAYERS.acidSulfate, "acid sulfate soils"),
    caveat: "Works below the depth the class names need an acid sulfate soils assessment.",
  },
  {
    id: "aircraft-noise",
    key: "hazard.aircraft_noise",
    what: "aircraft noise",
    layerUrl: HAZARD_LAYERS.aircraftNoise,
    outFields: "EPI_NAME,LAY_NAME,ANEF_CODE",
    category: (a) => {
      const raw = text(a, "ANEF_CODE");
      if (!raw) return null;
      return { field: "ANEF_CODE", raw, label: /^\d+$/.test(raw.trim()) ? `ANEF ${raw.trim()}` : raw.trim() };
    },
    coverage: epiCoverage(HAZARD_LAYERS.aircraftNoise, "aircraft noise"),
    caveat: "Inside an ANEF contour: noise insulation (AS 2021) may be required.",
  },
  {
    id: "coastal",
    key: "hazard.coastal",
    what: "coastal zone",
    layerUrl: HAZARD_LAYERS.coastal,
    outFields: "MAP_NAME,LAY_CLASS",
    where: COASTAL_WHERE,
    category: (a) => {
      const raw = text(a, "MAP_NAME");
      if (!raw) return null;
      return { field: "MAP_NAME", raw, label: raw.replace(/^SEPP \(Resilience and Hazards\) 2021 /, "").replace(/ Map$/, "") };
    },
    coverage: coastalCoverage,
    caveat: "In the coastal zone: the SEPP's coastal management controls apply.",
  },
];

export function createHazardsAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [NSW_PLANNING_SOURCE],
    produces: Object.fromEntries(SPECS.map((s) => [s.key, NSW_PLANNING_SOURCE.id])),
    fetch: (property, context) => fetchHazardFacts(http, property, context),
  };
}

async function fetchHazardFacts(http: HttpCache, property: Property, _context?: AdapterContext): Promise<Fact[]> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const point: LngLat = { lat: property.lat, lng: property.lng };
  const fact = factMaker(property.id, NSW_PLANNING_SOURCE.id);
  const { lep, response: lepResponse } = await fetchLep(http, point);
  const lot = await fetchLot(http, property);
  const interior = lot ? samplePointsInRings(lot.rings, 16, INTERIOR_INSET_M) : [];

  const facts: Fact[] = [];
  for (const spec of SPECS) {
    const query = (geometry: Params, label: string) =>
      http.get(
        NS,
        arcgisUrl(spec.layerUrl, "query", {
          ...(spec.where ? { where: spec.where } : {}),
          ...geometry,
          spatialRel: "esriSpatialRelIntersects",
          outFields: spec.outFields,
          returnGeometry: false,
        }),
        `${spec.id} ${label} ${property.slug}`,
      );
    const hits = (response: CachedResponse) =>
      parseFeatures(response, AttributesSchema)
        .features.map((f) => spec.category(f.attributes))
        .filter((c) => c !== null);

    const onLotResponse = await query(lot ? polygonGeometry(lot.rings) : pointGeometry(point), lot ? "lot" : "point");
    const onLot = hits(onLotResponse);
    if (onLot.length === 0) {
      const coverage = await spec.coverage({ http, property, point, lep, lepResponse });
      const cites = [cite(onLotResponse), ...coverage.cites];
      facts.push(
        coverage.covered
          ? fact.value(spec.key, { status: "none" } satisfies HazardValue, cites, { note: coverage.note })
          : fact.unknown(spec.key, cites, coverage.note),
      );
      continue;
    }

    // Mapped on the lot: is any of the lot's interior inside, or only its boundary?
    let status: HazardStatus = "affected";
    let found = onLot;
    let evidence = onLotResponse;
    if (lot && interior.length > 0) {
      const insideResponse = await query(multipointGeometry(interior), "interior");
      const inside = hits(insideResponse);
      if (inside.length > 0) {
        found = inside;
        evidence = insideResponse;
      } else {
        status = "edge";
      }
    }
    const categories = [...new Set(found.map((c) => c.label))].sort();
    const unique = found.filter((c, i) => found.findIndex((d) => d.raw === c.raw) === i);
    facts.push(
      fact.value(
        spec.key,
        { status, categories } satisfies HazardValue,
        unique.map((c) => cite(evidence, c.field, c.raw)),
        status === "affected"
          ? { note: `${describeWhere(lot)} ${spec.caveat} ${CERTIFICATE}` }
          : {
              confidence: "medium",
              note: `Only the lot's boundary touches the mapped ${spec.what} area: no point ${INTERIOR_INSET_M} m or more inside the lot is in it. Often a mapping offset; check the certificate. ${CERTIFICATE}`,
            },
      ),
    );
  }
  return facts;
}

function describeWhere(lot: Lot | null): string {
  if (!lot) return "The address point is inside the mapped area.";
  return lot.strata ? "Part of the strata plan's land is inside the mapped area." : "Part of the lot is inside the mapped area.";
}
