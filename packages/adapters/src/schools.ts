import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { Fact, Property, Source } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { HttpCache } from "./cache.ts";
import { arcgisUrl, parseFeatures, pointGeometry, withinMetres } from "./arcgis.ts";
import { DATASETS, missingDownloadNote, type Download } from "./downloads.ts";
import { cite, citeText, factMaker, round, type Cite, type Evidence } from "./facts-helper.ts";
import { distanceToLinesMetres, haversineMetres, pointInRings, type LngLat } from "./geo.ts";
import { NSW_SPATIAL_SOURCE } from "./nsw-address.ts";
import { readShapefile, type ShapeRecord } from "./shapefile.ts";
import { readZip } from "./zip.ts";

/**
 * Schools: the public school intake zones the address falls in, and the schools nearby.
 *
 * - Catchments: the NSW Department of Education's catchments.zip (Data.NSW), fetched by
 *   `ba data fetch school-catchments`. Three polygon shapefiles in GDA94 (within a metre
 *   or two of the WGS84 address point): catchments_primary, catchments_secondary (a
 *   point can be in a co-ed and a single-sex zone) and catchments_future (announced
 *   changes, with the year each takes effect). Point in polygon at the address point.
 * - Nearby: Spatial Services' NSW_FOI_Education_Facilities (layers 0 primary,
 *   1 combined primary-secondary, 2 high school), operational schools within 2 km with
 *   their distance. The layer does not say whether a school is public or private.
 */

export const EDUCATION_FACILITIES_URL = "https://portal.spatial.nsw.gov.au/server/rest/services/NSW_FOI_Education_Facilities/MapServer";
const DATASET = "school-catchments";

export const NSW_SCHOOL_CATCHMENTS_SOURCE: Source = {
  id: "nsw-doe-school-catchments",
  name: "NSW Department of Education school intake zones (catchments.zip on Data.NSW)",
  kind: "document",
  url: DATASETS[DATASET]!.url,
  licence_note: `${DATASETS[DATASET]!.licence}; terms not re-read for WP1a.`,
  tier: "official",
};

const ADAPTER_ID = "schools";
const NS = "schools";
const NEARBY_M = 2000;
/** Closer than this to a zone's edge, the 1-2 m datum difference and geocoding error matter. */
const BOUNDARY_M = 25;

const LAYERS = [
  { id: 0, kind: "primary" },
  { id: 1, kind: "combined" },
  { id: 2, kind: "secondary" },
] as const;

const FacilitySchema = z.looseObject({
  objectid: z.number(),
  generalname: z.string().nullish(),
  operationalstatus: z.number().nullish(),
});

const SCHOOL_KEYS = ["schools.primary_catchment", "schools.secondary_catchment", "schools.future_catchment", "schools.nearby"] as const;

export function createSchoolsAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [NSW_SCHOOL_CATCHMENTS_SOURCE, NSW_SPATIAL_SOURCE],
    produces: {
      "schools.primary_catchment": NSW_SCHOOL_CATCHMENTS_SOURCE.id,
      "schools.secondary_catchment": NSW_SCHOOL_CATCHMENTS_SOURCE.id,
      "schools.future_catchment": NSW_SCHOOL_CATCHMENTS_SOURCE.id,
      "schools.nearby": NSW_SPATIAL_SOURCE.id,
    } satisfies Record<(typeof SCHOOL_KEYS)[number], string>,
    fetch: (property, context) => fetchSchoolFacts(http, property, context),
  };
}

async function fetchSchoolFacts(http: HttpCache, property: Property, context?: AdapterContext): Promise<Fact[]> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const point: LngLat = { lat: property.lat, lng: property.lng };
  const download = context ? await context.downloads.get(DATASET) : null;
  const facts = await catchmentFacts(property, point, download, context?.now ?? new Date());
  facts.push(await nearbyFact(http, property, point));
  return facts;
}

// ------------------------------------------------------------------ catchments

interface Zone {
  school: string;
  use_id: string;
  catch_type: string;
  record: ShapeRecord;
  file: string;
  edgeM: number;
}

async function catchmentFacts(property: Property, point: LngLat, download: Download | null, now: Date): Promise<Fact[]> {
  const fact = factMaker(property.id, NSW_SCHOOL_CATCHMENTS_SOURCE.id, now.toISOString());
  if (!download) {
    const note = missingDownloadNote(DATASET);
    return (["schools.primary_catchment", "schools.secondary_catchment", "schools.future_catchment"] as const).map((key) =>
      fact.unknown(key, [], note),
    );
  }
  const zip = readZip(await readFile(download.path));
  const info = zip.get("catchment_sf_info.json")?.read().toString("utf8");
  const year = info ? (JSON.parse(info) as { current_enrolment_year?: number }).current_enrolment_year : undefined;
  const yearNote = year ? ` Zones for the ${year} enrolment year.` : "";

  const zonesIn = (name: string): Zone[] => {
    const shp = zip.get(`${name}.shp`);
    const dbf = zip.get(`${name}.dbf`);
    if (!shp || !dbf) throw new Error(`${name}.shp/.dbf missing from ${download.path}`);
    const p: [number, number] = [point.lng, point.lat];
    return readShapefile(shp.read(), dbf.read())
      .filter((r) => r.box[0] <= p[0] && p[0] <= r.box[2] && r.box[1] <= p[1] && p[1] <= r.box[3])
      .filter((r) => pointInRings(p, r.rings()))
      .map((record) => {
        const a = record.attributes();
        return {
          school: a.USE_DESC ?? "",
          use_id: a.USE_ID ?? "",
          catch_type: a.CATCH_TYPE ?? "",
          record,
          file: name,
          edgeM: distanceToLinesMetres(point, record.rings()),
        };
      });
  };
  const evidence = (z: Zone): Cite => {
    const e: Evidence = { url: download.meta.url, fetched_at: download.meta.fetched_at, body: z.record.rowText() };
    return citeText(e, z.school, `${z.file}.dbf record ${z.record.index + 1}`);
  };
  const edgeNote = (zones: Zone[]) => {
    const near = zones.filter((z) => z.edgeM < BOUNDARY_M);
    return near.length > 0
      ? ` The address point is ${near.map((z) => `${round(z.edgeM)} m from the ${z.school} boundary`).join(", ")}: confirm with the Department's school finder.`
      : "";
  };
  const describe = (z: Zone) => ({ school: z.school, use_id: z.use_id, catch_type: z.catch_type });
  const options = (zones: Zone[], note: string) => ({
    method: "document_extract" as const,
    confidence: zones.some((z) => z.edgeM < BOUNDARY_M) ? ("medium" as const) : ("high" as const),
    note: `${note}${yearNote}${edgeNote(zones)}`,
  });
  const facts: Fact[] = [];

  const primary = zonesIn("catchments_primary");
  facts.push(
    primary.length > 0
      ? fact.value(
          "schools.primary_catchment",
          primary.length === 1 ? describe(primary[0]!) : primary.map(describe),
          primary.map(evidence),
          options(primary, primary.length > 1 ? "The address point is in more than one primary zone." : "The public primary school whose intake zone contains the address."),
        )
      : fact.unknown("schools.primary_catchment", [], `No primary intake zone in ${download.meta.file} contains the address point.`),
  );

  const secondary = zonesIn("catchments_secondary");
  facts.push(
    secondary.length > 0
      ? fact.value(
          "schools.secondary_catchment",
          secondary.map(describe),
          secondary.map(evidence),
          options(secondary, "The public high schools whose intake zones contain the address (co-ed and single-sex zones overlap)."),
        )
      : fact.unknown("schools.secondary_catchment", [], `No secondary intake zone in ${download.meta.file} contains the address point.`),
  );

  const future = zonesIn("catchments_future");
  if (future.length > 0) {
    facts.push(
      fact.value(
        "schools.future_catchment",
        future.map((z) => {
          const a = z.record.attributes();
          const years = Object.entries(a)
            .filter(([k, v]) => /^(KINDERGART|YEAR\d+)$/.test(k) && /^\d{4}$/.test(v))
            .map(([, v]) => Number(v));
          return { ...describe(z), from_year: years.length > 0 ? Math.min(...years) : null };
        }),
        future.map(evidence),
        options(future, "Announced intake zone changes that cover the address, with the first year they apply."),
      ),
    );
  } else {
    // The future file lists every announced change statewide, so no zone here means none announced.
    const e: Evidence = { url: download.meta.url, fetched_at: download.meta.fetched_at, body: info ?? "" };
    facts.push(
      fact.value("schools.future_catchment", { status: "none" }, info ? [citeText(e, info.trim(), "catchment_sf_info.json")] : [{ evidence: e }], {
        method: "document_extract",
        note: `No announced intake zone change covers the address (catchments_future lists them statewide).${yearNote}`,
      }),
    );
  }
  return facts;
}

// ------------------------------------------------------------------ nearby

async function nearbyFact(http: HttpCache, property: Property, point: LngLat): Promise<Fact> {
  const fact = factMaker(property.id, NSW_SPATIAL_SOURCE.id);
  const value: Record<string, { name: string; distance_m: number }[]> = {};
  const cites: Cite[] = [];
  for (const layer of LAYERS) {
    const url = arcgisUrl(`${EDUCATION_FACILITIES_URL}/${layer.id}`, "query", {
      ...pointGeometry(point),
      ...withinMetres(NEARBY_M),
      spatialRel: "esriSpatialRelIntersects",
      outFields: "objectid,generalname,operationalstatus",
      returnGeometry: true,
      outSR: 4326,
    });
    const response = await http.get(NS, url, `education ${layer.kind} ${property.slug}`);
    const schools = parseFeatures(response, FacilitySchema)
      .features.filter((f) => f.attributes.operationalstatus === 1 && f.attributes.generalname)
      .map((f) => ({
        name: f.attributes.generalname!,
        distance_m:
          typeof f.geometry?.x === "number" && typeof f.geometry.y === "number"
            ? round(haversineMetres(point, { lng: f.geometry.x, lat: f.geometry.y }))
            : NEARBY_M,
      }))
      .sort((a, b) => a.distance_m - b.distance_m);
    value[layer.kind] = schools;
    cites.push(...(schools.length > 0 ? schools.map((s) => cite(response, "generalname", s.name)) : [cite(response)]));
  }
  return fact.value("schools.nearby", { within_m: NEARBY_M, ...value }, cites, {
    note: "Operational schools within 2 km by straight-line distance, from Spatial Services' features of interest; public and private alike.",
  });
}
