/**
 * Small geometry helpers for point-in-polygon and distance work on a property's
 * surroundings (a few kilometres at most), so a local flat projection is accurate
 * enough: under 0.1% error within 5 km. Coordinates are [lng, lat] in WGS84/GDA
 * degrees (the ~1.5 m GDA94/WGS84 shift is ignored).
 */

export interface LngLat {
  lng: number;
  lat: number;
}
/** [lng, lat] */
export type Position = [number, number];
/** A closed ring of positions (first = last, or not: both are handled). */
export type Ring = Position[];
/** Polygon rings: outer rings and holes, as ArcGIS returns them (even-odd rule). */
export type Rings = Ring[];

const EARTH_RADIUS_M = 6_371_008.8;
const RAD = Math.PI / 180;

export function haversineMetres(a: LngLat, b: LngLat): number {
  const dLat = (b.lat - a.lat) * RAD;
  const dLng = (b.lng - a.lng) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Web Mercator (EPSG:3857 / ArcGIS wkid 102100) metres to [lng, lat]. Exact inverse. */
export function webMercatorToLngLat(x: number, y: number): Position {
  const lng = (x / 6_378_137) / RAD;
  const lat = (2 * Math.atan(Math.exp(y / 6_378_137)) - Math.PI / 2) / RAD;
  return [lng, lat];
}

/** A flat projection in metres around an origin: x east, y north. */
export interface Projector {
  toXY(position: Position): [number, number];
  toLngLat(x: number, y: number): Position;
}

export function localProjector(origin: LngLat): Projector {
  const kx = EARTH_RADIUS_M * RAD * Math.cos(origin.lat * RAD);
  const ky = EARTH_RADIUS_M * RAD;
  return {
    toXY: ([lng, lat]) => [(lng - origin.lng) * kx, (lat - origin.lat) * ky],
    toLngLat: (x, y) => [origin.lng + x / kx, origin.lat + y / ky],
  };
}

function pointInRingXY(x: number, y: number, ring: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Even-odd over all rings, so holes are outside. Works in any planar or degree space. */
export function pointInRings(point: Position, rings: Rings): boolean {
  let inside = false;
  for (const ring of rings) if (pointInRingXY(point[0], point[1], ring)) inside = !inside;
  return inside;
}

function segmentDistance(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function segmentsCross(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): boolean {
  const orient = (p: [number, number], q: [number, number], r: [number, number]) =>
    Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return orient(a, b, c) !== orient(a, b, d) && orient(c, d, a) !== orient(c, d, b);
}

function segmentsOf(lines: readonly (readonly [number, number][])[]): [[number, number], [number, number]][] {
  const out: [[number, number], [number, number]][] = [];
  for (const line of lines) for (let i = 1; i < line.length; i++) out.push([line[i - 1]!, line[i]!]);
  return out;
}

/** Metres from a point to a polygon: 0 inside it. */
export function distanceToRingsMetres(point: LngLat, rings: Rings): number {
  if (pointInRings([point.lng, point.lat], rings)) return 0;
  return distanceToLinesMetres(point, rings);
}

/** Metres from a point to the nearest of some polylines (or polygon edges). */
export function distanceToLinesMetres(point: LngLat, lines: readonly Ring[]): number {
  const proj = localProjector(point);
  const xy = lines.map((line) => line.map((p) => proj.toXY(p)));
  let min = Number.POSITIVE_INFINITY;
  for (const [a, b] of segmentsOf(xy)) min = Math.min(min, segmentDistance([0, 0], a, b));
  // A single-point "line"
  for (const line of xy) if (line.length === 1) min = Math.min(min, Math.hypot(line[0]![0], line[0]![1]));
  return min;
}

/** Metres between two polygons: 0 when they overlap or touch. */
export function distanceBetweenRingsMetres(a: Rings, b: Rings, origin: LngLat): number {
  const proj = localProjector(origin);
  const ax = a.map((r) => r.map((p) => proj.toXY(p)));
  const bx = b.map((r) => r.map((p) => proj.toXY(p)));
  const inside = (p: [number, number], rings: [number, number][][]) => {
    let v = false;
    for (const ring of rings) if (pointInRingXY(p[0], p[1], ring)) v = !v;
    return v;
  };
  if (ax.some((r) => r.some((p) => inside(p, bx))) || bx.some((r) => r.some((p) => inside(p, ax)))) return 0;
  const sa = segmentsOf(ax);
  const sb = segmentsOf(bx);
  for (const [p, q] of sa) for (const [r, s] of sb) if (segmentsCross(p, q, r, s)) return 0;
  let min = Number.POSITIVE_INFINITY;
  for (const [p, q] of sa) for (const r of bx.flat()) min = Math.min(min, segmentDistance(r, p, q));
  for (const [p, q] of sb) for (const r of ax.flat()) min = Math.min(min, segmentDistance(r, p, q));
  return min;
}

/** Signed planar area of a ring in square metres (positive counter-clockwise). */
function ringAreaXY(ring: readonly [number, number][]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j]![0] * ring[i]![1]) - (ring[i]![0] * ring[j]![1]);
  }
  return sum / 2;
}

/** Area in square metres (holes subtracted, by orientation-independent even-odd: outer minus inner). */
export function ringsAreaM2(rings: Rings): number {
  const first = rings[0]?.[0];
  if (!first) return 0;
  const proj = localProjector({ lng: first[0], lat: first[1] });
  const areas = rings.map((r) => Math.abs(ringAreaXY(r.map((p) => proj.toXY(p)))));
  // ArcGIS: outer rings clockwise, holes counter-clockwise. Treat the largest ring as outer
  // and rings inside another as holes.
  let total = 0;
  rings.forEach((ring, i) => {
    const p = ring[0]!;
    const isHole = rings.some((other, j) => j !== i && areas[j]! > areas[i]! && pointInRings(p, [other]));
    total += isHole ? -areas[i]! : areas[i]!;
  });
  return total;
}

/** Area-weighted centroid of the polygon; falls back to the vertex average for a degenerate one. */
export function ringsCentroid(rings: Rings): LngLat {
  const first = rings[0]?.[0];
  if (!first) throw new Error("A polygon with no rings has no centroid.");
  const proj = localProjector({ lng: first[0], lat: first[1] });
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (const ring of rings) {
    const xy = ring.map((p) => proj.toXY(p));
    for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) {
      const f = xy[j]![0] * xy[i]![1] - xy[i]![0] * xy[j]![1];
      a += f;
      cx += (xy[j]![0] + xy[i]![0]) * f;
      cy += (xy[j]![1] + xy[i]![1]) * f;
    }
  }
  if (Math.abs(a) < 1e-9) {
    const all = rings.flat();
    return {
      lng: all.reduce((s, p) => s + p[0], 0) / all.length,
      lat: all.reduce((s, p) => s + p[1], 0) / all.length,
    };
  }
  const [lng, lat] = proj.toLngLat(cx / (3 * a), cy / (3 * a));
  return { lng, lat };
}

/**
 * Points spread across a polygon's interior on a square grid, about `target` of them,
 * at least `insetM` metres from the edge where the polygon is big enough. Used to sample
 * a lot (elevation) and to tell an overlay that covers part of the lot from one that only
 * touches its boundary.
 */
export function samplePointsInRings(rings: Rings, target = 16, insetM = 1): LngLat[] {
  const first = rings[0]?.[0];
  if (!first) return [];
  const proj = localProjector({ lng: first[0], lat: first[1] });
  const xy = rings.map((r) => r.map((p) => proj.toXY(p)));
  const xs = xy.flat().map((p) => p[0]);
  const ys = xy.flat().map((p) => p[1]);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const area = Math.abs(ringsAreaM2(rings)) || (maxX - minX) * (maxY - minY);
  const inside = (x: number, y: number) => {
    let v = false;
    for (const ring of xy) if (pointInRingXY(x, y, ring)) v = !v;
    return v;
  };
  const edgeDistance = (x: number, y: number) => {
    let min = Number.POSITIVE_INFINITY;
    for (const [a, b] of segmentsOf(xy)) min = Math.min(min, segmentDistance([x, y], a, b));
    return min;
  };
  for (let spacing = Math.sqrt(area / target); spacing > 0.25; spacing /= 1.5) {
    const points: LngLat[] = [];
    for (let x = minX + spacing / 2; x < maxX; x += spacing) {
      for (let y = minY + spacing / 2; y < maxY; y += spacing) {
        if (inside(x, y) && edgeDistance(x, y) >= Math.min(insetM, spacing / 4)) {
          const [lng, lat] = proj.toLngLat(x, y);
          points.push({ lng, lat });
        }
      }
    }
    if (points.length >= Math.min(target, 4) * 0.6) return points;
  }
  return [ringsCentroid(rings)];
}

/** 8-point compass name for a bearing in degrees (0 = north, clockwise). */
export function compass(bearing: number): string {
  const names = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return names[Math.round((((bearing % 360) + 360) % 360) / 45) % 8]!;
}

export interface PlaneFit {
  /** Rise per metre towards the east and towards the north. */
  dzdx: number;
  dzdy: number;
  /** Root-mean-square residual of the samples about the plane, in the z unit. */
  rms: number;
}

/** Least-squares plane z = a + b·x + c·y through samples in local metres. Null with fewer than 3. */
export function fitPlane(samples: readonly { x: number; y: number; z: number }[]): PlaneFit | null {
  const n = samples.length;
  if (n < 3) return null;
  const mx = samples.reduce((s, p) => s + p.x, 0) / n;
  const my = samples.reduce((s, p) => s + p.y, 0) / n;
  const mz = samples.reduce((s, p) => s + p.z, 0) / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let sxz = 0;
  let syz = 0;
  for (const p of samples) {
    const dx = p.x - mx;
    const dy = p.y - my;
    const dz = p.z - mz;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
    sxz += dx * dz;
    syz += dy * dz;
  }
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) < 1e-9) return null;
  const dzdx = (sxz * syy - syz * sxy) / det;
  const dzdy = (syz * sxx - sxz * sxy) / det;
  const rms = Math.sqrt(
    samples.reduce((s, p) => s + (p.z - (mz + dzdx * (p.x - mx) + dzdy * (p.y - my))) ** 2, 0) / n,
  );
  return { dzdx, dzdy, rms };
}
