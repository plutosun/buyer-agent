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
import { DownloadStore, pointInRings, readShapefile, readZip, subsetShapefile, writeZip, type DownloadMeta } from "../src/index.ts";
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
