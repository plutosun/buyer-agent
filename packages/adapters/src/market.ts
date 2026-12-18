import { readFile } from "node:fs/promises";
import type { Fact, Property, Source } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { HttpCache } from "./cache.ts";
import { parseCsvLine } from "./crime.ts";
import { DATASETS, missingDownloadNote, type Download } from "./downloads.ts";
import { citeText, factMaker, type Evidence } from "./facts-helper.ts";
import { readXlsx } from "./xlsx.ts";

/**
 * Market conditions around the property. They describe an area, not the property, so
 * every value names its area:
 *
 * - market.cash_rate (Australia): the RBA cash rate target from statistical table F1
 *   (f1-data.csv, one request, the same for every property), with its changes in the
 *   12 months before today.
 * - market.rent_median (the property's postcode): the median weekly rent of the bonds
 *   lodged with NSW Fair Trading in the latest month, by dwelling type and bedrooms, from
 *   the monthly lodgements workbook fetched by `ba data fetch rental-bond`. One month of
 *   new leases, not all rents; groups with few bonds are noisy, so each carries its count.
 */

export const RBA_F1_URL = "https://www.rba.gov.au/statistics/tables/csv/f1-data.csv";

export const RBA_SOURCE: Source = {
  id: "rba",
  name: "Reserve Bank of Australia statistical table F1 (interest rates and yields, money market)",
  kind: "api",
  url: "https://www.rba.gov.au/statistics/tables/",
  licence_note: "CC BY 4.0 (RBA website material, except where noted). Terms not re-read for WP1a.",
  tier: "official",
};

export const NSW_RENTAL_BOND_SOURCE: Source = {
  id: "nsw-rental-bonds",
  name: "NSW Fair Trading residential rental bond lodgements (monthly workbook)",
  kind: "document",
  url: DATASETS["rental-bond"]!.url,
  licence_note: `${DATASETS["rental-bond"]!.licence}. Terms not re-read for WP1a.`,
  tier: "official",
};

const ADAPTER_ID = "market";
const NS = "market";

export function createMarketAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [RBA_SOURCE, NSW_RENTAL_BOND_SOURCE],
    produces: { "market.cash_rate": RBA_SOURCE.id, "market.rent_median": NSW_RENTAL_BOND_SOURCE.id },
    fetch: (property, context) => fetchMarketFacts(http, property, context),
  };
}

async function fetchMarketFacts(http: HttpCache, property: Property, context?: AdapterContext): Promise<Fact[]> {
  if (!context) throw new Error("The market adapter reads downloaded files and needs the adapter context.");
  const facts: Fact[] = [await cashRate(http, property, context.now)];
  const bondFact = factMaker(property.id, NSW_RENTAL_BOND_SOURCE.id, context.now.toISOString());
  const postcode = context.facts.find((f) => f.key === "address.postcode" && typeof f.value === "string")?.value as string | undefined;
  const bonds = await context.downloads.get("rental-bond");
  if (!bonds) facts.push(bondFact.unknown("market.rent_median", [], missingDownloadNote("rental-bond")));
  else if (!postcode) facts.push(bondFact.unknown("market.rent_median", [], "The property has no address.postcode fact yet; run `ba property add` first."));
  else facts.push(await rentMedians(bondFact, bonds, postcode));
  return facts;
}

// ------------------------------------------------------------------ cash rate

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "04-Nov-2026" as 2026-11-04, or null. */
export function parseRbaDate(text: string): string | null {
  const m = /^(\d{2})-([A-Z][a-z]{2})-(\d{4})$/.exec(text);
  const month = m ? MONTHS.indexOf(m[2]!) : -1;
  return m && month >= 0 ? `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1]}` : null;
}

async function cashRate(http: HttpCache, property: Property, now: Date): Promise<Fact> {
  const fact = factMaker(property.id, RBA_SOURCE.id, now.toISOString());
  const response = await http.get(NS, RBA_F1_URL, "rba-f1", { accept: "text/csv, */*;q=0.5" });
  const lines = response.body.replace(/^\uFEFF/, "").split(/\r?\n/);
  const titles = parseCsvLine(lines.find((l) => l.startsWith("Title,")) ?? "");
  const rateCol = titles.indexOf("Cash Rate Target");
  const changeCol = titles.indexOf("Change in the Cash Rate Target");
  if (rateCol < 0 || changeCol < 0) {
    return fact.unknown("market.cash_rate", [{ evidence: response }], "Table F1 has no Cash Rate Target column; the RBA may have changed its layout.");
  }
  const rows = lines
    .map((line) => ({ line, fields: parseCsvLine(line) }))
    .map((r) => ({ ...r, date: parseRbaDate(r.fields[0] ?? "") }))
    .filter((r): r is typeof r & { date: string } => r.date !== null);
  const rated = rows.filter((r) => (r.fields[rateCol] ?? "") !== "");
  const latest = rated.at(-1);
  if (!latest) return fact.unknown("market.cash_rate", [{ evidence: response }], "Table F1 has no cash rate values.");
  const from = new Date(now);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  const since = from.toISOString().slice(0, 10);
  // A change is a day whose target differs from the day before. The table's own "change"
  // column is not relied on: it is blank for some changes (30 Sep 2026, 4.35 to 4.60).
  const changes = rated
    .map((r, i) => ({ row: r, rate: Number(r.fields[rateCol]), before: i > 0 ? Number(rated[i - 1]!.fields[rateCol]) : null }))
    .filter((c) => c.row.date >= since && c.before !== null && c.rate !== c.before);
  const blank = changes.filter((c) => (c.row.fields[changeCol] ?? "") === "").map((c) => c.row.date);
  const prefix = (r: (typeof rows)[number]) => r.fields.slice(0, Math.max(rateCol, changeCol) + 1).join(",");
  return fact.value(
    "market.cash_rate",
    {
      area: "Australia",
      rate_pct: Number(latest.fields[rateCol]),
      as_of: latest.date,
      changes_12m: changes.map((c) => ({ date: c.row.date, change_pct_points: Number((c.rate - c.before!).toFixed(2)), rate_pct: c.rate })),
    },
    [citeText(response, prefix(latest), `F1 Cash Rate Target, ${latest.fields[0]}`), ...changes.map((c) => citeText(response, prefix(c.row), `F1 change on ${c.row.fields[0]}`))],
    {
      note:
        `The RBA cash rate target on ${latest.date}, and every change since ${since}.` +
        (blank.length ? ` The table's change column is blank on ${blank.join(", ")}; those changes are read from the target itself.` : ""),
    },
  );
}

// ------------------------------------------------------------------ rents

export const DWELLING_TYPES: Record<string, string> = { H: "House", F: "Flat/unit", T: "Terrace/townhouse/semi", O: "Other", U: "Unknown" };

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Bedrooms in number order, "U" (unknown) last. */
const bedroomOrder = (beds: string) => (/^\d+$/.test(beds) ? Number(beds) : Number.MAX_SAFE_INTEGER);

/** An Excel date serial (days since 1899-12-30) as an ISO date. */
export function excelDate(serial: number): string {
  return new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000).toISOString().slice(0, 10);
}

async function rentMedians(fact: ReturnType<typeof factMaker>, download: Download, postcode: string): Promise<Fact> {
  const sheets = readXlsx(await readFile(download.path));
  const sheet = sheets.find((s) => s.rows.some((r) => r[0] === "Lodgement Date"));
  if (!sheet) throw new Error(`${download.path} has no sheet with a "Lodgement Date" column.`);
  const headerRow = sheet.rows.findIndex((r) => r[0] === "Lodgement Date");
  const col = (name: string) => sheet.rows[headerRow]!.indexOf(name);
  const [cDate, cPostcode, cType, cBeds, cRent] = ["Lodgement Date", "Postcode", "Dwelling Type", "Bedrooms", "Weekly Rent"].map(col) as [number, number, number, number, number];
  const rows = sheet.rows.slice(headerRow + 1).filter((r) => r[cPostcode] === postcode && /^\d+(\.\d+)?$/.test(r[cRent] ?? ""));
  const evidence: Evidence = {
    url: download.meta.url,
    fetched_at: download.meta.fetched_at,
    body: [sheet.name, sheet.rows[headerRow]!.join("\t"), ...rows.map((r) => r.join("\t"))].join("\n"),
  };
  const selector = `sheet "${sheet.name}": the ${rows.length} bonds with postcode ${postcode}`;
  if (rows.length === 0) return fact.unknown("market.rent_median", [{ evidence, selector }], `No bonds lodged for postcode ${postcode} in ${sheet.name}.`);

  const dates = rows.map((r) => Number(r[cDate])).filter((n) => Number.isFinite(n) && n > 0);
  const groups = new Map<string, { dwelling_type: string; bedrooms: string; rents: number[] }>();
  for (const r of rows) {
    const type = DWELLING_TYPES[r[cType] ?? ""] ?? r[cType] ?? "Unknown";
    const beds = r[cBeds] ?? "U";
    const key = `${type}\t${beds}`;
    const group = groups.get(key) ?? { dwelling_type: type, bedrooms: beds, rents: [] };
    group.rents.push(Number(r[cRent]));
    groups.set(key, group);
  }
  const typeOrder = Object.values(DWELLING_TYPES);
  const byType = [...groups.values()]
    .sort((a, b) => typeOrder.indexOf(a.dwelling_type) - typeOrder.indexOf(b.dwelling_type) || bedroomOrder(a.bedrooms) - bedroomOrder(b.bedrooms))
    .map((g) => ({ dwelling_type: g.dwelling_type, bedrooms: /^\d+$/.test(g.bedrooms) ? Number(g.bedrooms) : null, median_weekly_rent: median(g.rents), bonds: g.rents.length }));
  return fact.value(
    "market.rent_median",
    {
      area: `postcode ${postcode}`,
      period: dates.length ? `${excelDate(Math.min(...dates))} to ${excelDate(Math.max(...dates))}` : sheet.name,
      all: { median_weekly_rent: median(rows.map((r) => Number(r[cRent]))), bonds: rows.length },
      by_type: byType,
    },
    [citeText(evidence, sheet.name, selector)],
    {
      method: "document_extract",
      unit: "AUD/week",
      note: `Median weekly rent of the bonds lodged with NSW Fair Trading for postcode ${postcode} in one month (${sheet.name}). New leases only; groups with few bonds are noisy.`,
    },
  );
}
