import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOCSAR_SOURCE, DownloadStore, createCrimeAdapter, lgaKey, parseCsvLine, readZip, writeZip } from "../src/index.ts";
import { DOWNLOAD_FIXTURES, NOW, addressFacts, byKey, context, demoProperty, expectSourcedFacts } from "./helpers.ts";

const SUBURB_ZIP = join(DOWNLOAD_FIXTURES, "bocsar-suburb", "SuburbData.zip");
const RANKINGS = join(DOWNLOAD_FIXTURES, "bocsar-lga-rankings", "LgaRankings_27_Offences.xlsx");
const meta = (dataset: string) => JSON.parse(readFileSync(join(DOWNLOAD_FIXTURES, dataset, "meta.json"), "utf8")) as { url: string; file: string };

/** The two downloads as the text their quotes come from. */
function responses() {
  const text = (file: string) => [...readZip(readFileSync(file)).values()].map((e) => e.read().toString("utf8")).join("\n");
  return new Map([
    [meta("bocsar-suburb").url, { body: text(SUBURB_ZIP) }],
    [meta("bocsar-lga-rankings").url, { body: text(RANKINGS) }],
  ]);
}

interface Trend {
  suburb: string;
  last_period: string;
  prior_period: string;
  groups: { group: string; last_24m: number; prior_24m: number; change_pct: number | null }[];
}
interface Rates {
  lga: string;
  period: string;
  offences: { offence: string; number: number; rate_per_100k: number; nsw_rate_per_100k: number; ratio_to_nsw: number; rank: number; ranked_lgas: number }[];
}
const group = (trend: Trend, name: string) => trend.groups.find((g) => g.group === name)!;

describe("CSV lines", () => {
  it("splits on commas outside quotes and unescapes doubled quotes", () => {
    expect(parseCsvLine('"Silverwater (Parramatta)","Theft","Steal, from ""dwelling""","3",""')).toEqual([
      "Silverwater (Parramatta)",
      "Theft",
      'Steal, from "dwelling"',
      "3",
      "",
    ]);
  });
});

describe("LGA names", () => {
  it("matches the council's name to BOCSAR's", () => {
    expect(lgaKey("City Of Parramatta")).toBe(lgaKey("Parramatta"));
    expect(lgaKey("The Hills Shire Council")).toBe(lgaKey("The Hills Shire"));
    expect(lgaKey("Campbelltown")).not.toBe(lgaKey("Camden"));
  });
});

describe("crime adapter", () => {
  it("compares the suburb's last 24 months with the 24 before, ending at the file's last month", async () => {
    const facts = await createCrimeAdapter().fetch(demoProperty("bradbury"), context("bradbury"));
    const f = byKey(facts);
    const trend = f["safety.crime_trend"]!.value as unknown as Trend;
    expect(trend.suburb).toBe("Bradbury");
    expect(trend.last_period).toBe("Oct 2024 to Sep 2026");
    expect(trend.prior_period).toBe("Oct 2022 to Sep 2024");
    expect(group(trend, "Domestic violence related assault")).toEqual({ group: "Domestic violence related assault", last_24m: 145, prior_24m: 122, change_pct: 19 });
    expect(group(trend, "Break and enter dwelling")).toEqual({ group: "Break and enter dwelling", last_24m: 23, prior_24m: 41, change_pct: -44 });
    expect(group(trend, "Sexual offences")).toMatchObject({ last_24m: 49, prior_24m: 76 });
    expect(group(trend, "All recorded offences")).toEqual({ group: "All recorded offences", last_24m: 870, prior_24m: 932, change_pct: -7 });
    expect(f["safety.crime_trend"]!.method).toBe("document_extract");
    expectSourcedFacts(facts, responses(), [BOCSAR_SOURCE.id]);
  });

  it("sets the LGA's rate per 100,000 against the NSW rate", async () => {
    const facts = await createCrimeAdapter().fetch(demoProperty("bradbury"), context("bradbury"));
    const rates = byKey(facts)["safety.crime_rate"]!.value as unknown as Rates;
    expect(rates.lga).toBe("Campbelltown");
    expect(rates.period).toBe("Oct 2025 - Sep 2026");
    expect(rates.offences).toHaveLength(9);
    expect(rates.offences[0]).toEqual({
      offence: "Assault - domestic violence",
      number: 1258,
      rate_per_100k: 668.1,
      nsw_rate_per_100k: 467.8,
      ratio_to_nsw: 1.43,
      rank: 42,
      // The fixture keeps three ranked LGAs of the 118.
      ranked_lgas: 3,
    });
    expect(rates.offences.find((o) => o.offence === "Break and enter dwelling")).toMatchObject({ rate_per_100k: 143.9, nsw_rate_per_100k: 206.1, ratio_to_nsw: 0.7 });
  });

  it("matches the suburb exactly and finds the council under BOCSAR's name", async () => {
    const facts = await createCrimeAdapter().fetch(demoProperty("parramatta"), context("parramatta"));
    const f = byKey(facts);
    const trend = f["safety.crime_trend"]!.value as unknown as Trend;
    expect(trend.suburb).toBe("Parramatta");
    // North Parramatta and Silverwater (Parramatta) are in the fixture and not counted.
    expect(group(trend, "All recorded offences")).toMatchObject({ last_24m: 18871, prior_24m: 18987 });
    expect(group(trend, "Drug offences")).toEqual({ group: "Drug offences", last_24m: 2153, prior_24m: 1539, change_pct: 40 });
    const rates = f["safety.crime_rate"]!.value as unknown as Rates;
    expect(rates.lga).toBe("Parramatta");
    expect(rates.offences.find((o) => o.offence === "Steal from dwelling")).toMatchObject({ rate_per_100k: 297.1, ratio_to_nsw: 1.48, rank: 31 });
    expectSourcedFacts(facts, responses(), [BOCSAR_SOURCE.id]);
  });

  it("reads a suburb whose name holds another's as its own", async () => {
    const north = { ...demoProperty("parramatta"), address: "1 Church St, North Parramatta NSW" };
    const trend = byKey(await createCrimeAdapter().fetch(north, context("parramatta")))["safety.crime_trend"]!.value as unknown as Trend;
    expect(trend.suburb).toBe("North Parramatta");
    expect(group(trend, "All recorded offences").last_24m).not.toBe(18871);
  });

  it("is unknown for a suburb the file does not hold, and for an LGA it does not rank", async () => {
    const elsewhere = { ...demoProperty("bradbury"), address: "1 Main St, Nowhereville NSW" };
    const ctx = { ...context("bradbury"), facts: addressFacts("bradbury").map((f) => (f.key === "address.lga" ? { ...f, value: "Unincorporated Far West" } : f)) };
    const f = byKey(await createCrimeAdapter().fetch(elsewhere, ctx));
    expect(f["safety.crime_trend"]!.value).toBeNull();
    expect(f["safety.crime_trend"]!.note).toContain('no rows for "Nowhereville"');
    expect(f["safety.crime_rate"]!.value).toBeNull();
    expect(f["safety.crime_rate"]!.note).toContain('no row for "Unincorporated Far West"');
  });

  it("is unknown without the LGA fact", async () => {
    const ctx = { ...context("bradbury"), facts: addressFacts("bradbury").filter((f) => f.key !== "address.lga") };
    const f = byKey(await createCrimeAdapter().fetch(demoProperty("bradbury"), ctx));
    expect(f["safety.crime_rate"]!.value).toBeNull();
    expect(f["safety.crime_rate"]!.note).toContain("address.lga");
    expect(f["safety.crime_trend"]!.value).not.toBeNull();
  });
});

describe("crime adapter on other downloads", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function downloads(files: Record<string, Buffer> = {}): DownloadStore {
    dir = mkdtempSync(join(tmpdir(), "ba-crime-"));
    for (const [dataset, content] of Object.entries(files)) {
      const m = meta(dataset);
      mkdirSync(join(dir, dataset), { recursive: true });
      writeFileSync(join(dir, dataset, m.file), content);
      writeFileSync(join(dir, dataset, "meta.json"), JSON.stringify({ ...m, fetched_at: "2026-12-18T00:00:00.000Z" }));
    }
    return new DownloadStore(dir);
  }

  it("says which command fetches a missing download", async () => {
    const ctx = { facts: addressFacts("bradbury"), now: NOW, downloads: downloads(), env: {} };
    const f = byKey(await createCrimeAdapter().fetch(demoProperty("bradbury"), ctx));
    expect(f["safety.crime_trend"]!.value).toBeNull();
    expect(f["safety.crime_trend"]!.note).toContain("ba data fetch bocsar-suburb");
    expect(f["safety.crime_rate"]!.note).toContain("ba data fetch bocsar-lga-rankings");
  });

  it("takes the windows from the file's own last month, and sums a whole category", async () => {
    const months = Array.from({ length: 50 }, (_, i) => `M${i + 1}`);
    const row = (category: string, sub: string, value: (i: number) => number) =>
      [`"Bradbury"`, `"${category}"`, `"${sub}"`, ...months.map((_, i) => `"${value(i)}"`)].join(",");
    const csv = [
      ["Suburb", "Offence category", "Subcategory", ...months].map((h) => `"${h}"`).join(","),
      // Months 1-2 are outside both windows; 3-26 are the prior window, 27-50 the last.
      row("Robbery", "Robbery with a firearm", (i) => (i < 2 ? 100 : i < 26 ? 1 : 2)),
      row("Robbery", "Robbery without a weapon", (i) => (i < 26 ? 0 : 1)),
      row("Theft", "Break and enter dwelling", () => 0),
    ].join("\r\n");
    const ctx = { facts: addressFacts("bradbury"), now: NOW, downloads: downloads({ "bocsar-suburb": writeZip({ "SuburbData.csv": Buffer.from(csv) }) }), env: {} };
    const trend = byKey(await createCrimeAdapter().fetch(demoProperty("bradbury"), ctx))["safety.crime_trend"]!.value as unknown as Trend;
    expect(trend.last_period).toBe("M27 to M50");
    expect(trend.prior_period).toBe("M3 to M26");
    expect(group(trend, "Robbery")).toEqual({ group: "Robbery", last_24m: 72, prior_24m: 24, change_pct: 200 });
    expect(group(trend, "Break and enter dwelling")).toEqual({ group: "Break and enter dwelling", last_24m: 0, prior_24m: 0, change_pct: null });
    expect(group(trend, "All recorded offences")).toMatchObject({ last_24m: 72, prior_24m: 24 });
  });
});
