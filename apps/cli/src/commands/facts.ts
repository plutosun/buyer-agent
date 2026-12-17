import { parseArgs } from "node:util";
import { FACT_KEY_LIST, isFactKey } from "@ba/core";
import { UsageError, openStore, paths, resolveProperty, type Io } from "../context.ts";
import { printFacts, printPropertyHeader } from "../format.ts";

export const FACTS_USAGE = `ba facts <property> [--key <key>] [--history]`;

export async function factsCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { key: { type: "string" }, history: { type: "boolean" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new UsageError(`Usage:\n${FACTS_USAGE}`);
  const key = values.key;
  if (key !== undefined && !isFactKey(key)) {
    throw new UsageError(`Unknown key "${key}". Keys:\n${FACT_KEY_LIST.map((k) => `  ${k}`).join("\n")}`);
  }

  const store = openStore(paths(io));
  try {
    const property = await resolveProperty(store, positionals[0]!);
    printPropertyHeader(property, io);
    const facts = await store.getFacts(property.id, key, { history: values.history ?? false });
    if (facts.length === 0) {
      io.stdout(key ? `No facts for ${key}.\n` : "No facts yet.\n");
      return 0;
    }
    printFacts(facts, io);
    return 0;
  } finally {
    store.close();
  }
}
