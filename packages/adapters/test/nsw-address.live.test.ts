import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HttpCache, createNswAddressAdapter } from "../src/index.ts";

/**
 * Live smoke test: calls the real NSW services (one geocode, one parcel query).
 * Skipped unless LIVE=1. Uses a fresh temporary cache, so it always goes to the network.
 */
const live = process.env.LIVE === "1";

describe.skipIf(!live)("nsw-address adapter, live", () => {
  const dir = mkdtempSync(join(tmpdir(), "ba-live-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("finds the lot for 6 Creigan Rd, Bradbury", async () => {
    const adapter = createNswAddressAdapter(new HttpCache(dir));
    const facts = await adapter.fetch({
      id: "live-smoke",
      slug: "6-creigan-road-bradbury-nsw",
      address: "6 Creigan Rd, Bradbury NSW",
      gnaf_pid: null,
      lot_plan: null,
      lat: null,
      lng: null,
      type: null,
      listing_url: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const lotPlan = facts.find((f) => f.key === "parcel.lot_plan");
    expect(lotPlan?.value).toBe("501//DP1108696");
    expect(facts.find((f) => f.key === "address.lga")?.value).toBe("Campbelltown");
  });
});
