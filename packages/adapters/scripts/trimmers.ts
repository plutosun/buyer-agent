import { haversineMetres, type CachedResponse } from "../src/index.ts";
import { demoProperty } from "../test/demo.ts";

const DEMO_POINTS = (["bradbury", "parramatta"] as const).map((w) => ({ lat: demoProperty(w).lat!, lng: demoProperty(w).lng! }));

/**
 * How each namespace's responses are cut down before they become test fixtures. A
 * trimmer only removes: what stays is verbatim from the recorded response, so the
 * quotes the tests check are real.
 */
export const TRIMMERS: Record<string, (entry: CachedResponse) => CachedResponse> = {
  planning: dropArcgisMetadata,
  hazards: dropArcgisMetadata,
  terrain: dropArcgisMetadata,
  transport: dropArcgisMetadata,
  schools: dropArcgisMetadata,
  people: dropSdmxAnnotations,
  market: keepRecentRbaRows,
  development: keepDasNearDemo,
  commute: keepTripEssentials,
  osm: keepUsedOsmTags,
  sales: (entry) => (entry.url.includes("distance=") ? keepSomeNearbySales(entry) : dropArcgisMetadata(entry)),
};

/** Drops ArcGIS's field list and aliases (repeated in every response, not read by the adapters). */
export function dropArcgisMetadata(entry: CachedResponse): CachedResponse {
  try {
    const json = JSON.parse(entry.body) as Record<string, unknown>;
    if (!Array.isArray(json.features)) return entry;
    delete json.fields;
    delete json.fieldAliases;
    return { ...entry, body: JSON.stringify(json) };
  } catch {
    return entry;
  }
}

/** Keeps the first `n` features of an ArcGIS response (after dropping its metadata). */
export function keepFeatures(entry: CachedResponse, keep: (feature: unknown, index: number) => boolean): CachedResponse {
  const json = JSON.parse(dropArcgisMetadata(entry).body) as { features: unknown[] };
  json.features = json.features.filter(keep);
  return { ...entry, body: JSON.stringify(json) };
}

/**
 * The nearby-sales responses hold hundreds of sales; the fixture keeps the 40 nearest
 * from 2025-2026 and the 6 nearest from 2024 (some of those fall outside the 24-month
 * window, which exercises the date filter), in the response's own order. The adapter
 * test asserts on this cut, not the live count.
 */
export function keepSomeNearbySales(entry: CachedResponse): CachedResponse {
  const [lng, lat] = (new URL(entry.url).searchParams.get("geometry") ?? "0,0").split(",").map(Number) as [number, number];
  type Sale = { attributes?: { OBJECTID?: number; sale_date?: unknown }; geometry?: { x?: number; y?: number } };
  const features = (JSON.parse(entry.body) as { features: Sale[] }).features;
  const distance = (f: Sale) => Math.hypot(((f.geometry?.x ?? 0) - lng) * Math.cos((lat * Math.PI) / 180), (f.geometry?.y ?? 0) - lat);
  const nearest = (pattern: RegExp, n: number) =>
    features
      .filter((f) => pattern.test(String(f.attributes?.sale_date ?? "")))
      .sort((a, b) => distance(a) - distance(b))
      .slice(0, n)
      .map((f) => f.attributes?.OBJECTID);
  const keep = new Set([...nearest(/ 202[56]$/, 40), ...nearest(/ 2024$/, 6)]);
  return keepFeatures(entry, (feature) => keep.has((feature as Sale).attributes?.OBJECTID));
}

const OSM_TAGS = new Set(["name", "brand", "ref", "highway", "railway", "station", "shop", "amenity", "leisure", "healthcare", "public_transport", "train", "subway", "religion"]);

/** Overpass responses: every element stays; tags the adapters do not read are dropped. */
export function keepUsedOsmTags(entry: CachedResponse): CachedResponse {
  try {
    const json = JSON.parse(entry.body) as { elements?: { tags?: Record<string, string> }[] };
    for (const e of json.elements ?? []) {
      if (e.tags) e.tags = Object.fromEntries(Object.entries(e.tags).filter(([k]) => OSM_TAGS.has(k)));
    }
    return { ...entry, body: JSON.stringify(json) };
  } catch {
    return entry;
  }
}

/** Drops an SDMX-JSON data message's annotations (dataflow notes, not read by the adapters). */
export function dropSdmxAnnotations(entry: CachedResponse): CachedResponse {
  try {
    const json = JSON.parse(entry.body) as { data?: { structure?: Record<string, unknown>; dataSets?: Record<string, unknown>[] } };
    if (!json.data?.structure) return dropArcgisMetadata(entry);
    delete json.data.structure.annotations;
    for (const set of json.data.dataSets ?? []) delete set.annotations;
    return { ...entry, body: JSON.stringify(json) };
  } catch {
    return entry;
  }
}

/** Keeps RBA table F1's header lines and its rows from the last 400 days of the file. */
export function keepRecentRbaRows(entry: CachedResponse): CachedResponse {
  if (!entry.url.endsWith(".csv")) return entry;
  const lines = entry.body.split("\n");
  const dated = (line: string) => /^\d{2}-[A-Z][a-z]{2}-\d{4},/.test(line);
  const last = lines.filter(dated).at(-1);
  if (!last) return entry;
  const time = (line: string) => Date.parse(line.slice(0, 11));
  const from = time(last) - 400 * 86_400_000;
  return { ...entry, body: lines.filter((l) => !dated(l) || time(l) >= from).join("\n") };
}

/**
 * Keeps an Online DA page's applications within 400 m of a demo property, and the
 * page's first three (far away, so "not nearby" is tested on real rows).
 */
export function keepDasNearDemo(entry: CachedResponse): CachedResponse {
  const json = JSON.parse(entry.body) as { Application?: { Location?: { X?: string; Y?: string }[] }[] };
  const near = (a: { Location?: { X?: string; Y?: string }[] }) =>
    (a.Location ?? []).some((l) =>
      DEMO_POINTS.some((p) => haversineMetres(p, { lng: Number(l.X), lat: Number(l.Y) }) <= 400),
    );
  json.Application = (json.Application ?? []).filter((a, i) => i < 3 || near(a));
  return { ...entry, body: JSON.stringify(json) };
}

/** Keeps the parts of a TfNSW trip response the commute adapter reads (no path geometry). */
export function keepTripEssentials(entry: CachedResponse): CachedResponse {
  if (!entry.url.includes("/tp/trip?")) return entry;
  type Stop = Record<string, unknown>;
  const stop = (s: Stop) => {
    const keep: Stop = {};
    for (const k of ["name", "disassembledName", "departureTimePlanned", "departureTimeEstimated", "arrivalTimePlanned", "arrivalTimeEstimated"]) if (k in s) keep[k] = s[k];
    return keep;
  };
  const json = JSON.parse(entry.body) as { journeys?: { legs: Record<string, unknown>[] }[] };
  json.journeys = (json.journeys ?? []).map((j) => ({
    legs: j.legs.map((l) => {
      const t = l.transportation as { disassembledName?: unknown; number?: unknown; product?: { class?: unknown; name?: unknown } } | undefined;
      return {
        duration: l.duration,
        origin: stop(l.origin as Stop),
        destination: stop(l.destination as Stop),
        ...(t ? { transportation: { disassembledName: t.disassembledName, number: t.number, product: { class: t.product?.class, name: t.product?.name } } } : {}),
        ...(l.footPathInfo ? { footPathInfo: (l.footPathInfo as { duration?: unknown; position?: unknown }[]).map((f) => ({ duration: f.duration, position: f.position })) } : {}),
      };
    }),
  }));
  return { ...entry, body: JSON.stringify(json) };
}
