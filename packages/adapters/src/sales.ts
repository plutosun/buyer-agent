import { z } from "zod";
import type { Fact, MarketSaleInput, Property, Source } from "@ba/core";
import type { AdapterContext, MarketAdapter } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import { arcgisUrl, parseFeatures, pointGeometry, withinMetres } from "./arcgis.ts";
import { cite, factMaker, round, toCitations, uniqueBy } from "./facts-helper.ts";
import { haversineMetres, type LngLat } from "./geo.ts";
import { fetchPropids } from "./nsw-address.ts";

/**
 * Sales and land values from the NSW Valuer General, as SIX Maps publishes them
 * (public/Valuation MapServer; ids and fields read from its JSON on 2026-12-18):
 *
 * - layer 1 "Urban Property Sales": one point per property with its LAST sale only
 *   (propid, dealing, house_no, street, suburb, postcode, price, sale_date as
 *   "5 September 2019", area, strata, deal_props). A strata building is one propid:
 *   the layer holds the building's most recent unit sale, not each unit's.
 * - layer 5 "Urban Property Valuations": land values for five base dates
 *   (val1_bd/val1_lv ... val5_bd/val5_lv), prop_area, zone_desc, basis_desc.
 *
 * Nearby sales are market records for the valuation (WP4), not facts about the
 * property: they go to the market_sales table. The window is the last 24 months within
 * 1.5 km, widened to 2.5 km when that finds fewer than 20. The layer's sale_date is a
 * text date, so the server is asked for the calendar years the window touches and the
 * window is applied here. The layer does not say whether sale_date is the contract or
 * the settlement date, so it is stored as sale_date only.
 */

export const VALUATION_URL = "https://maps.six.nsw.gov.au/arcgis/rest/services/public/Valuation/MapServer";

export const NSW_VALUER_GENERAL_SOURCE: Source = {
  id: "nsw-valuer-general",
  name: "NSW Valuer General sales and land values (SIX Maps Valuation layers)",
  kind: "api",
  url: VALUATION_URL,
  licence_note:
    "Valuer General property sales and land value information: CC BY-NC-ND (design 6.3), fine for this personal demo; commercial use needs a PSI licence. Terms not re-read for WP1a.",
  tier: "official",
};

const ADAPTER_ID = "sales";
const NS = "sales";
const NEAR_M = 1500;
const WIDE_M = 2500;
const MIN_SALES = 20;
const WINDOW_MONTHS = 24;
const MAX_PAGES = 5;

const SALE_FIELDS = "OBJECTID,propid,dealing,house_no,street,suburb,postcode,price,sale_date,area,strata,deal_props";
const SaleSchema = z.looseObject({
  OBJECTID: z.number(),
  propid: z.number(),
  dealing: z.string().nullish(),
  house_no: z.string().nullish(),
  street: z.string().nullish(),
  suburb: z.string().nullish(),
  postcode: z.number().nullish(),
  price: z.number().nullish(),
  sale_date: z.string().nullish(),
  area: z.number().nullish(),
  strata: z.number().nullish(),
  deal_props: z.number().nullish(),
});
type Sale = z.infer<typeof SaleSchema>;

const VALUE_FIELDS =
  "propid,address,prop_area,zone_desc,basis_desc,val1_bd,val1_lv,val2_bd,val2_lv,val3_bd,val3_lv,val4_bd,val4_lv,val5_bd,val5_lv";
const ValuationSchema = z.looseObject({
  propid: z.number(),
  address: z.string().nullish(),
  prop_area: z.string().nullish(),
  zone_desc: z.string().nullish(),
  basis_desc: z.string().nullish(),
});
type Valuation = z.infer<typeof ValuationSchema> & Record<string, unknown>;

const SALES_KEYS = [
  "sales.history",
  "sales.land_value",
  "sales.land_value_history",
  "land.area",
  "strata.building_sales",
  "strata.building_land_values",
] as const;

export function createSalesAdapter(http: HttpCache): MarketAdapter {
  const collect = (property: Property, context?: AdapterContext) => collectSales(http, property, context);
  return {
    id: ADAPTER_ID,
    sources: [NSW_VALUER_GENERAL_SOURCE],
    marketSource: NSW_VALUER_GENERAL_SOURCE.id,
    produces: Object.fromEntries(SALES_KEYS.map((k) => [k, NSW_VALUER_GENERAL_SOURCE.id])),
    collect,
    fetch: async (property, context) => (await collect(property, context)).facts,
  };
}

// ------------------------------------------------------------------ parsing

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "5 September 2019" → "2019-09-05"; null when it is not that shape. */
export function parseVgDate(text: string | null | undefined): string | null {
  const m = /^\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s*$/.exec(text ?? "");
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  if (month < 0) return null;
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
}

/** " $647,000" → 647000. */
export function parseMoney(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const digits = text.replace(/[\s$,]/g, "");
  return /^\d+(\.\d+)?$/.test(digits) ? Number(digits) : null;
}

/** "689.4 square metres" → 689.4; "1.03 hectares" → 10300. */
export function parseArea(text: string | null | undefined): number | null {
  const m = /^\s*([\d.,]+)\s*(square metres|hectares)\s*$/i.exec(text ?? "");
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ""));
  return m[2]!.toLowerCase() === "hectares" ? round(n * 10_000) : n;
}

/** The first day of the window: the same calendar day 24 months before `now`. */
export function windowStart(now: Date, months = WINDOW_MONTHS): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate()));
  return d.toISOString().slice(0, 10);
}

function saleAddress(s: Sale): string {
  const place = [s.suburb, "NSW", s.postcode].filter((x) => x !== null && x !== undefined && x !== "").join(" ");
  return [[s.house_no, s.street].filter(Boolean).join(" "), place].filter(Boolean).join(", ");
}

// ------------------------------------------------------------------ requests

async function querySales(http: HttpCache, label: string, params: Record<string, string | number | boolean>) {
  const responses: CachedResponse[] = [];
  const features: { sale: Sale; point: LngLat | null; response: CachedResponse }[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = arcgisUrl(`${VALUATION_URL}/1`, "query", {
      ...params,
      outFields: SALE_FIELDS,
      returnGeometry: true,
      outSR: 4326,
      geometryPrecision: 6,
      orderByFields: "OBJECTID",
      ...(page > 0 ? { resultOffset: page * 1000 } : {}),
    });
    const response = await http.get(NS, url, page > 0 ? `${label} page ${page + 1}` : label);
    responses.push(response);
    const parsed = parseFeatures(response, SaleSchema);
    for (const f of parsed.features) {
      const point = typeof f.geometry?.x === "number" && typeof f.geometry.y === "number" ? { lng: f.geometry.x, lat: f.geometry.y } : null;
      features.push({ sale: f.attributes, point, response });
    }
    if (!parsed.exceededTransferLimit) break;
  }
  return { responses, features };
}

// ------------------------------------------------------------------ adapter

async function collectSales(
  http: HttpCache,
  property: Property,
  context?: AdapterContext,
): Promise<{ facts: Fact[]; marketSales: MarketSaleInput[] }> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const subject: LngLat = { lat: property.lat, lng: property.lng };
  const now = context?.now ?? new Date();
  const from = windowStart(now);
  const fact = factMaker(property.id, NSW_VALUER_GENERAL_SOURCE.id);
  const facts: Fact[] = [];

  // ---- the subject: its propid(s), last sale and land values
  const { propids, response: geocodeResponse } = await fetchPropids(http, property);
  const strata = property.type === "strata" || /\//.test(property.address.split(",")[0] ?? "");
  if (propids.length === 0) {
    const note = "The address has no NSW property id, so its Valuer General records cannot be found.";
    for (const key of SALES_KEYS) facts.push(fact.unknown(key, [cite(geocodeResponse)], note));
  } else {
    const idList = propids.join(",");
    const own = await querySales(http, `own ${property.slug}`, { where: `propid IN (${idList})` });
    const ownSales = uniqueBy(own.features, (f) => `${f.sale.propid} ${f.sale.dealing}`);
    const valuesUrl = arcgisUrl(`${VALUATION_URL}/5`, "query", { where: `propid IN (${idList})`, outFields: VALUE_FIELDS, returnGeometry: false });
    const valuesResponse = await http.get(NS, valuesUrl, `values ${property.slug}`);
    const values = uniqueBy(parseFeatures(valuesResponse, ValuationSchema).features, (f) => f.attributes.propid).map(
      (f) => f.attributes as Valuation,
    );
    if (strata) {
      facts.push(...strataFacts(fact, ownSales, own.responses[0]!, values, valuesResponse));
    } else {
      facts.push(...houseFacts(fact, ownSales, own.responses[0]!, values, valuesResponse));
    }
  }

  // ---- nearby sales in the window, for the market table
  const years: number[] = [];
  for (let y = Number(from.slice(0, 4)); y <= now.getUTCFullYear(); y++) years.push(y);
  const where = years.map((y) => `sale_date LIKE '% ${y}'`).join(" OR ");
  // A house's own sale is its history, not a comparable. A strata building's propid
  // covers every unit, so its unit sales stay.
  const subjectIds = new Set(strata ? [] : propids);
  const comparables = async (metres: number) =>
    (await nearbySales(http, property, subject, where, metres, from, now)).filter((n) => !subjectIds.has(n.sale.propid));
  let radius = NEAR_M;
  let nearby = await comparables(radius);
  if (nearby.length < MIN_SALES) {
    radius = WIDE_M;
    nearby = await comparables(radius);
  }
  return { facts, marketSales: nearby.map((n) => toMarketSale(property, n, radius)) };
}

interface Nearby {
  sale: Sale;
  point: LngLat | null;
  response: CachedResponse;
  date: string;
  distance: number;
}

async function nearbySales(
  http: HttpCache,
  property: Property,
  subject: LngLat,
  where: string,
  metres: number,
  from: string,
  now: Date,
): Promise<Nearby[]> {
  const { features } = await querySales(http, `near ${metres} ${property.slug}`, {
    where,
    ...pointGeometry(subject),
    ...withinMetres(metres),
    spatialRel: "esriSpatialRelIntersects",
  });
  const today = now.toISOString().slice(0, 10);
  const rows: Nearby[] = [];
  for (const f of features) {
    const date = parseVgDate(f.sale.sale_date);
    if (!date || date < from || date > today) continue;
    const distance = f.point ? haversineMetres(subject, f.point) : metres;
    rows.push({ ...f, date, distance });
  }
  // One sale can appear at several points (a strata building on two lots): keep the nearest.
  rows.sort((a, b) => a.distance - b.distance);
  return uniqueBy(rows, (r) => `${r.sale.propid} ${r.sale.dealing ?? r.sale.OBJECTID}`);
}

function toMarketSale(property: Property, n: Nearby, radius: number): MarketSaleInput {
  const s = n.sale;
  const notes: string[] = [];
  if ((s.deal_props ?? 1) > 1) notes.push(`One dealing for ${s.deal_props} properties: the price covers all of them.`);
  if (s.strata) notes.push("Strata: the Valuer General records one sale per building, its latest.");
  notes.push(`Found within ${radius / 1000} km.`);
  return {
    property_id: property.id,
    source_id: NSW_VALUER_GENERAL_SOURCE.id,
    address: saleAddress(s) || `propid ${s.propid}`,
    price: s.price && s.price > 0 ? s.price : null,
    contract_date: null,
    settlement_date: null,
    sale_date: n.date,
    area_m2: s.area && s.area > 0 ? s.area : null,
    strata: Boolean(s.strata),
    dealing_number: s.dealing ?? null,
    source_property_id: String(s.propid),
    distance_m: round(n.distance),
    lat: n.point?.lat ?? null,
    lng: n.point?.lng ?? null,
    captured_at: n.response.fetched_at,
    citations: toCitations([s.dealing ? cite(n.response, "dealing", s.dealing) : cite(n.response, "OBJECTID", s.OBJECTID)]),
    note: notes.join(" "),
  };
}

// ------------------------------------------------------------------ subject facts

type FactMaker = ReturnType<typeof factMaker>;

function landValues(v: Valuation): { base_date: string; land_value: number; raw: string; field: string }[] {
  const out: { base_date: string; land_value: number; raw: string; field: string }[] = [];
  for (let i = 1; i <= 5; i++) {
    const date = parseVgDate(v[`val${i}_bd`] as string | null);
    const raw = v[`val${i}_lv`];
    const amount = parseMoney(raw);
    if (date && amount !== null && typeof raw === "string") out.push({ base_date: date, land_value: amount, raw, field: `val${i}_lv` });
  }
  return out.sort((a, b) => b.base_date.localeCompare(a.base_date));
}

function houseFacts(
  fact: FactMaker,
  ownSales: { sale: Sale; response: CachedResponse }[],
  ownResponse: CachedResponse,
  values: Valuation[],
  valuesResponse: CachedResponse,
): Fact[] {
  const facts: Fact[] = [];
  const sales = ownSales
    .map(({ sale }) => ({ sale, date: parseVgDate(sale.sale_date) }))
    .filter((s): s is { sale: Sale; date: string } => s.date !== null);
  if (sales.length > 0) {
    facts.push(
      fact.value(
        "sales.history",
        sales.map(({ sale, date }) => ({ date, price: sale.price ?? null, dealing: sale.dealing ?? null, area_m2: sale.area ?? null })),
        sales.flatMap(({ sale }) => [cite(ownResponse, "sale_date", sale.sale_date), cite(ownResponse, "price", sale.price)]),
        { note: "The Valuer General layer holds only the last sale of each property; earlier sales are not in it." },
      ),
    );
  } else {
    facts.push(fact.unknown("sales.history", [cite(ownResponse)], "The Valuer General layer has no sale for this property id."));
  }

  const v = values[0];
  const history = v ? landValues(v) : [];
  const latest = history[0];
  if (v && latest) {
    facts.push(
      fact.value("sales.land_value", latest.land_value, [cite(valuesResponse, latest.field, latest.raw)], {
        unit: "AUD",
        note: `Land value at base date ${latest.base_date}. ${v.basis_desc ?? ""}`.trim(),
      }),
    );
    facts.push(
      fact.value(
        "sales.land_value_history",
        history.map(({ base_date, land_value }) => ({ base_date, land_value })),
        history.map((h) => cite(valuesResponse, h.field, h.raw)),
        { unit: "AUD" },
      ),
    );
    const area = parseArea(v.prop_area);
    if (area !== null) {
      facts.push(fact.value("land.area", area, [cite(valuesResponse, "prop_area", v.prop_area)], { unit: "m2", note: "Area on the Valuer General's land value record." }));
    } else {
      facts.push(fact.unknown("land.area", [cite(valuesResponse)], "The Valuer General record gives no area in square metres or hectares."));
    }
  } else {
    const note = "The Valuer General layer has no land value for this property id.";
    for (const key of ["sales.land_value", "sales.land_value_history", "land.area"] as const) facts.push(fact.unknown(key, [cite(valuesResponse)], note));
  }
  const notStrata = "Not a strata property.";
  facts.push(fact.unknown("strata.building_sales", [cite(ownResponse)], notStrata));
  facts.push(fact.unknown("strata.building_land_values", [cite(valuesResponse)], notStrata));
  return facts;
}

function strataFacts(
  fact: FactMaker,
  ownSales: { sale: Sale; response: CachedResponse }[],
  ownResponse: CachedResponse,
  values: Valuation[],
  valuesResponse: CachedResponse,
): Fact[] {
  const facts: Fact[] = [];
  const unitNote =
    "The Valuer General layer has one record per strata building (its latest unit sale and the whole site's land value), not one per unit, so this unit's own figures are not in it.";
  facts.push(fact.unknown("sales.history", [cite(ownResponse)], unitNote));
  facts.push(fact.unknown("sales.land_value", [cite(valuesResponse)], unitNote));
  facts.push(fact.unknown("sales.land_value_history", [cite(valuesResponse)], unitNote));
  facts.push(fact.unknown("land.area", [cite(valuesResponse)], unitNote));

  const sales = ownSales
    .map(({ sale }) => ({ sale, date: parseVgDate(sale.sale_date) }))
    .filter((s): s is { sale: Sale; date: string } => s.date !== null);
  if (sales.length > 0) {
    facts.push(
      fact.value(
        "strata.building_sales",
        sales.map(({ sale, date }) => ({ propid: sale.propid, unit: sale.house_no ?? null, date, price: sale.price ?? null, dealing: sale.dealing ?? null })),
        sales.map(({ sale }) => cite(ownResponse, "dealing", sale.dealing)),
        { note: "The latest unit sale the Valuer General holds for each strata building at the address." },
      ),
    );
  } else {
    facts.push(fact.unknown("strata.building_sales", [cite(ownResponse)], "No sale recorded for the strata buildings."));
  }
  if (values.length > 0) {
    facts.push(
      fact.value(
        "strata.building_land_values",
        values.map((v) => {
          const latest = landValues(v)[0];
          return {
            propid: v.propid,
            area_m2: parseArea(v.prop_area),
            land_value: latest?.land_value ?? null,
            base_date: latest?.base_date ?? null,
            basis: v.basis_desc ?? null,
          };
        }),
        values.flatMap((v) => {
          const latest = landValues(v)[0];
          return [cite(valuesResponse, "prop_area", v.prop_area), ...(latest ? [cite(valuesResponse, latest.field, latest.raw)] : [])];
        }),
        { unit: "AUD", note: "Land values of the whole strata site per building parcel; a unit's share follows its unit entitlement." },
      ),
    );
  } else {
    facts.push(fact.unknown("strata.building_land_values", [cite(valuesResponse)], "No land value recorded for the strata buildings."));
  }
  return facts;
}
