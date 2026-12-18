import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FactSchema } from "@ba/core";
import { AdapterSkipped, HttpCache, TFNSW_TRIP_PLANNER_SOURCE, commuteFact, createCommuteAdapter, nextWeekday, summariseJourney, sydneyTime } from "../src/index.ts";
import { addressFacts, context, copyFixtures, demoProperty, editFixtures, expectSourcedFacts, offlineCache, recorded } from "./helpers.ts";

/** A stand-in key: the recorded responses are found without one (the key is never part of the cache key). */
const ENV = { TFNSW_API_KEY: "not-a-real-key" };
const SOURCES = [TFNSW_TRIP_PLANNER_SOURCE.id];

interface Commute {
  destination: string;
  resolved_as: string;
  leave_at: string;
  arrive_at: string;
  total_min: number;
  changes: number;
  walking_min: number;
  modes: string[];
  first_service: { mode: string; line: string; departs: string } | null;
  on_foot_min: number | null;
  status?: string;
  reason?: string;
}
const destinations = (value: unknown) => (value as { destinations: Commute[] }).destinations;

describe("time helpers", () => {
  it("plans for the next weekday in Sydney", () => {
    // Friday 11:00 in Sydney: Monday.
    expect(nextWeekday(new Date("2026-12-18T00:00:00Z"))).toEqual({ itdDate: "20261221", label: "Mon, 21 Dec 2026" });
    // Thursday 20:00 UTC is already Friday 07:00 in Sydney: Monday, not Friday.
    expect(nextWeekday(new Date("2026-12-17T20:00:00Z")).itdDate).toBe("20261221");
    // Tuesday in Sydney: Wednesday.
    expect(nextWeekday(new Date("2026-12-22T03:00:00Z")).itdDate).toBe("20261223");
    expect(sydneyTime("2026-12-20T20:05:00Z")).toBe("07:05");
  });

  it("counts walking legs and the walks folded into rides, and changes between rides", () => {
    const stop = (t: string) => ({ name: t, departureTimePlanned: t, arrivalTimePlanned: t });
    const leg = (cls: number, from: string, to: string, duration: number, foot?: number) => ({
      duration,
      origin: stop(from),
      destination: stop(to),
      transportation: { disassembledName: cls === 100 ? null : `L${cls}`, product: { class: cls } },
      ...(foot ? { footPathInfo: [{ duration: foot, position: "AFTER" }] } : {}),
    });
    const summary = summariseJourney([
      leg(100, "2026-12-20T20:00:00Z", "2026-12-20T20:03:00Z", 180, 999),
      leg(5, "2026-12-20T20:03:00Z", "2026-12-20T20:15:00Z", 720, 120),
      leg(1, "2026-12-20T20:20:00Z", "2026-12-20T20:50:00Z", 1800),
    ]);
    expect(summary).toMatchObject({ leave_at: "07:00", arrive_at: "07:50", total_min: 50, changes: 1, walking_min: 5, modes: ["walk", "bus", "train"] });
    expect(summary!.first_service).toMatchObject({ mode: "bus", line: "L5", departs: "07:03" });
  });
});

describe("commute adapter", () => {
  it("plans the defaults from the house, leaving home as late as possible to arrive by 08:30", async () => {
    const facts = await createCommuteAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury", ENV));
    expect(facts).toHaveLength(1);
    const [townHall, parramatta] = destinations(facts[0]!.value);
    // The direct T8 that also leaves at 07:05 arrives at 08:33, too late.
    expect(townHall).toMatchObject({
      destination: "Sydney CBD (Town Hall station)",
      resolved_as: "Town Hall Station, Sydney",
      leave_at: "07:05",
      arrive_at: "08:21",
      total_min: 76,
      changes: 2,
      walking_min: 8,
      modes: ["walk", "bus", "train"],
      first_service: { mode: "bus", line: "884", departs: "07:08" },
    });
    expect(parramatta).toMatchObject({ destination: "Parramatta station", total_min: 81, changes: 2, arrive_at: "08:26" });
    expect(facts[0]!.note).toContain("Driving times are not available");
    for (const c of facts[0]!.citations) expect(c.url.toLowerCase()).not.toContain("apikey");
    expectSourcedFacts(facts, recorded("commute"), SOURCES);
  });

  it("never picks a journey that arrives after 08:30, however late it leaves", async () => {
    const at = (t: string) => ({ name: "x", departureTimePlanned: `2026-12-20T${t}:00Z`, arrivalTimePlanned: `2026-12-20T${t}:00Z` });
    const journey = (from: string, to: string) => ({ legs: [{ duration: 60, origin: at(from), destination: at(to), transportation: { disassembledName: "T8", product: { class: 1 } } }] });
    // 07:30 to 08:40 (late) and 07:00 to 08:20, Sydney time.
    const body = JSON.stringify({ journeys: [journey("20:30", "21:40"), journey("20:00", "21:20")] });
    const dir = mkdtempSync(join(tmpdir(), "ba-commute-"));
    try {
      const http = new HttpCache(dir, { fetch: (async () => new Response(body, { status: 200 })) as typeof fetch });
      const fact = await commuteFact(http, demoProperty("bradbury"), context("bradbury", ENV), [{ label: "Stop 200070", query: "200070" }]);
      expect(destinations(fact.value).find((d) => d.destination === "Stop 200070")).toMatchObject({ leave_at: "07:00", arrive_at: "08:20" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is skipped without a key", async () => {
    await expect(createCommuteAdapter(offlineCache()).fetch(demoProperty("bradbury"), context("bradbury"))).rejects.toThrow(AdapterSkipped);
  });

  it("adds a destination by name, keeps the ones already stored, and reports the walk the planner offers", async () => {
    const first = await commuteFact(offlineCache(), demoProperty("parramatta"), context("parramatta", ENV), [{ label: "Parramatta CBD", query: "Parramatta CBD" }]);
    const cbd = destinations(first.value).find((d) => d.destination === "Parramatta CBD")!;
    expect(cbd).toMatchObject({ resolved_as: "Church Street Light Rail, Parramatta", total_min: 6, changes: 0, on_foot_min: 16 });
    expect(destinations(first.value).find((d) => d.destination === "Parramatta station")).toMatchObject({ total_min: 13, on_foot_min: 26 });

    // A later run with the stored fact plans the same three destinations again.
    const again = await commuteFact(offlineCache(), demoProperty("parramatta"), { ...context("parramatta", ENV), facts: [...addressFacts("parramatta"), FactSchema.parse(first)] }, []);
    expect(destinations(again.value).map((d) => d.destination)).toEqual(["Sydney CBD (Town Hall station)", "Parramatta station", "Parramatta CBD"]);
    expectSourcedFacts([first, again], recorded("commute"), SOURCES);
  });

  it("plans the hospital commute for the house", async () => {
    const fact = await commuteFact(offlineCache(), demoProperty("bradbury"), context("bradbury", ENV), [{ label: "Campbelltown Hospital", query: "Campbelltown Hospital" }]);
    expect(destinations(fact.value).find((d) => d.destination === "Campbelltown Hospital")).toMatchObject({
      total_min: 35,
      changes: 0,
      walking_min: 30,
      leave_at: "07:48",
      first_service: { mode: "bus", line: "885", departs: "08:04" },
    });
  });

  it("names a destination the stop finder does not know, and lowers confidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ba-commute-"));
    try {
      copyFixtures(dir, ["commute"]);
      expect(editFixtures(dir, "commute", (u) => u.includes("name_sf=Campbelltown+Hospital"), () => '{"locations":[]}')).toBe(1);
      const fact = await commuteFact(new HttpCache(dir, { offline: true }), demoProperty("bradbury"), context("bradbury", ENV), [
        { label: "Campbelltown Hospital", query: "Campbelltown Hospital" },
      ]);
      const hospital = destinations(fact.value).find((d) => d.destination === "Campbelltown Hospital")!;
      expect(hospital.status).toBe("unknown");
      expect(hospital.reason).toContain('no place called "Campbelltown Hospital"');
      expect(fact.confidence).toBe("medium");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
