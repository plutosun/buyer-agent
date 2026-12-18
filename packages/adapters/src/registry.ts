import type { Adapter } from "./adapter.ts";
import type { HttpCache } from "./cache.ts";
import { createCommuteAdapter } from "./commute.ts";
import { createCrimeAdapter } from "./crime.ts";
import { createDevelopmentAdapter } from "./development.ts";
import { createHazardsAdapter } from "./hazards.ts";
import { createMarketAdapter } from "./market.ts";
import { createPeopleAdapter } from "./people.ts";
import { createPlacesAdapter } from "./places.ts";
import { createPlanningAdapter } from "./planning.ts";
import { createSalesAdapter } from "./sales.ts";
import { createSchoolsAdapter } from "./schools.ts";
import { createTerrainAdapter } from "./terrain.ts";
import { createTransportAdapter } from "./transport.ts";

/** The adapters `ba enrich` runs, in order. Later adapters may read earlier adapters' facts. */
export function createEnrichAdapters(http: HttpCache): Adapter[] {
  return [createPlanningAdapter(http), createHazardsAdapter(http), createTerrainAdapter(http), createSalesAdapter(http), createSchoolsAdapter(http), createTransportAdapter(http), createPlacesAdapter(http), createCrimeAdapter(), createPeopleAdapter(http), createMarketAdapter(http), createDevelopmentAdapter(http), createCommuteAdapter(http)];
}
