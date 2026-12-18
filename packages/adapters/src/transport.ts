import { z } from "zod";
import type { Fact, Property } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { HttpCache } from "./cache.ts";
import { arcgisUrl, parseFeatures, pathsOf, pointGeometry, withinMetres } from "./arcgis.ts";
import { cite, factMaker, round, uniqueBy, type Cite } from "./facts-helper.ts";
import { distanceToLinesMetres, type LngLat } from "./geo.ts";
import { NSW_SPATIAL_SOURCE } from "./nsw-address.ts";
import { CORRIDOR_M, MAIN_ROADS, OSM_SOURCE, RAIL, STATION_RADIUS_M, distanceTo, fetchOsm, osmFailureNote, osmQuote, osmStamp, type OsmElement } from "./osm.ts";

/**
 * Transmission lines, main roads, railway lines and the nearest station.
 *
 * - High-voltage lines: Spatial Services' features of interest, layer 6
 *   ElectricityTransmissionLine (voltage coded 1-8, read from the layer's domain on
 *   2026-12-18), within 500 m. The topographic map holds the transmission network, not
 *   local distribution lines.
 * - Main roads (motorway, trunk, primary, secondary and their links) and railway lines
 *   within 200 m, and train or metro stations within 5 km, from OpenStreetMap (one
 *   Overpass query per property, shared with the places adapter). Distances are
 *   straight-line from the address point.
 */

export const FOI_URL = "https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Features_of_Interest_Category/MapServer";
const ADAPTER_ID = "transport";
const NS = "transport";
const LINE_RADIUS_M = 500;

const VOLTAGE: Record<number, string> = { 1: "19.1kV", 2: "22kV", 3: "33kV", 4: "66kV", 5: "132kV", 6: "220kV", 7: "330kV", 8: "500kV" };

const LineSchema = z.looseObject({ objectid: z.number(), voltage: z.number().nullish(), operationalstatus: z.number().nullish() });

export function createTransportAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [NSW_SPATIAL_SOURCE, OSM_SOURCE],
    produces: {
      "infrastructure.transmission_line_distance": NSW_SPATIAL_SOURCE.id,
      "transport.main_roads": OSM_SOURCE.id,
      "transport.rail_lines": OSM_SOURCE.id,
      "transport.nearest_station": OSM_SOURCE.id,
    },
    fetch: (property, context) => fetchTransportFacts(http, property, context),
  };
}

async function fetchTransportFacts(http: HttpCache, property: Property, _context?: AdapterContext): Promise<Fact[]> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const point: LngLat = { lat: property.lat, lng: property.lng };
  const facts: Fact[] = [await transmissionFact(http, property, point)];

  const osm = factMaker(property.id, OSM_SOURCE.id, new Date().toISOString());
  let result;
  try {
    result = await fetchOsm(http, property);
  } catch (error) {
    // The mirror is a third-party service: if it fails, say so on each key rather than failing the adapter.
    const note = osmFailureNote(error);
    for (const key of ["transport.main_roads", "transport.rail_lines", "transport.nearest_station"] as const) facts.push(osm.unknown(key, [], note));
    return facts;
  }
  const { response, elements } = result;
  const quote = (e: OsmElement): Cite => {
    const q = osmQuote(e);
    return cite(response, q.field, q.value);
  };
  const nearestFirst = (list: { e: OsmElement; d: number }[]) => list.sort((a, b) => a.d - b.d);

  const roads = nearestFirst(
    elements
      .filter((e) => e.type === "way" && e.geometry && new RegExp(`^(${MAIN_ROADS.join("|")})(_link)?$`).test(e.tags?.highway ?? ""))
      .map((e) => ({ e, d: distanceTo(point, e) }))
      .filter((x) => x.d <= CORRIDOR_M),
  );
  // One entry per road: OSM splits a road into many ways.
  // Unnamed pieces (roundabouts, carriageway splits) are grouped by class.
  const roadList = uniqueBy(roads, (r) => `${r.e.tags?.name ?? r.e.tags?.ref ?? "unnamed"} ${r.e.tags?.highway?.replace(/_link$/, "")}`);
  facts.push(
    osm.value(
      "transport.main_roads",
      { within_m: CORRIDOR_M, roads: roadList.map(({ e, d }) => ({ name: e.tags?.name ?? null, ref: e.tags?.ref ?? null, class: e.tags?.highway ?? null, distance_m: d })) },
      roadList.length > 0 ? roadList.map((r) => quote(r.e)) : [osmStamp(response)],
      { note: `Motorway, trunk, primary and secondary roads (and their ramps) within ${CORRIDOR_M} m of the address point, from OpenStreetMap.` },
    ),
  );

  const rail = nearestFirst(
    elements
      .filter((e) => e.type === "way" && e.geometry && (RAIL as readonly string[]).includes(e.tags?.railway ?? ""))
      .map((e) => ({ e, d: distanceTo(point, e) }))
      .filter((x) => x.d <= CORRIDOR_M),
  );
  const railList = uniqueBy(rail, (r) => `${r.e.tags?.name ?? "unnamed"} ${r.e.tags?.railway}`);
  facts.push(
    osm.value(
      "transport.rail_lines",
      { within_m: CORRIDOR_M, lines: railList.map(({ e, d }) => ({ name: e.tags?.name ?? null, kind: e.tags?.railway ?? null, distance_m: d })) },
      railList.length > 0 ? railList.map((r) => quote(r.e)) : [osmStamp(response)],
      { note: `Railway and light rail lines within ${CORRIDOR_M} m of the address point, from OpenStreetMap.` },
    ),
  );

  const stations = nearestFirst(
    elements
      .filter((e) => e.tags?.railway === "station" && !/^(light_rail|tram|monorail|funicular)$/.test(e.tags?.station ?? ""))
      .map((e) => ({ e, d: distanceTo(point, e) })),
  );
  const nearest = stations[0];
  facts.push(
    nearest
      ? osm.value(
          "transport.nearest_station",
          { name: nearest.e.tags?.name ?? null, kind: nearest.e.tags?.station === "subway" ? "metro" : "train", distance_m: nearest.d },
          [quote(nearest.e)],
          { note: "Nearest train or metro station by straight-line distance from the address point, from OpenStreetMap." },
        )
      : osm.unknown("transport.nearest_station", [osmStamp(response)], `No train or metro station is mapped within ${STATION_RADIUS_M / 1000} km.`),
  );
  return facts;
}

async function transmissionFact(http: HttpCache, property: Property, point: LngLat): Promise<Fact> {
  const url = arcgisUrl(`${FOI_URL}/6`, "query", {
    ...pointGeometry(point),
    ...withinMetres(LINE_RADIUS_M),
    spatialRel: "esriSpatialRelIntersects",
    outFields: "objectid,voltage,operationalstatus",
    returnGeometry: true,
    outSR: 4326,
  });
  const response = await http.get(NS, url, `transmission ${property.slug}`);
  const fact = factMaker(property.id, NSW_SPATIAL_SOURCE.id);
  const lines = parseFeatures(response, LineSchema)
    .features.filter((f) => f.attributes.operationalstatus !== 4 && f.attributes.operationalstatus !== 5 && f.attributes.operationalstatus !== 6)
    .map((f) => ({ a: f.attributes, d: round(distanceToLinesMetres(point, pathsOf(f.geometry))) }))
    .sort((x, y) => x.d - y.d);
  const nearest = lines[0];
  if (!nearest) {
    return fact.value("infrastructure.transmission_line_distance", "none", [cite(response)], {
      note: `No high-voltage transmission line on the topographic map within ${LINE_RADIUS_M} m.`,
    });
  }
  const voltage = VOLTAGE[nearest.a.voltage ?? 0] ?? "unknown voltage";
  return fact.value("infrastructure.transmission_line_distance", nearest.d, [cite(response, "objectid", nearest.a.objectid), cite(response, "voltage", nearest.a.voltage)], {
    unit: "m",
    note: `Nearest high-voltage line (${voltage}) from the address point; ${lines.length} line section(s) within ${LINE_RADIUS_M} m.`,
  });
}
