import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FACT_KEYS, makeFact, unknownFact, type Fact, type FactInput, type Source } from "@ba/core";
import { FactStore } from "@ba/store";
import { run } from "../src/cli.ts";

let root: string;
let out: string;
let err: string;
let questions: string[];

/** An Io whose prompt answers from `answers` in order, then reports the end of input. */
function io(answers: string[], env: Record<string, string> = { BA_USER: "jason" }) {
  const queue = [...answers];
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    env: { BA_ROOT: root, BA_NOW: "2026-12-18T01:00:00.000Z", ...env },
    cwd: root,
    prompt: async (question: string) => {
      questions.push(question);
      return queue.shift() ?? null;
    },
  };
}

const SOURCES: Source[] = [
  { id: "gov", name: "A government source", kind: "api", url: null, licence_note: null, tier: "official" },
  { id: "listing", name: "The listing", kind: "capture", url: null, licence_note: null, tier: "listing" },
];
const AT = "2026-12-01T00:00:00.000Z";

interface Seeded {
  propertyId: string;
  land: Fact;
  zone: Fact;
  height: Fact;
}

/**
 * Four resolved facts in taxonomy order (land.area, planning.zone, planning.height_m,
 * people.population), population already accepted; and hazard.flood, unknown everywhere.
 */
async function seed(): Promise<Seeded> {
  const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
  try {
    for (const s of SOURCES) await store.upsertSource(s);
    const p = await store.upsertProperty({ slug: "1-a-street-bradbury-nsw", address: "1 A Street, Bradbury NSW" });
    const f = (key: FactInput["key"], value: FactInput["value"], source_id: string) =>
      makeFact({
        property_id: p.id,
        key,
        value,
        unit: FACT_KEYS[key].unit,
        source_id,
        captured_at: AT,
        method: source_id === "gov" ? "api" : "capture_extract",
        confidence: "high",
        citations: [{ url: `https://example.test/${source_id}/${key}`, quote: `"${key}":1` }],
        note: `${key} note`,
      });
    const land = f("land.area", 650, "gov");
    const zone = f("planning.zone", { code: "R2", name: "Low Density Residential" }, "gov");
    const height = f("planning.height_m", 9, "gov");
    const population = f("people.population", 1200, "gov");
    const flood = unknownFact({ property_id: p.id, key: "hazard.flood", source_id: "gov", captured_at: AT, confidence: "high" });
    await store.addFacts([land, f("land.area", 600, "listing"), zone, height, flood, population]);
    await store.addVerification({
      property_id: p.id,
      fact_id: population.id,
      key: "people.population",
      action: "accepted",
      verified_by: "jason",
      verified_at: AT,
    });
    return { propertyId: p.id, land, zone, height };
  } finally {
    store.close();
  }
}

async function stored(propertyId: string) {
  const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
  try {
    return { facts: await store.getFacts(propertyId), verifications: await store.getVerifications(propertyId) };
  } finally {
    store.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ba-verify-"));
  out = "";
  err = "";
  questions = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("ba verify", () => {
  it("walks the unverified resolved facts: accept, correct, skip", async () => {
    const s = await seed();
    // land.area: accept. planning.zone: an unclear answer, then correct. planning.height_m: skip.
    const answers = ["a", "maybe", "c", '{"code":"R3","name":"Medium Density Residential"}', "", "Council letter of 2026-12-10.", "s"];
    expect(await run(["verify", "bradbury"], io(answers))).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("Verifying 1-a-street-bradbury-nsw as jason: 3 resolved fact(s) not yet verified.");
    // Each fact shows its value, source and citation, and any conflict.
    expect(out).toContain("[1/3] land.area: ");
    expect(out).toContain("  value: 650 m2\n  from gov (official) · api · high · captured 2026-12-01T00:00:00.000Z\n  note: land.area note\n");
    expect(out).toContain('  cite: https://example.test/gov/land.area  quote: "land.area":1\n');
    expect(out).toContain("  CONFLICT: listing (listing) says 600 m2\n");
    expect(out).toContain("  Please answer a, c, s, q.\n");
    expect(out).not.toContain("people.population"); // already verified
    expect(out).toContain("Accepted 1, corrected 1, skipped 1; 1 left unverified.\n");
    expect(questions.filter((q) => q.startsWith("  why"))).toHaveLength(2); // asked again after the empty reason

    const { facts, verifications } = await stored(s.propertyId);
    // Accept: a verification row naming the fact; the fact row is untouched.
    const accepted = verifications.find((v) => v.key === "land.area")!;
    expect(accepted).toMatchObject({ fact_id: s.land.id, action: "accepted", verified_by: "jason", verified_at: "2026-12-18T01:00:00.000Z", correction_fact_id: null, note: null });
    expect(facts.find((f) => f.id === s.land.id)?.verified_by).toBeNull();
    // Correct: a new manual fact citing the original, and a verification linking the two.
    const manual = facts.find((f) => f.key === "planning.zone" && f.source_id === "manual")!;
    expect(manual).toMatchObject({ value: { code: "R3", name: "Medium Density Residential" }, method: "manual", confidence: "high" });
    expect(manual.citations).toEqual(s.zone.citations);
    expect(manual.note).toContain("Corrected by jason: Council letter of 2026-12-10. Replaces");
    expect(manual.note).toContain(`from gov (fact ${s.zone.id})`);
    expect(facts.find((f) => f.id === s.zone.id)).toBeDefined(); // the original stays
    const corrected = verifications.find((v) => v.key === "planning.zone")!;
    expect(corrected).toMatchObject({ fact_id: s.zone.id, action: "corrected", correction_fact_id: manual.id, note: "Council letter of 2026-12-10." });
    expect(verifications.some((v) => v.key === "planning.height_m")).toBe(false);

    // The dossier marks both, and a second walk offers only the skipped fact.
    out = "";
    expect(await run(["dossier", "bradbury"], io([]))).toBe(0);
    expect(out).toContain("  land.area: 650 m2  [verified by jason 2026-12-18]\n");
    expect(out).toContain('  planning.zone: {"code":"R3","name":"Medium Density Residential"}  [verified, corrected by jason 2026-12-18]\n');
    expect(out).toContain('    corrected: gov (official) said {"code":"R2"');
    out = "";
    questions = [];
    expect(await run(["verify", "bradbury"], io(["q"]))).toBe(0);
    expect(questions).toEqual(["  [a]ccept, [c]orrect, [s]kip, [q]uit? "]); // q stops at once
    expect(out).toContain("1 resolved fact(s) not yet verified");
    expect(out).toContain("[1/1] planning.height_m");
    expect(out).toContain("Stopped. Accepted 0, corrected 0, skipped 0; 1 left unverified.\n");
  });

  it("takes plain text and numbers as typed, and an empty value skips", async () => {
    const s = await seed();
    // The group first: without the filter, land.area would come first.
    expect(await run(["verify", "bradbury", "--group", "planning"], io(["c", "", "c", "R2 per council", "Phone call."]))).toBe(0);
    expect(await run(["verify", "bradbury", "--key", "land.area"], io(["c", "640", "Survey plan."]))).toBe(0);
    expect(out).toContain("  no value given: skipped\n");
    const { facts } = await stored(s.propertyId);
    const manual = facts.filter((f) => f.source_id === "manual");
    expect(manual.map((f) => [f.key, f.value])).toEqual([
      ["land.area", 640],
      ["planning.height_m", "R2 per council"],
    ]);
  });

  it("stops at the end of input without storing a half-made correction", async () => {
    const s = await seed();
    expect(await run(["verify", "bradbury"], io(["c"]))).toBe(0); // ends at the value
    expect(questions).toHaveLength(2);
    expect(out).toContain("Stopped. Accepted 0, corrected 0, skipped 0; 3 left unverified.");
    out = "";
    expect(await run(["verify", "bradbury"], io(["c", "640"]))).toBe(0); // ends at the reason
    expect(out).toContain("Stopped. Accepted 0, corrected 0, skipped 0; 3 left unverified.");
    const { facts, verifications } = await stored(s.propertyId);
    expect(facts.some((f) => f.source_id === "manual")).toBe(false);
    expect(verifications).toHaveLength(1); // only the seeded acceptance
  });

  it("needs to know who is verifying, and a terminal to ask in", async () => {
    await seed();
    expect(await run(["verify", "bradbury"], io(["a"], {}))).toBe(2);
    expect(err).toContain("Say who is verifying");
    err = "";
    expect(await run(["verify", "bradbury", "--by", "jason"], { ...io([], {}), prompt: undefined })).toBe(2);
    expect(err).toContain("run it in a terminal");
  });

  it("says when there is nothing to verify", async () => {
    await seed();
    expect(await run(["verify", "bradbury", "--key", "people.population"], io([]))).toBe(0);
    expect(out).toContain("Nothing to verify for 1-a-street-bradbury-nsw: every resolved fact selected is verified.");
  });
});
