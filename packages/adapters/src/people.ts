import { z } from "zod";
import { parseAddress, type Fact, type FactKey, type Property, type Source } from "@ba/core";
import type { Adapter, AdapterContext } from "./adapter.ts";
import type { CachedResponse, HttpCache } from "./cache.ts";
import { arcgisUrl, parseFeatures, pointGeometry } from "./arcgis.ts";
import { cite, citeText, factMaker, round, type Cite } from "./facts-helper.ts";

/**
 * Who lives in the suburb, from the ABS 2021 Census through the ABS Data API (SDMX, no
 * key). The suburb is the ABS "Suburb and Locality" (SAL 2021) that contains the address
 * point, found on the ABS ASGS map service; its code then selects the rows of six
 * General Community Profile tables, one request each:
 *
 *   G01 population, G02 medians (age, household income, household size), G13 language
 *   used at home, G35 household composition, G36 dwelling structure, G37 tenure.
 *
 * Each request asks only for the SAL's cells (and only totals where a table also splits
 * by sex or English proficiency), so responses are a few kilobytes. Figures are the
 * 2021 Census as published; ABS perturbs small cells, so small counts are approximate.
 */

export const ABS_SAL_URL = "https://geo.abs.gov.au/arcgis/rest/services/ASGS2021/SAL/MapServer/0";
export const ABS_DATA_URL = "https://data.api.abs.gov.au/rest/data";

export const ABS_CENSUS_SOURCE: Source = {
  id: "abs-census-2021",
  name: "Australian Bureau of Statistics, 2021 Census General Community Profile (ABS Data API) and ASGS 2021 boundaries",
  kind: "api",
  url: "https://www.abs.gov.au/census",
  licence_note: 'CC BY 4.0 (ABS). Attribute as "Source: Australian Bureau of Statistics, Census of Population and Housing 2021". Terms not re-read for WP1a.',
  tier: "official",
};

const ADAPTER_ID = "people";
const NS = "people";

export const PEOPLE_KEYS = [
  "people.population",
  "people.median_age",
  "people.median_household_income",
  "people.household_composition",
  "people.dwelling_structure",
  "people.tenure",
  "people.languages",
] as const satisfies readonly FactKey[];

const SalSchema = z.looseObject({
  sal_code_2021: z.string(),
  sal_name_2021: z.string(),
  state_code_2021: z.string(),
});

export function createPeopleAdapter(http: HttpCache): Adapter {
  return {
    id: ADAPTER_ID,
    sources: [ABS_CENSUS_SOURCE],
    produces: Object.fromEntries(PEOPLE_KEYS.map((k) => [k, ABS_CENSUS_SOURCE.id])),
    fetch: (property, context) => fetchPeopleFacts(http, property, context),
  };
}

/** One observation of an SDMX-JSON data message: its codes and names by dimension. */
export interface SdmxCell {
  key: string;
  codes: Record<string, string>;
  names: Record<string, string>;
  value: number | null;
}

const SdmxDataSchema = z.looseObject({
  data: z.looseObject({
    dataSets: z.array(z.looseObject({ observations: z.record(z.string(), z.array(z.number().nullable())).optional() })),
    structure: z.looseObject({
      dimensions: z.looseObject({
        observation: z.array(z.looseObject({ id: z.string(), values: z.array(z.looseObject({ id: z.string(), name: z.string() })) })),
      }),
    }),
  }),
});

/** The cells of an SDMX-JSON data message requested with dimensionAtObservation=AllDimensions. */
export function sdmxCells(body: string): SdmxCell[] {
  const json = SdmxDataSchema.parse(JSON.parse(body));
  const dims = json.data.structure.dimensions.observation;
  const observations = json.data.dataSets[0]?.observations ?? {};
  return Object.entries(observations).map(([key, values]) => {
    const codes: Record<string, string> = {};
    const names: Record<string, string> = {};
    key.split(":").forEach((index, d) => {
      const dim = dims[d];
      const value = dim?.values[Number(index)];
      if (dim && value) {
        codes[dim.id] = value.id;
        names[dim.id] = value.name;
      }
    });
    return { key, codes, names, value: values[0] ?? null };
  });
}

/** The observation exactly as it appears in the response, for a quote. */
function cellQuote(response: CachedResponse, cell: SdmxCell): string | undefined {
  return new RegExp(`"${cell.key}":\\[[^\\]]*\\]`).exec(response.body)?.[0];
}

interface Table {
  response: CachedResponse;
  cells: SdmxCell[];
  /** The cell whose codes include all of `codes`, or undefined. */
  find(codes: Record<string, string>): SdmxCell | undefined;
  /** Its value, or null. */
  get(codes: Record<string, string>): number | null;
  /** Cites the cells used, each with its observation quoted and named. */
  cite(cells: readonly (SdmxCell | undefined)[]): Cite[];
}

async function fetchTable(http: HttpCache, table: string, key: string, sal: string): Promise<Table> {
  const url = `${ABS_DATA_URL}/ABS,C21_${table}_SAL,1.0.0/${key}?format=jsondata&dimensionAtObservation=AllDimensions`;
  const response = await http.get(NS, url, `${table}-sal-${sal}`, { accept: "application/vnd.sdmx.data+json, application/json;q=0.9" });
  const cells = sdmxCells(response.body);
  const find = (codes: Record<string, string>) => cells.find((c) => Object.entries(codes).every(([d, v]) => c.codes[d] === v));
  return {
    response,
    cells,
    find,
    get: (codes) => find(codes)?.value ?? null,
    cite: (used) =>
      used
        .filter((c): c is SdmxCell => c !== undefined)
        .map((c) => {
          const quote = cellQuote(response, c);
          const label = Object.entries(c.names)
            .filter(([d]) => !["REGION", "REGION_TYPE", "STATE", "TIME_PERIOD"].includes(d))
            .map(([, n]) => n)
            .join(", ");
          return quote ? citeText(response, quote, `C21_${table}_SAL: ${label}`) : { evidence: response, selector: `C21_${table}_SAL: ${label}` };
        }),
  };
}

const pct = (part: number | null, whole: number | null) => (part === null || !whole ? null : round((part / whole) * 100, 1));

/** Language codes that are groups or remainders, not one language. */
function isSpecificLanguage(cell: SdmxCell): boolean {
  const code = cell.codes.LANP ?? "";
  const name = cell.names.LANP ?? "";
  return !["_T", "O_T", "_N", "_O"].includes(code) && !code.endsWith("_O") && !/: Total$/.test(name);
}

async function fetchPeopleFacts(http: HttpCache, property: Property, context?: AdapterContext): Promise<Fact[]> {
  if (property.lat === null || property.lng === null) {
    throw new Error(`${property.slug} has no address point; run \`ba property add\` first.`);
  }
  const fact = factMaker(property.id, ABS_CENSUS_SOURCE.id, context?.now.toISOString());
  const salUrl = arcgisUrl(ABS_SAL_URL, "query", {
    ...pointGeometry({ lat: property.lat, lng: property.lng }),
    spatialRel: "esriSpatialRelIntersects",
    outFields: "sal_code_2021,sal_name_2021,state_code_2021",
    returnGeometry: false,
  });
  const salResponse = await http.get(NS, salUrl, "sal-at-point");
  const sal = parseFeatures(salResponse, SalSchema).features[0]?.attributes;
  if (!sal) {
    return PEOPLE_KEYS.map((k) => fact.unknown(k, [cite(salResponse)], "The ABS suburb (SAL 2021) layer has no area at the address point."));
  }
  const code = sal.sal_code_2021;
  const state = sal.state_code_2021;
  const salCite = cite(salResponse, "sal_code_2021", code);
  const area = `${sal.sal_name_2021} (ABS SAL ${code})`;
  const suburb = parseAddress(property.address).suburb;
  const sameName = sal.sal_name_2021.replace(/\s*\([A-Za-z. ]+\)$/, "").toLowerCase() === suburb.toLowerCase();
  const confidence = sameName ? "high" : "medium";
  const where = `${area}, 2021 Census${sameName ? "" : `; the address says ${suburb}, but its point lies in this ABS suburb`}`;
  const region = `${code}.SAL.${state}`;

  const [g01, g02, g13, g35, g36, g37] = await Promise.all([
    fetchTable(http, "G01", `3.P_1.${region}`, code),
    fetchTable(http, "G02", `.${region}`, code),
    fetchTable(http, "G13", `3.._T.${region}`, code),
    fetchTable(http, "G35", `..${region}`, code),
    fetchTable(http, "G36", `.D.${region}`, code),
    fetchTable(http, "G37", `._T.${region}`, code),
  ]);
  const facts: Fact[] = [];
  const scalar = (key: FactKey, table: Table, codes: Record<string, string>, what: string, unit: string) => {
    const cell = table.find(codes);
    facts.push(
      cell?.value != null
        ? fact.value(key, cell.value, [...table.cite([cell]), salCite], { unit, confidence, note: `${what}, ${where}.` })
        : fact.unknown(key, [cite(table.response), salCite], `The ABS table has no ${what.toLowerCase()} for ${area}.`),
    );
  };
  scalar("people.population", g01, { SEXP: "3", PCHAR: "P_1" }, "Usual residents", "persons");
  scalar("people.median_age", g02, { MEDAVG: "1" }, "Median age of residents", "years");
  scalar("people.median_household_income", g02, { MEDAVG: "4" }, "Median total household income", "AUD/week");

  // Household composition: family, lone person (one-person households) and group households.
  {
    const total = g35.find({ NPRD: "_T", HHCD: "_T" });
    const family = g35.find({ NPRD: "_T", HHCD: "1_2" });
    const nonFamily = g35.find({ NPRD: "_T", HHCD: "3" });
    const lone = g35.find({ NPRD: "1", HHCD: "3" });
    const size = g02.find({ MEDAVG: "8" });
    if (total?.value && family?.value != null && nonFamily?.value != null && lone?.value != null) {
      const group = nonFamily.value - lone.value;
      facts.push(
        fact.value(
          "people.household_composition",
          {
            area,
            households: total.value,
            family: family.value,
            lone_person: lone.value,
            group,
            family_pct: pct(family.value, total.value),
            lone_person_pct: pct(lone.value, total.value),
            group_pct: pct(group, total.value),
            average_household_size: size?.value ?? null,
          },
          [...g35.cite([total, family, nonFamily, lone]), ...g02.cite([size]), salCite],
          {
            confidence,
            note: `Occupied private dwellings by household type, ${where}. Lone person = one-person households; group = other non-family households.`,
          },
        ),
      );
    } else facts.push(fact.unknown("people.household_composition", [cite(g35.response), salCite], `The ABS table has no household composition for ${area}.`));
  }

  // Dwelling structure, as shares of occupied private dwellings.
  {
    const parts = {
      separate_house: g36.find({ DWTSTRD: "11" }),
      semi_terrace_townhouse: g36.find({ DWTSTRD: "2" }),
      flat_apartment: g36.find({ DWTSTRD: "3" }),
      other: g36.find({ DWTSTRD: "9" }),
      not_stated: g36.find({ DWTSTRD: "_N" }),
    };
    const total = g36.find({ DWTSTRD: "OCC" });
    if (total?.value && parts.separate_house?.value != null) {
      const value: Record<string, unknown> = { area, occupied_dwellings: total.value };
      for (const [name, cell] of Object.entries(parts)) {
        value[name] = cell?.value ?? null;
        value[`${name}_pct`] = pct(cell?.value ?? null, total.value);
      }
      facts.push(
        fact.value("people.dwelling_structure", value as NonNullable<Fact["value"]>, [...g36.cite([total, ...Object.values(parts)]), salCite], {
          confidence,
          note: `Occupied private dwellings by structure, ${where}. Semi = semi-detached, row or terrace house, townhouse.`,
        }),
      );
    } else facts.push(fact.unknown("people.dwelling_structure", [cite(g36.response), salCite], `The ABS table has no dwelling structure for ${area}.`));
  }

  // Tenure: owners (outright or with a mortgage) and renters.
  {
    const total = g37.find({ TENLLD: "_T" });
    const outright = g37.find({ TENLLD: "1" });
    const mortgage = g37.find({ TENLLD: "2" });
    const rented = g37.find({ TENLLD: "R_T" });
    const other = g37.find({ TENLLD: "9" });
    const notStated = g37.find({ TENLLD: "_N" });
    if (total?.value && outright?.value != null && mortgage?.value != null && rented?.value != null) {
      facts.push(
        fact.value(
          "people.tenure",
          {
            area,
            occupied_dwellings: total.value,
            owned_outright: outright.value,
            owned_with_mortgage: mortgage.value,
            rented: rented.value,
            other: other?.value ?? null,
            not_stated: notStated?.value ?? null,
            owner_pct: pct(outright.value + mortgage.value, total.value),
            renter_pct: pct(rented.value, total.value),
          },
          [...g37.cite([total, outright, mortgage, rented, other, notStated]), salCite],
          { confidence, note: `Occupied private dwellings by tenure, ${where}.` },
        ),
      );
    } else facts.push(fact.unknown("people.tenure", [cite(g37.response), salCite], `The ABS table has no tenure for ${area}.`));
  }

  // Languages used at home: the five most common, and Mandarin and Cantonese.
  {
    const total = g13.find({ SEXP: "3", LANP: "_T", ENGLP: "_T" });
    const languages = g13.cells.filter((c) => c.codes.SEXP === "3" && c.codes.ENGLP === "_T" && c.value !== null && isSpecificLanguage(c));
    const top = [...languages].sort((a, b) => b.value! - a.value! || a.key.localeCompare(b.key)).slice(0, 5);
    const mandarin = g13.find({ SEXP: "3", LANP: "7104", ENGLP: "_T" });
    const cantonese = g13.find({ SEXP: "3", LANP: "7101", ENGLP: "_T" });
    const notStated = g13.find({ SEXP: "3", LANP: "_N", ENGLP: "_T" });
    if (total?.value && top.length > 0) {
      const label = (c: SdmxCell) => (c.codes.LANP === "1" ? "English only" : c.names.LANP!.replace(/^[^:]+: /, ""));
      facts.push(
        fact.value(
          "people.languages",
          {
            area,
            persons: total.value,
            top: top.map((c) => ({ language: label(c), persons: c.value, pct: pct(c.value, total.value) })),
            mandarin_pct: pct(mandarin?.value ?? null, total.value),
            cantonese_pct: pct(cantonese?.value ?? null, total.value),
            not_stated_pct: pct(notStated?.value ?? null, total.value),
          },
          [...g13.cite([total, ...top, mandarin, cantonese, notStated]), salCite],
          {
            confidence,
            note: `Language used at home, share of usual residents, ${where}. Only the languages the Census table lists one by one are ranked; groups ("Chinese: Total") and "other" are not.`,
          },
        ),
      );
    } else facts.push(fact.unknown("people.languages", [cite(g13.response), salCite], `The ABS table has no languages for ${area}.`));
  }
  return facts;
}

