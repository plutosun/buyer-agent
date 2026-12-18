/**
 * Builds the small download fixtures the adapter tests read, from the real downloads in
 * data/downloads/ (fetch them first with `ba data fetch <dataset>`):
 *
 *   node packages/adapters/scripts/make-download-fixtures.ts <dataset>...
 *
 * Each fixture keeps only what the two demo properties need, copied byte for byte from
 * the download, and a meta.json that says where the original came from and that it was
 * cut down. Public open data only.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  DownloadStore,
  LGA_OFFENCES,
  pointInRings,
  readShapefile,
  readXlsx,
  readZip,
  subsetShapefile,
  writeZip,
  type DownloadMeta,
} from "../src/index.ts";
import { DOWNLOAD_FIXTURES, demoProperty } from "../test/demo.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const downloads = new DownloadStore(join(ROOT, "data", "downloads"));
const points = (["bradbury", "parramatta"] as const).map((w) => {
  const p = demoProperty(w);
  return [p.lng!, p.lat!] as [number, number];
});

async function writeFixture(dataset: string, meta: DownloadMeta, content: Buffer, note: string): Promise<void> {
  const dir = join(DOWNLOAD_FIXTURES, dataset);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, meta.file), content);
  const fixtureMeta = {
    ...meta,
    bytes: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
    fixture_note: `${note} Original: ${meta.bytes} bytes, sha256 ${meta.sha256}.`,
  };
  await writeFile(join(dir, "meta.json"), `${JSON.stringify(fixtureMeta, null, 2)}\n`, "utf8");
  console.log(`${dataset}: ${content.length} bytes (from ${meta.bytes})`);
}

const MAKERS: Record<string, () => Promise<void>> = {
  async "school-catchments"() {
    const download = await downloads.get("school-catchments");
    if (!download) throw new Error("Run `ba data fetch school-catchments` first.");
    const zip = readZip(await readFile(download.path));
    const files: Record<string, Buffer> = {};
    for (const name of ["catchments_primary", "catchments_secondary", "catchments_future"]) {
      const shp = zip.get(`${name}.shp`)!.read();
      const dbf = zip.get(`${name}.dbf`)!.read();
      const records = readShapefile(shp, dbf);
      const containing = new Set(records.filter((r) => points.some((p) => pointInRings(p, r.rings()))).map((r) => r.index));
      // Keep the zones holding a demo point, and two neighbours whose bounding box holds one
      // but whose polygon does not (so the point-in-polygon test is needed, and "none" is
      // tested on real rows).
      const inBox = (r: (typeof records)[number]) => points.some(([x, y]) => r.box[0] <= x && x <= r.box[2] && r.box[1] <= y && y <= r.box[3]);
      const neighbours = records.filter((r) => !containing.has(r.index) && inBox(r));
      const others = [...neighbours, ...records.filter((r) => !containing.has(r.index) && !inBox(r))].slice(0, 2).map((r) => r.index);
      const keep = new Set([...containing, ...others]);
      const subset = subsetShapefile(shp, dbf, (i) => keep.has(i));
      files[`${name}.shp`] = subset.shp;
      files[`${name}.dbf`] = subset.dbf;
      console.log(`  ${name}: kept ${keep.size} of ${records.length} records`);
    }
    files["catchment_sf_info.json"] = zip.get("catchment_sf_info.json")!.read();
    await writeFixture(
      "school-catchments",
      download.meta,
      writeZip(files),
      "Cut down for tests: the zones that contain the demo addresses plus two others per file.",
    );
  },

  async "bocsar-suburb"() {
    const download = await downloads.get("bocsar-suburb");
    if (!download) throw new Error("Run `ba data fetch bocsar-suburb` first.");
    const zip = readZip(await readFile(download.path));
    const entry = [...zip.values()].find((e) => e.name.toLowerCase().endsWith(".csv"))!;
    // The demo suburbs, and two whose names contain theirs, so a loose match would show.
    const keep = ["Bradbury", "Parramatta", "North Parramatta", "Silverwater (Parramatta)"].map((s) => `"${s}",`);
    const lines: string[] = [];
    let first = true;
    for await (const line of createInterface({ input: entry.stream(), crlfDelay: Infinity })) {
      if (first || keep.some((k) => line.startsWith(k))) lines.push(line);
      first = false;
    }
    console.log(`  ${entry.name}: kept ${lines.length - 1} rows`);
    await writeFixture(
      "bocsar-suburb",
      download.meta,
      writeZip({ [entry.name]: Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8") }),
      "Cut down for tests: the header and every row for Bradbury, Parramatta, North Parramatta and Silverwater (Parramatta), unchanged.",
    );
  },

  async "bocsar-lga-rankings"() {
    const download = await downloads.get("bocsar-lga-rankings");
    if (!download) throw new Error("Run `ba data fetch bocsar-lga-rankings` first.");
    const file = await readFile(download.path);
    const zip = readZip(file);
    const sheets = readXlsx(file);
    const workbook = zip.get("xl/workbook.xml")!.read().toString("utf8");
    const rels = zip.get("xl/_rels/workbook.xml.rels")!.read().toString("utf8");
    const files: Record<string, Buffer> = {};
    for (const name of ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/sharedStrings.xml", "xl/styles.xml"]) {
      files[name] = zip.get(name)!.read();
    }
    for (const name of LGA_OFFENCES) {
      const sheet = sheets.find((s) => s.name === name)!;
      const rid = new RegExp(`<sheet\\b[^>]*name="${name}"[^>]*r:id="([^"]+)"`).exec(workbook)![1]!;
      const target = `xl/${new RegExp(`Id="${rid}"[^>]*Target="/?(?:xl/)?([^"]+)"`).exec(rels)![1]!}`;
      const headerRow = sheet.rows.findIndex((r) => r[0] === "Local Government Area");
      // The title rows, the two demo LGAs, the rank-1 LGA, one unranked LGA, and NSW.
      const rateCol = sheet.rows[headerRow]!.length - 2;
      const keepRows = new Set<number>();
      sheet.rows.forEach((r, i) => {
        if (i <= headerRow) keepRows.add(i);
        else if (["Campbelltown", "Parramatta"].includes(r[0] ?? "") || /^Total NSW/.test(r[0] ?? "") || r[rateCol + 1] === "1") keepRows.add(i);
      });
      const unranked = sheet.rows.findIndex((r, i) => i > headerRow && r[rateCol + 1] === "nc" && !/^Total NSW/.test(r[0] ?? ""));
      if (unranked > 0) keepRows.add(unranked);
      // Rows are copied as they are; the others are dropped.
      const xml = zip.get(target)!.read().toString("utf8");
      files[target] = Buffer.from(
        xml.replace(/<row\b[^>]*\br="(\d+)"[^>]*>[\s\S]*?<\/row>|<row\b[^>]*\br="(\d+)"[^>]*\/>/g, (row, a: string | undefined, b: string | undefined) =>
          keepRows.has(Number(a ?? b) - 1) ? row : "",
        ),
        "utf8",
      );
      console.log(`  ${name} (${target}): kept ${keepRows.size} of ${sheet.rows.length} rows`);
    }
    await writeFixture(
      "bocsar-lga-rankings",
      download.meta,
      writeZip(files),
      `Cut down for tests: the sheets ${LGA_OFFENCES.join(", ")}, each with its title rows and the rows for Campbelltown, Parramatta, the rank-1 LGA, one unranked LGA and Total NSW, unchanged. Other sheets are dropped (the workbook still lists them).`,
    );
  },

  async "rental-bond"() {
    const download = await downloads.get("rental-bond");
    if (!download) throw new Error("Run `ba data fetch rental-bond` first.");
    const file = await readFile(download.path);
    const zip = readZip(file);
    const files: Record<string, Buffer> = {};
    for (const entry of zip.values()) files[entry.name] = entry.read();
    const sheets = readXlsx(file);
    const workbook = files["xl/workbook.xml"]!.toString("utf8");
    const rels = files["xl/_rels/workbook.xml.rels"]!.toString("utf8");
    for (const sheet of sheets) {
      const headerRow = sheet.rows.findIndex((r) => r[0] === "Lodgement Date");
      if (headerRow < 0) continue;
      // The title and header, and every row with 2560 or 2150 in any cell: the demo
      // postcodes' bonds, and other postcodes' bonds whose rent is $2,150 (so a match on
      // the wrong column would show).
      const keepRows = new Set<number>();
      sheet.rows.forEach((r, i) => {
        if (i <= headerRow || r.includes("2560") || r.includes("2150")) keepRows.add(i);
      });
      const rid = new RegExp(`<sheet\\b[^>]*name="${sheet.name}"[^>]*r:id="([^"]+)"`).exec(workbook)![1]!;
      const target = `xl/${new RegExp(`Id="${rid}"[^>]*Target="/?(?:xl/)?([^"]+)"`).exec(rels)![1]!}`;
      const xml = files[target]!.toString("utf8");
      files[target] = Buffer.from(
        xml.replace(/<row\b[^>]*\br="(\d+)"[^>]*>[\s\S]*?<\/row>|<row\b[^>]*\br="(\d+)"[^>]*\/>/g, (row, a: string | undefined, b: string | undefined) =>
          keepRows.has(Number(a ?? b) - 1) ? row : "",
        ),
        "utf8",
      );
      console.log(`  ${sheet.name} (${target}): kept ${keepRows.size} of ${sheet.rows.length} rows`);
    }
    await writeFixture(
      "rental-bond",
      download.meta,
      writeZip(files),
      "Cut down for tests: the title and header rows, and every row with 2560 or 2150 in any cell (the demo postcodes, and other postcodes' $2,150 rents), unchanged. The definitions sheet is whole.",
    );
  },
};

const wanted = process.argv.slice(2);
if (wanted.length === 0) {
  console.error(`Name the datasets: ${Object.keys(MAKERS).join(", ")}`);
  process.exit(2);
}
for (const dataset of wanted) {
  const make = MAKERS[dataset];
  if (!make) throw new Error(`No fixture maker for ${dataset}.`);
  await make();
}
