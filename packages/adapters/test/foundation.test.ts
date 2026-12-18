import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DownloadStore,
  HttpCache,
  compass,
  distanceBetweenRingsMetres,
  distanceToLinesMetres,
  distanceToRingsMetres,
  fetchLot,
  fitPlane,
  haversineMetres,
  localProjector,
  pointInRings,
  quoteFrom,
  requestIdentity,
  ringsAreaM2,
  ringsCentroid,
  samplePointsInRings,
  webMercatorToLngLat,
  type Rings,
} from "../src/index.ts";
import { FIXTURES, demoProperty } from "./helpers.ts";

/** A 20 m x 40 m rectangle near Bradbury, in [lng, lat]. */
function rectangle(widthM: number, heightM: number): Rings {
  const proj = localProjector({ lng: 150.8224, lat: -34.0864 });
  const corners: [number, number][] = [
    [0, 0],
    [widthM, 0],
    [widthM, heightM],
    [0, heightM],
    [0, 0],
  ];
  return [corners.map(([x, y]) => proj.toLngLat(x, y))];
}

describe("geo", () => {
  it("converts Web Mercator to degrees", () => {
    // Forward Web Mercator of the Bradbury address point, then back.
    const R = 6_378_137;
    const rad = Math.PI / 180;
    const x = R * 150.8224159141047 * rad;
    const y = R * Math.log(Math.tan(Math.PI / 4 + (-34.08638905543963 * rad) / 2));
    const [lng, lat] = webMercatorToLngLat(x, y);
    expect(lng).toBeCloseTo(150.8224159141047, 9);
    expect(lat).toBeCloseTo(-34.08638905543963, 9);
  });

  it("measures a polygon's area, centroid and distance to points and lines", () => {
    const lot = rectangle(20, 40);
    expect(ringsAreaM2(lot)).toBeCloseTo(800, 0);
    const c = ringsCentroid(lot);
    const proj = localProjector({ lng: 150.8224, lat: -34.0864 });
    const [x, y] = proj.toXY([c.lng, c.lat]);
    expect(x).toBeCloseTo(10, 1);
    expect(y).toBeCloseTo(20, 1);
    expect(pointInRings([c.lng, c.lat], lot)).toBe(true);
    expect(distanceToRingsMetres(c, lot)).toBe(0);
    const [ox, oy] = proj.toLngLat(50, 20);
    expect(distanceToRingsMetres({ lng: ox, lat: oy }, lot)).toBeCloseTo(30, 0);
    expect(distanceToLinesMetres({ lng: ox, lat: oy }, lot)).toBeCloseTo(30, 0);
    expect(haversineMetres(c, { lng: ox, lat: oy })).toBeCloseTo(40, 0);
  });

  it("tells overlapping polygons (distance 0) from separate ones", () => {
    const proj = localProjector({ lng: 150.8224, lat: -34.0864 });
    const shifted = (dx: number): Rings => [
      [
        [dx, 0],
        [dx + 10, 0],
        [dx + 10, 10],
        [dx, 10],
        [dx, 0],
      ].map(([x, y]) => proj.toLngLat(x!, y!)),
    ];
    const lot = rectangle(20, 40);
    expect(distanceBetweenRingsMetres(lot, shifted(15), { lng: 150.8224, lat: -34.0864 })).toBe(0);
    expect(distanceBetweenRingsMetres(lot, shifted(55), { lng: 150.8224, lat: -34.0864 })).toBeCloseTo(35, 0);
  });

  it("spreads sample points inside a lot, away from its edge", () => {
    const lot = rectangle(20, 40);
    const points = samplePointsInRings(lot, 16);
    expect(points.length).toBeGreaterThanOrEqual(10);
    for (const p of points) {
      expect(pointInRings([p.lng, p.lat], lot)).toBe(true);
      expect(distanceToLinesMetres(p, lot)).toBeGreaterThanOrEqual(1);
    }
  });

  it("fits a plane and names the bearing", () => {
    // Falls 1 m per 10 m towards the north-east: rises towards the south-west.
    const samples = [];
    for (let x = 0; x <= 20; x += 5) for (let y = 0; y <= 20; y += 5) samples.push({ x, y, z: 100 - 0.1 * (x + y) / Math.SQRT2 });
    const fit = fitPlane(samples)!;
    expect(Math.hypot(fit.dzdx, fit.dzdy)).toBeCloseTo(0.1, 6);
    const fallBearing = (Math.atan2(-fit.dzdx, -fit.dzdy) * 180) / Math.PI;
    expect(compass(fallBearing)).toBe("NE");
    expect(fit.rms).toBeCloseTo(0, 9);
    expect(fitPlane(samples.slice(0, 2))).toBeNull();
  });
});

describe("HttpCache request headers", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ba-cache-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("records parameter headers in the URL's fragment and never stores secret headers", async () => {
    const seen: Headers[] = [];
    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const cache = new HttpCache(dir, { fetch: fakeFetch });
    const entry = await cache.get("ns", "https://api.example.test/da", "da", {
      headers: { PageNumber: "1", filters: '{"a":1}' },
      secretHeaders: { authorization: "apikey not-a-real-key" },
    });
    expect(entry.url).toBe("https://api.example.test/da#PageNumber=1&filters=%7B%22a%22%3A1%7D");
    expect(entry.url).toBe(requestIdentity("https://api.example.test/da", { filters: '{"a":1}', PageNumber: "1" }));
    expect(seen[0]!.get("authorization")).toBe("apikey not-a-real-key");
    expect(seen[0]!.get("filters")).toBe('{"a":1}');
    const files = readdirSync(join(dir, "ns"));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, "ns", files[0]!), "utf8")).not.toContain("not-a-real-key");

    // Same question, other key: answered from disk.
    await cache.get("ns", "https://api.example.test/da", "da", {
      headers: { filters: '{"a":1}', PageNumber: "1" },
      secretHeaders: { authorization: "apikey other" },
    });
    expect(seen).toHaveLength(1);
  });

  it("quotes JSON fields verbatim, numbers given as strings included", () => {
    const body = '{"value":"126.256065369","count": 3,"name":"R2"}';
    expect(quoteFrom(body, { field: "value", value: 126.256065369 })).toBe('"value":"126.256065369"');
    expect(quoteFrom(body, { field: "count", value: 3 })).toBe('"count": 3');
    expect(quoteFrom(body, { field: "name", value: "R2" })).toBe('"name":"R2"');
    expect(quoteFrom(body, { field: "name", value: "R3" })).toBeUndefined();
  });
});

describe("DownloadStore", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ba-dl-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("finds the latest monthly file on its page, saves it with meta.json and returns it", async () => {
    const asked: string[] = [];
    const fakeFetch = (async (url: string) => {
      asked.push(url);
      if (url.endsWith("rental-bond-data")) {
        return new Response(
          '<a href="/files/2026-12/rentalbond_lodgements_november_2026.xlsx">Nov</a><a href="/files/2026-11/rentalbond_lodgements_october_2026.xlsx">Oct</a>',
        );
      }
      return new Response("xlsx bytes");
    }) as typeof fetch;
    const store = new DownloadStore(dir, { fetch: fakeFetch });
    expect(await store.get("rental-bond")).toBeNull();
    const { meta } = await store.fetch("rental-bond");
    expect(asked[1]).toBe("https://www.nsw.gov.au/files/2026-12/rentalbond_lodgements_november_2026.xlsx");
    expect(meta).toMatchObject({ dataset: "rental-bond", bytes: 10, file: "rental-bond-lodgements.xlsx" });
    const again = await store.get("rental-bond");
    expect(readFileSync(again!.path, "utf8")).toBe("xlsx bytes");
    await expect(store.fetch("nope")).rejects.toThrow(/Unknown dataset/);
  });
});

describe("fetchLot (recorded parcel responses)", () => {
  const cache = new HttpCache(FIXTURES, { offline: true });

  it("returns the house lot polygon in degrees, with an area close to the plan's", async () => {
    const lot = (await fetchLot(cache, demoProperty("bradbury")))!;
    expect(lot.strata).toBe(false);
    expect(lot.lotIds).toEqual(["501//DP1108696"]);
    expect(ringsAreaM2(lot.rings)).toBeGreaterThan(694.56 * 0.97);
    expect(ringsAreaM2(lot.rings)).toBeLessThan(694.56 * 1.03);
    expect(pointInRings([lot.point.lng, lot.point.lat], lot.rings)).toBe(true);
  });

  it("returns both strata plan footprints for the unit", async () => {
    const lot = (await fetchLot(cache, demoProperty("parramatta")))!;
    expect(lot.strata).toBe(true);
    expect(lot.lotIds).toEqual(["//SP89502", "//SP89503"]);
    expect(lot.responses).toHaveLength(2);
  });
});
