import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { parseAddress, type Fact, type Property, type Source } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import { DATASETS, missingDownloadNote, type Download } from "./downloads.ts";
import { citeText, factMaker, round, type Evidence } from "./facts-helper.ts";
import { readXlsx } from "./xlsx.ts";
import { readZip } from "./zip.ts";

/**
 * Recorded crime from BOCSAR open data, both fetched by `ba data fetch`:
 *
 * - bocsar-suburb: SuburbData.zip, one CSV of incidents by suburb, offence category and
 *   subcategory, one column per month since Jan 1995 (436 MB unzipped, so it is
 *   streamed). The last 24 months of the file are compared with the 24 before, for the
 *   main offence groups. The window ends at the file's last month, not today.
 * - bocsar-lga-rankings: LgaRankings_27_Offences.xlsx, one sheet per offence, one row per
 *   LGA with number, rate per 100,000 and rank for each Oct-Sep year, and a Total NSW
 *   row. The latest year's LGA rate is set against the NSW rate. Rank 1 is the highest
 *   rate: the workbook does not say so, but in the file fetched in Dec 2026 rank 1 is the
 *   LGA with the highest rate in each sheet checked. LGAs under 3,000 people are not
 *   ranked ("nc").
 */

export const BOCSAR_SOURCE: Source = {
  id: "bocsar",
  name: "NSW Bureau of Crime Statistics and Research open data (suburb incidents, LGA rankings)",
  kind: "document",
  url: "https://bocsar.nsw.gov.au/statistics-dashboards/open-datasets.html",
  licence_note: `${DATASETS["bocsar-suburb"]!.licence}. Acknowledge as "Source: NSW Bureau of Crime Statistics and Research". Terms not re-read for WP1a.`,
  tier: "official",
};

const ADAPTER_ID = "crime";
const WINDOW = 24;

/** The main groups compared for the suburb: a whole category, or one subcategory. */
export const SUBURB_GROUPS: readonly { label: string; category: string; subcategory?: string }[] = [
  { label: "Domestic violence related assault", category: "Assault", subcategory: "Domestic violence related assault" },
  { label: "Non-domestic violence related assault", category: "Assault", subcategory: "Non-domestic violence related assault" },
  { label: "Sexual offences", category: "Sexual offences" },
  { label: "Robbery", category: "Robbery" },
  { label: "Break and enter dwelling", category: "Theft", subcategory: "Break and enter dwelling" },
  { label: "Motor vehicle theft", category: "Theft", subcategory: "Motor vehicle theft" },
  { label: "Steal from motor vehicle", category: "Theft", subcategory: "Steal from motor vehicle" },
  { label: "Steal from dwelling", category: "Theft", subcategory: "Steal from dwelling" },
  { label: "Malicious damage to property", category: "Malicious damage to property" },
  { label: "Intimidation, stalking and harassment", category: "Intimidation, stalking and harassment" },
  { label: "Drug offences", category: "Drug offences" },
];

/** The LGA ranking sheets reported. */
export const LGA_OFFENCES = [
  "Assault - domestic violence",
  "Assault - non-domestic violence",
  "Sexual Offences",
  "Robbery",
  "Break and enter dwelling",
  "Motor vehicle theft",
  "Steal from motor vehicle",
  "Steal from dwelling",
  "Malicious damage to property",
] as const;

export function createCrimeAdapter(): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [BOCSAR_SOURCE],
    produces: { "safety.crime_trend": BOCSAR_SOURCE.id, "safety.crime_rate": BOCSAR_SOURCE.id },
    fetch: (property, context) => fetchCrimeFacts(property, context),
  };
}

async function fetchCrimeFacts(property: Property, context?: AdapterContext): Promise<Fact[]> {
  if (!context) throw new Error("The crime adapter reads downloaded files and needs the adapter context.");
  const fact = factMaker(property.id, BOCSAR_SOURCE.id, context.now.toISOString());
  const facts: Fact[] = [];

  const suburbFile = await context.downloads.get("bocsar-suburb");
  const suburb = parseAddress(property.address).suburb;
  facts.push(
    suburbFile
      ? await suburbTrend(fact, suburbFile, suburb)
      : fact.unknown("safety.crime_trend", [], missingDownloadNote("bocsar-suburb")),
  );

  const rankings = await context.downloads.get("bocsar-lga-rankings");
  const lga = context.facts.find((f) => f.key === "address.lga" && typeof f.value === "string")?.value as string | undefined;
  if (!rankings) facts.push(fact.unknown("safety.crime_rate", [], missingDownloadNote("bocsar-lga-rankings")));
  else if (!lga) facts.push(fact.unknown("safety.crime_rate", [], "The property has no address.lga fact yet; run `ba property add` first."));
  else facts.push(await lgaRates(fact, rankings, lga));
  return facts;
}

// ------------------------------------------------------------------ suburb trend

/** One CSV line into fields (quoted fields may hold commas; "" is a quote). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(field);
      field = "";
    } else field += ch;
  }
  out.push(field);
  return out;
}

type Maker = ReturnType<typeof factMaker>;

async function suburbTrend(fact: Maker, download: Download, suburb: string): Promise<Fact> {
  const zip = readZip(await readFile(download.path));
  const entry = [...zip.values()].find((e) => e.name.toLowerCase().endsWith(".csv"));
  if (!entry) throw new Error(`No CSV in ${download.path}`);
  const want = suburb.toLowerCase();
  let header: string[] | null = null;
  let headerLine = "";
  const rows: { line: string; fields: string[] }[] = [];
  for await (const line of createInterface({ input: entry.stream(), crlfDelay: Infinity })) {
    if (!header) {
      header = parseCsvLine(line);
      headerLine = line;
      continue;
    }
    // Cheap test before parsing: the suburb is the first, quoted field.
    if (!line.toLowerCase().startsWith(`"${want}",`)) continue;
    rows.push({ line, fields: parseCsvLine(line) });
  }
  if (!header) throw new Error(`${entry.name} is empty.`);
  const months = header.length - 3;
  const evidence: Evidence = { url: download.meta.url, fetched_at: download.meta.fetched_at, body: [headerLine, ...rows.map((r) => r.line)].join("\n") };
  if (rows.length === 0 || months < WINDOW * 2) {
    return fact.unknown(
      "safety.crime_trend",
      [{ evidence, selector: entry.name }],
      rows.length === 0 ? `BOCSAR's suburb file has no rows for "${suburb}".` : `BOCSAR's suburb file has fewer than ${WINDOW * 2} months.`,
    );
  }
  const last = header.slice(header.length - WINDOW);
  const prior = header.slice(header.length - WINDOW * 2, header.length - WINDOW);
  const sum = (fields: string[], from: number, to: number) => fields.slice(from, to).reduce((s, v) => s + (Number(v) || 0), 0);
  const groups = SUBURB_GROUPS.map((g) => {
    const matching = rows.filter((r) => r.fields[1] === g.category && (g.subcategory === undefined || r.fields[2] === g.subcategory));
    const lastN = matching.reduce((s, r) => s + sum(r.fields, header!.length - WINDOW, header!.length), 0);
    const priorN = matching.reduce((s, r) => s + sum(r.fields, header!.length - WINDOW * 2, header!.length - WINDOW), 0);
    return { group: g.label, last_24m: lastN, prior_24m: priorN, change_pct: priorN > 0 ? round(((lastN - priorN) / priorN) * 100) : null };
  });
  const total = (from: number, to: number) => rows.reduce((s, r) => s + sum(r.fields, from, to), 0);
  const all = { group: "All recorded offences", last_24m: total(header.length - WINDOW, header.length), prior_24m: total(header.length - WINDOW * 2, header.length - WINDOW) };
  const suburbName = rows[0]!.fields[0]!;
  return fact.value(
    "safety.crime_trend",
    {
      suburb: suburbName,
      last_period: `${last[0]} to ${last.at(-1)}`,
      prior_period: `${prior[0]} to ${prior.at(-1)}`,
      groups: [...groups, { ...all, change_pct: all.prior_24m > 0 ? round(((all.last_24m - all.prior_24m) / all.prior_24m) * 100) : null }],
    },
    [citeText(evidence, `"${suburbName}","`, `${entry.name}: the ${rows.length} rows for ${suburbName}`), citeText(evidence, `"${last.at(-1)}"`, `${entry.name}: header`)],
    {
      method: "document_extract",
      note: `Incidents recorded by NSW Police in ${suburbName}: the last ${WINDOW} months of BOCSAR's file against the ${WINDOW} before. Counts, not rates; small numbers swing a lot.`,
    },
  );
}

// ------------------------------------------------------------------ LGA rates

/** "City Of Parramatta" and "Parramatta" are the same LGA. */
export function lgaKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(city|municipality|shire|council|of|the)\b/g, "")
    .replace(/[^a-z]/g, "");
}

async function lgaRates(fact: Maker, download: Download, lga: string): Promise<Fact> {
  const sheets = readXlsx(await readFile(download.path));
  const want = lgaKey(lga);
  const offences: { offence: string; number: number | null; rate_per_100k: number | null; nsw_rate_per_100k: number | null; ratio_to_nsw: number | null; rank: number | null; ranked_lgas: number }[] = [];
  const quotes: { text: string; selector: string }[] = [];
  let period: string | null = null;
  let lgaName: string | null = null;
  const bodies: string[] = [];
  for (const name of LGA_OFFENCES) {
    const sheet = sheets.find((s) => s.name === name);
    if (!sheet) continue;
    const headerRow = sheet.rows.findIndex((r) => r[0] === "Local Government Area");
    if (headerRow < 1) continue;
    const periods = sheet.rows[headerRow - 1]!;
    const width = sheet.rows[headerRow]!.length;
    // The latest year is the last Number / Rate / Rank triple.
    const rateCol = width - 2;
    const rowIndex = sheet.rows.findIndex((r, i) => i > headerRow && r[0] !== undefined && lgaKey(r[0]) === want);
    const nswIndex = sheet.rows.findIndex((r) => /^Total NSW/.test(r[0] ?? ""));
    if (rowIndex < 0 || nswIndex < 0) continue;
    const rankedLgas = sheet.rows.filter((r, i) => i > headerRow && i !== nswIndex && /^\d+$/.test(r[rateCol + 1] ?? "")).length;
    const row = sheet.rows[rowIndex]!;
    const nsw = sheet.rows[nswIndex]!;
    period ??= periods[rateCol - 1] || null;
    lgaName ??= row[0]!;
    const num = (v: string | undefined) => (v !== undefined && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);
    const rate = num(row[rateCol]);
    const nswRate = num(nsw[rateCol]);
    offences.push({
      offence: name,
      number: num(row[rateCol - 1]),
      rate_per_100k: rate === null ? null : round(rate, 1),
      nsw_rate_per_100k: nswRate === null ? null : round(nswRate, 1),
      ratio_to_nsw: rate !== null && nswRate ? round(rate / nswRate, 2) : null,
      rank: num(row[rateCol + 1]),
      ranked_lgas: rankedLgas,
    });
    bodies.push(`${name}\n${row.join("\t")}\n${nsw.join("\t")}`);
    if (row[rateCol]) quotes.push({ text: row[rateCol]!, selector: `sheet "${name}", row ${rowIndex + 1} (${row[0]}), ${periods[rateCol - 1] ?? "latest year"} rate` });
  }
  const evidence: Evidence = { url: download.meta.url, fetched_at: download.meta.fetched_at, body: bodies.join("\n") };
  if (offences.length === 0) {
    return fact.unknown("safety.crime_rate", [{ evidence }], `BOCSAR's LGA rankings have no row for "${lga}".`);
  }
  return fact.value(
    "safety.crime_rate",
    { lga: lgaName, period, offences },
    quotes.map((q) => citeText(evidence, q.text, q.selector)),
    {
      method: "document_extract",
      note: `Recorded incidents per 100,000 people in the ${lgaName} LGA against the NSW rate, for ${period}. Rank among NSW LGAs, 1 = highest rate.`,
    },
  );
}
