import { parseArgs } from "node:util";
import { addressSlug, formatAddress, parseAddress } from "@ba/core";
import { createNswAddressAdapter, propertyUpdateFromFacts } from "@ba/adapters";
import { UsageError, openCache, openStore, paths, type Io } from "../context.ts";
import { printFacts, printPropertyHeader } from "../format.ts";

export const PROPERTY_USAGE = `ba property add "<address>" [--listing-url <url>]
ba property list`;

export async function propertyCommand(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "add") return propertyAdd(rest, io);
  if (sub === "list") return propertyList(io);
  throw new UsageError(`Usage:\n${PROPERTY_USAGE}`);
}

async function propertyAdd(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { "listing-url": { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) {
    throw new UsageError(`Give the address as one quoted argument.\nUsage:\n${PROPERTY_USAGE}`);
  }
  const listingUrl = values["listing-url"];
  if (listingUrl !== undefined && !URL.canParse(listingUrl)) {
    throw new UsageError(`--listing-url is not a URL: ${listingUrl}`);
  }

  const parsed = parseAddress(positionals[0]!);
  const slug = addressSlug(parsed);
  const address = formatAddress(parsed);
  const p = paths(io);
  const store = openStore(p);
  try {
    const adapter = createNswAddressAdapter(openCache(p, io));
    for (const source of adapter.sources) await store.upsertSource(source);
    const property = await store.upsertProperty({
      slug,
      address,
      ...(listingUrl === undefined ? {} : { listing_url: listingUrl }),
    });

    const facts = await adapter.fetch(property);
    const updated = await store.upsertProperty({
      slug,
      address,
      ...propertyUpdateFromFacts(parsed, facts),
    });
    const { added, unchanged } = await store.addFacts(facts);

    io.stdout(
      `Stored ${updated.slug}: ${added.length} new fact(s), ${unchanged} unchanged, from ${adapter.id}.\n\n`,
    );
    printPropertyHeader(updated, io);
    printFacts(await store.getFacts(updated.id), io);
    return 0;
  } finally {
    store.close();
  }
}

async function propertyList(io: Io): Promise<number> {
  const store = openStore(paths(io));
  try {
    const properties = await store.listProperties();
    if (properties.length === 0) io.stdout("No properties yet. Add one with `ba property add`.\n");
    for (const property of properties) {
      io.stdout(`${property.slug.padEnd(45)} ${property.type ?? "?"}  ${property.address}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}
