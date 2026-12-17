import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Big public files the adapters read (school catchments, BOCSAR crime data, rental
 * bonds). They are downloaded once by `ba data fetch <dataset>` into
 * data/downloads/<dataset>/, with a meta.json saying where and when, and never go into
 * git. Adapters only read them; a missing download is an unknown with a note saying
 * which command fetches it.
 */

export interface DatasetDef {
  id: string;
  description: string;
  /** The file to download, or a page to find it on (see `findUrl`). */
  url: string;
  /** For a file whose URL changes (a monthly release): picks it from the page at `url`. */
  findUrl?: (pageHtml: string, pageUrl: string) => string | null;
  /** Saved under this name. */
  fileName: string;
  licence: string;
}

export const DATASETS: Record<string, DatasetDef> = {
  "school-catchments": {
    id: "school-catchments",
    description: "NSW Department of Education school intake zones (catchments.zip, shapefiles), from Data.NSW",
    url: "https://data.nsw.gov.au/data/dataset/8b1e8161-7252-43d9-81ed-6311569cb1d7/resource/32d6f502-ddb1-45d9-b114-5e34ddfd33ac/download/catchments.zip",
    fileName: "catchments.zip",
    licence: "CC BY 4.0 (Data.NSW: Creative Commons Attribution)",
  },
  "bocsar-suburb": {
    id: "bocsar-suburb",
    description: "BOCSAR recorded criminal incidents by month and suburb (SuburbData.zip, one CSV)",
    url: "https://bocsarblob.blob.core.windows.net/bocsar-open-data/SuburbData.zip",
    fileName: "SuburbData.zip",
    licence: "CC BY 4.0 (NSW Bureau of Crime Statistics and Research)",
  },
  "bocsar-lga-rankings": {
    id: "bocsar-lga-rankings",
    description: "BOCSAR LGA rankings for 27 offences: incidents, rate per 100,000 and rank, with the NSW rate",
    url: "https://bocsar.nsw.gov.au/documents/open-datasets/LgaRankings_27_Offences.xlsx",
    fileName: "LgaRankings_27_Offences.xlsx",
    licence: "CC BY 4.0 (NSW Bureau of Crime Statistics and Research)",
  },
  "rental-bond": {
    id: "rental-bond",
    description: "NSW rental bond lodgements, the latest monthly XLSX (one row per bond: postcode, dwelling type, bedrooms, weekly rent)",
    url: "https://www.nsw.gov.au/housing-and-construction/rental-forms-surveys-and-data/rental-bond-data",
    findUrl: (html, pageUrl) => {
      // The page lists the monthly files newest first.
      const match = /href="([^"]*lodgement[^"]*\.xlsx)"/i.exec(html);
      return match ? new URL(match[1]!, pageUrl).toString() : null;
    },
    fileName: "rental-bond-lodgements.xlsx",
    licence: "CC BY 4.0 (NSW Fair Trading rental bond data, via Data.NSW)",
  },
};

export interface DownloadMeta {
  dataset: string;
  /** The file's URL as requested. */
  url: string;
  /** Where the request ended after redirects. */
  final_url: string;
  fetched_at: string;
  bytes: number;
  sha256: string;
  file: string;
}

export interface Download {
  path: string;
  meta: DownloadMeta;
}

export class DownloadStore {
  readonly dir: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(dir: string, options: { fetch?: typeof globalThis.fetch } = {}) {
    this.dir = dir;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  /** The downloaded file and its meta.json, or null if it has not been fetched. */
  async get(dataset: string): Promise<Download | null> {
    const dir = join(this.dir, dataset);
    try {
      const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as DownloadMeta;
      const path = join(dir, meta.file);
      await stat(path);
      return { path, meta };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  /** Downloads a dataset (again), replacing the previous copy only when the new one is complete. */
  async fetch(dataset: string): Promise<Download> {
    const def = DATASETS[dataset];
    if (!def) throw new Error(`Unknown dataset "${dataset}". Known: ${Object.keys(DATASETS).join(", ")}`);
    const headers = { "user-agent": "buyer-agent/0.0 (personal research demo)" };
    let url = def.url;
    if (def.findUrl) {
      const page = await this.#fetch(def.url, { headers, signal: AbortSignal.timeout(60_000) });
      if (!page.ok) throw new Error(`HTTP ${page.status} from ${def.url}`);
      const found = def.findUrl(await page.text(), page.url || def.url);
      if (!found) throw new Error(`No file link found on ${def.url}`);
      url = found;
    }
    const response = await this.#fetch(url, { headers, signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} from ${url}`);

    const dir = join(this.dir, dataset);
    await mkdir(dir, { recursive: true });
    const path = join(dir, def.fileName);
    const tmp = `${path}.${process.pid}.part`;
    try {
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(tmp));
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
    const meta: DownloadMeta = {
      dataset,
      url,
      final_url: response.url || url,
      fetched_at: new Date().toISOString(),
      bytes: (await stat(path)).size,
      sha256: await sha256File(path),
      file: def.fileName,
    };
    await writeFile(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    return { path, meta };
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The message an unknown carries when a download is missing. */
export function missingDownloadNote(dataset: string): string {
  return `The ${dataset} dataset has not been downloaded: run \`ba data fetch ${dataset}\`.`;
}
