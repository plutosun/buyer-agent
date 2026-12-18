import { DATASETS } from "@ba/adapters";
import { UsageError, openDownloads, paths, type Io } from "../context.ts";

export const DATA_USAGE = `ba data list                                what can be downloaded, and what has been
ba data fetch <dataset>...                  download public datasets into data/downloads/
                                           (${Object.keys(DATASETS).join(", ")})`;

export async function dataCommand(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  const downloads = openDownloads(paths(io));
  if (sub === "list" && rest.length === 0) {
    for (const def of Object.values(DATASETS)) {
      const have = await downloads.get(def.id);
      io.stdout(`${def.id}\n  ${def.description}\n  licence: ${def.licence}\n`);
      io.stdout(have ? `  fetched ${have.meta.fetched_at}, ${have.meta.bytes} bytes, from ${have.meta.final_url}\n` : "  not fetched\n");
    }
    return 0;
  }
  if (sub === "fetch" && rest.length > 0) {
    const unknown = rest.filter((id) => !(id in DATASETS));
    if (unknown.length > 0) throw new UsageError(`Unknown dataset: ${unknown.join(", ")}. Datasets: ${Object.keys(DATASETS).join(", ")}`);
    for (const id of rest) {
      io.stdout(`Fetching ${id} ...\n`);
      const { path, meta } = await downloads.fetch(id);
      io.stdout(`  ${meta.bytes} bytes from ${meta.final_url}\n  saved to ${path}\n`);
    }
    return 0;
  }
  throw new UsageError(`Usage:\n${DATA_USAGE}`);
}
