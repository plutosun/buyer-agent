import { AdapterSkipped, TFNSW_TRIP_PLANNER_SOURCE, commuteFact, type CommuteResult } from "@ba/adapters";
import { UsageError, adapterEnv, now, openCache, openDownloads, openStore, paths, resolveProperty, type Io } from "../context.ts";

export const COMMUTE_USAGE = `ba commute <property> ["<destination>"]...  public transport to arrive by 08:30 on the next weekday
                                           (destination: a name, a TfNSW stop id or "lat,lng"; the defaults,
                                           Town Hall and Parramatta stations, are always planned; needs
                                           TFNSW_API_KEY in .env)`;

/** Plans the property's commutes (the defaults, those already stored, and any named), stores the fact and prints it. */
export async function commuteCommand(args: string[], io: Io): Promise<number> {
  const [query, ...destinations] = args;
  if (!query || query.startsWith("-")) throw new UsageError(`Usage:\n${COMMUTE_USAGE}`);
  const p = paths(io);
  const store = openStore(p);
  try {
    const property = await resolveProperty(store, query);
    await store.upsertSource(TFNSW_TRIP_PLANNER_SOURCE);
    const context = { facts: await store.getFacts(property.id), now: now(io), downloads: openDownloads(p), env: adapterEnv(p, io) };
    let fact;
    try {
      fact = await commuteFact(
        openCache(p, io),
        property,
        context,
        destinations.map((d) => ({ label: d, query: d })),
      );
    } catch (error) {
      if (error instanceof AdapterSkipped) {
        io.stderr(`Skipped: ${error.message}\n`);
        return 1;
      }
      throw error;
    }
    const { added } = await store.addFacts([fact]);
    io.stdout(`Commutes from ${property.slug}${added.length ? "" : " (unchanged)"}\n`);
    if (fact.value === null) {
      io.stdout(`  unknown: ${fact.note}\n`);
      return 1;
    }
    const list = (fact.value as { destinations: (Partial<CommuteResult> & { destination: string; status?: string; reason?: string })[] }).destinations;
    for (const d of list) {
      if (d.status === "unknown") {
        io.stdout(`  ${d.destination}: not planned (${d.reason})\n`);
        continue;
      }
      const first = d.first_service ? `, first ${d.first_service.mode}${d.first_service.line ? ` ${d.first_service.line}` : ""} at ${d.first_service.departs}` : "";
      const foot = d.on_foot_min != null ? `; on foot ${d.on_foot_min} min` : "";
      io.stdout(
        `  ${d.destination} (${d.resolved_as}): ${d.total_min} min, leave ${d.leave_at}, arrive ${d.arrive_at}, ` +
          `${d.changes} change(s), ${d.walking_min} min walking, ${d.modes!.join(" + ")}${first}${foot}\n`,
      );
    }
    io.stdout(`  ${fact.note}\n`);
    return 0;
  } finally {
    store.close();
  }
}
