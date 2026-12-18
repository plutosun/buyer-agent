import { z } from "zod";
import type { Fact, Property } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { HttpCache } from "./cache.ts";
import { arcgisUrl, multipointGeometry, parseArcgisJson } from "./arcgis.ts";
import { cite, factMaker, round, type Cite } from "./facts-helper.ts";
import { compass, fitPlane, localProjector, samplePointsInRings, type LngLat } from "./geo.ts";
import { NSW_SPATIAL_SOURCE, fetchLot } from "./nsw-address.ts";

/**
 * Ground elevation, slope and aspect of the lot from Spatial Services' 5 m elevation
 * model (SIX NSW_5M_Elevation ImageServer, a statewide DEM in metres AHD from stereo
 * imagery). One getSamples request per property: the lot's centroid plus about 16 points
 * spread across the lot (from WP0's parcel geometry), bilinear interpolation. A plane
 * fitted through the samples gives the slope across the lot and the direction it falls.
 *
 * For a strata unit the lot is the strata plan's footprint, so the figures describe the
 * ground under the building.
 */

export const ELEVATION_URL = "https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_5M_Elevation/ImageServer";

const ADAPTER_ID = "terrain";
const NS = "terrain";
/** Below this slope the fall has no meaningful direction. */
const FLAT_PCT = 1;

const SamplesSchema = z.looseObject({
  samples: z.array(
    z.looseObject({
      locationId: z.number(),
      value: z.string(),
      attributes: z.looseObject({ Name: z.string().nullish() }).nullish(),
    }),
  ),
});

const TERRAIN_KEYS = ["terrain.elevation", "terrain.elevation_range", "terrain.slope_pct", "terrain.aspect"] as const;

export function createTerrainAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [NSW_SPATIAL_SOURCE],
    produces: Object.fromEntries(TERRAIN_KEYS.map((k) => [k, NSW_SPATIAL_SOURCE.id])),
    fetch: (property, context) => fetchTerrainFacts(http, property, context),
  };
}

async function fetchTerrainFacts(http: HttpCache, property: Property, _context?: AdapterContext): Promise<Fact[]> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const lot = await fetchLot(http, property);
  const centre: LngLat = lot ? lot.centroid : { lat: property.lat, lng: property.lng };
  const spread = lot ? samplePointsInRings(lot.rings, 16, 1) : [];
  const points = [centre, ...spread];

  const url = arcgisUrl(ELEVATION_URL, "getSamples", {
    ...multipointGeometry(points),
    returnFirstValueOnly: true,
    interpolation: "RSP_BilinearInterpolation",
    outFields: "Name",
  });
  // The service takes several seconds per point (15 s for two, measured 2026-12-18).
  const response = await http.get(NS, url, `samples ${property.slug}`, { timeoutMs: 180_000 });
  const parsed = SamplesSchema.parse(parseArcgisJson(response));
  const proj = localProjector(centre);
  const samples = parsed.samples
    .map((s) => ({ s, point: points[s.locationId], z: Number(s.value) }))
    .filter((x) => x.point !== undefined && Number.isFinite(x.z) && x.z > -100)
    .map(({ s, point, z }) => {
      const [x, y] = proj.toXY([point!.lng, point!.lat]);
      return { id: s.locationId, raw: s.value, x, y, z, dem: s.attributes?.Name ?? null };
    });

  const fact = factMaker(property.id, NSW_SPATIAL_SOURCE.id);
  const facts: Fact[] = [];
  const where = lot ? (lot.strata ? "the strata plan's footprint" : "the lot") : "the address point";
  const dem = samples.find((s) => s.dem)?.dem;
  const demNote = dem ? ` DEM tile ${dem}.` : "";

  const centreSample = samples.find((s) => s.id === 0);
  if (centreSample) {
    facts.push(
      fact.value("terrain.elevation", round(centreSample.z, 1), [cite(response, "value", centreSample.raw)], {
        unit: "m",
        note: `Metres AHD at the centroid of ${where}, from the 5 m elevation model.${demNote}`,
      }),
    );
  } else {
    facts.push(fact.unknown("terrain.elevation", [cite(response)], "The elevation model returned no value at the centroid."));
  }

  const onLot = samples.filter((s) => s.id > 0 || !lot);
  if (!lot || onLot.length < 3) {
    const note = lot
      ? `Only ${onLot.length} elevation sample(s) on ${where}: too few for a range or slope.`
      : "The lot was not found, so the elevation could only be sampled at the address point.";
    for (const key of ["terrain.elevation_range", "terrain.slope_pct", "terrain.aspect"] as const) {
      facts.push(fact.unknown(key, [cite(response)], note));
    }
    return facts;
  }

  const all = [...(centreSample ? [centreSample] : []), ...onLot];
  const low = all.reduce((a, b) => (b.z < a.z ? b : a));
  const high = all.reduce((a, b) => (b.z > a.z ? b : a));
  const rangeCites: Cite[] = [cite(response, "value", low.raw), cite(response, "value", high.raw)];
  facts.push(
    fact.value(
      "terrain.elevation_range",
      { min: round(low.z, 1), max: round(high.z, 1) },
      rangeCites,
      { unit: "m", note: `Lowest and highest of ${all.length} points sampled across ${where} (metres AHD).` },
    ),
  );

  const plane = fitPlane(all);
  if (!plane) {
    for (const key of ["terrain.slope_pct", "terrain.aspect"] as const) {
      facts.push(fact.unknown(key, rangeCites, `The ${all.length} samples on ${where} do not fix a plane.`));
    }
    return facts;
  }
  const slope = Math.hypot(plane.dzdx, plane.dzdy) * 100;
  const fitNote = `Plane fitted through ${all.length} points across ${where}; the samples sit ${round(plane.rms, 2)} m (rms) off it.`;
  facts.push(fact.value("terrain.slope_pct", round(slope, 1), rangeCites, { unit: "%", note: fitNote }));
  if (slope < FLAT_PCT) {
    facts.push(fact.value("terrain.aspect", { degrees: null, direction: "flat" }, rangeCites, { note: `Slope under ${FLAT_PCT}%: no meaningful fall. ${fitNote}` }));
  } else {
    // The fall is the direction of steepest descent: bearing of (-dz/dx east, -dz/dy north).
    const bearing = ((Math.atan2(-plane.dzdx, -plane.dzdy) * 180) / Math.PI + 360) % 360;
    facts.push(
      fact.value("terrain.aspect", { degrees: round(bearing), direction: compass(bearing) }, rangeCites, {
        note: `The direction ${where} falls towards (downhill), clockwise from north. ${fitNote}`,
      }),
    );
  }
  return facts;
}
