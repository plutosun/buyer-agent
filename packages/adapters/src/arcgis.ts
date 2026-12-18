import { z } from "zod";
import type { CachedResponse } from "./cache.ts";
import type { LngLat, Rings } from "./geo.ts";

/**
 * ArcGIS REST helpers. Every NSW government map service the adapters use (Planning,
 * Spatial Services, SIX Maps, ABS ASGS) is ArcGIS Server, queried with GET so that the
 * request URL is the whole question and can be cited.
 */

export type Params = Record<string, string | number | boolean>;

/** `<layerUrl>/<operation>?<params>`, parameters in the order given, plus f=json last. */
export function arcgisUrl(layerUrl: string, operation: string, params: Params): string {
  const query = new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]));
  query.set("f", "json");
  return `${layerUrl}/${operation}?${query}`;
}

const DIGITS = 7; // 1 cm

function r(value: number): number {
  return Number(value.toFixed(DIGITS));
}

export function pointGeometry(point: LngLat): Params {
  return { geometry: `${r(point.lng)},${r(point.lat)}`, geometryType: "esriGeometryPoint", inSR: 4326 };
}

export function polygonGeometry(rings: Rings): Params {
  return {
    geometry: JSON.stringify({ rings: rings.map((ring) => ring.map(([x, y]) => [r(x), r(y)])), spatialReference: { wkid: 4326 } }),
    geometryType: "esriGeometryPolygon",
    inSR: 4326,
  };
}

export function multipointGeometry(points: readonly LngLat[]): Params {
  return {
    geometry: JSON.stringify({ points: points.map((p) => [r(p.lng), r(p.lat)]), spatialReference: { wkid: 4326 } }),
    geometryType: "esriGeometryMultipoint",
    inSR: 4326,
  };
}

export function withinMetres(metres: number): Params {
  return { distance: metres, units: "esriSRUnit_Meter" };
}

export class ArcgisError extends Error {
  override name = "ArcgisError";
}

/** ArcGIS reports errors as HTTP 200 with an error object. */
const ArcgisErrorSchema = z.looseObject({
  error: z.looseObject({ code: z.number(), message: z.string() }),
});

export function parseArcgisJson(response: CachedResponse): unknown {
  const json: unknown = JSON.parse(response.body);
  const failure = ArcgisErrorSchema.safeParse(json);
  if (failure.success) {
    const { code, message } = failure.data.error;
    throw new ArcgisError(`ArcGIS error ${code}: ${message} (${response.url})`);
  }
  return json;
}

const GeometrySchema = z
  .looseObject({
    x: z.number().optional(),
    y: z.number().optional(),
    rings: z.array(z.array(z.array(z.number()))).optional(),
    paths: z.array(z.array(z.array(z.number()))).optional(),
    points: z.array(z.array(z.number())).optional(),
  })
  .nullish();
export type ArcgisGeometry = z.infer<typeof GeometrySchema>;

export interface Feature<A> {
  attributes: A;
  geometry: ArcgisGeometry;
}

/** A query response's features, each attribute set checked against `attributes`. */
export function parseFeatures<S extends z.ZodType>(
  response: CachedResponse,
  attributes: S,
): { features: Feature<z.infer<S>>[]; exceededTransferLimit: boolean } {
  const parsed = z
    .looseObject({
      features: z.array(z.looseObject({ attributes, geometry: GeometrySchema })),
      exceededTransferLimit: z.boolean().optional(),
    })
    .parse(parseArcgisJson(response));
  return {
    features: parsed.features.map((f) => ({ attributes: f.attributes as z.infer<S>, geometry: f.geometry })),
    exceededTransferLimit: parsed.exceededTransferLimit ?? false,
  };
}

export function parseCount(response: CachedResponse): number {
  return z.looseObject({ count: z.number() }).parse(parseArcgisJson(response)).count;
}

/** Rings of a polygon geometry returned with outSR=4326, as [lng, lat]. */
export function ringsOf(geometry: ArcgisGeometry): Rings {
  return (geometry?.rings ?? []).map((ring) => ring.map((p) => [p[0]!, p[1]!] as [number, number]));
}

/** Paths of a polyline geometry returned with outSR=4326. */
export function pathsOf(geometry: ArcgisGeometry): Rings {
  return (geometry?.paths ?? []).map((path) => path.map((p) => [p[0]!, p[1]!] as [number, number]));
}

/** Escapes a value for an ArcGIS where clause string literal. */
export function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** ArcGIS dates are epoch milliseconds; as an ISO date (YYYY-MM-DD) in UTC. */
export function epochToIsoDate(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString().slice(0, 10);
}
