import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactStore } from "@ba/store";
import { run } from "../src/cli.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const FIXTURES = join(REPO, "packages", "adapters", "test", "fixtures");

let root: string;
let out: string;
let err: string;

function io(extraEnv: Record<string, string> = {}) {
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    env: {
      BA_ROOT: root,
      BA_CACHE_DIR: FIXTURES,
      BA_DOWNLOADS_DIR: join(FIXTURES, "downloads"),
      BA_OFFLINE: "1",
      BA_NOW: "2026-12-18T00:00:00.000Z",
      ...extraEnv,
    },
    cwd: root,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ba-enrich-"));
  out = "";
  err = "";
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function facts(slug: string) {
  const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
  try {
    const property = await store.getProperty(slug);
    return await store.getFacts(property!.id);
  } finally {
    store.close();
  }
}

describe("ba enrich (recorded responses)", () => {
  it("stores the planning facts for the house", async () => {
    expect(await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io())).toBe(0);
    out = "";
    expect(await run(["enrich", "bradbury", "--only", "planning"], io())).toBe(0);
    expect(out).toContain("Enriching 6-creigan-road-bradbury-nsw");
    expect(out).toMatch(/planning\s+8 new, 0 unchanged, 0 unknown/);
    const zone = (await facts("6-creigan-road-bradbury-nsw")).find((f) => f.key === "planning.zone");
    expect(zone?.value).toEqual({ code: "R2", name: "Low Density Residential" });

    out = "";
    expect(await run(["enrich", "bradbury", "--only", "planning"], io())).toBe(0);
    expect(out).toMatch(/planning\s+0 new, 8 unchanged/);
  });

  it("stores unknowns with the reason when an adapter fails, and keeps values found earlier", async () => {
    // A cache with the address responses but none of the planning ones: offline, every planning request misses.
    const cache = join(root, "cache");
    cpSync(join(FIXTURES, "nsw-address"), join(cache, "nsw-address"), { recursive: true });
    expect(await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io({ BA_CACHE_DIR: cache }))).toBe(0);

    expect(await run(["enrich", "bradbury", "--only", "planning"], io({ BA_CACHE_DIR: cache }))).toBe(1);
    expect(err).toMatch(/planning\s+failed: /);
    expect(err).toContain("stored 8 unknown(s) with the reason");
    const zone = (await facts("6-creigan-road-bradbury-nsw")).find((f) => f.key === "planning.zone");
    expect(zone?.value).toBeNull();
    expect(zone?.note).toMatch(/The planning adapter failed/);

    // Once the values are found, a failed re-run must not replace them with unknowns.
    expect(await run(["enrich", "bradbury", "--only", "planning"], io())).toBe(0);
    err = "";
    expect(await run(["enrich", "bradbury", "--only", "planning"], io({ BA_CACHE_DIR: cache }))).toBe(1);
    expect(err).not.toContain("stored");
    const after = (await facts("6-creigan-road-bradbury-nsw")).find((f) => f.key === "planning.zone");
    expect(after?.value).toEqual({ code: "R2", name: "Low Density Residential" });
  });

  it("stores nearby sales in the market table, replacing the previous set", async () => {
    await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io());
    out = "";
    expect(await run(["enrich", "bradbury", "--only", "sales"], io())).toBe(0);
    expect(out).toMatch(/sales\s+\d+ new, 0 unchanged, 2 unknown, 40 nearby sale\(s\) stored/);
    expect(await run(["enrich", "bradbury", "--only", "sales"], io())).toBe(0);
    const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
    try {
      const property = await store.getProperty("6-creigan-road-bradbury-nsw");
      const sales = await store.getMarketSales(property!.id);
      expect(sales).toHaveLength(40);
      expect(sales[0]!.source_id).toBe("nsw-valuer-general");
    } finally {
      store.close();
    }
  });

  it("rejects an adapter it does not have", async () => {
    await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io());
    expect(await run(["enrich", "bradbury", "--only", "vibes"], io())).toBe(2);
    expect(err).toContain("Unknown adapter: vibes");
  });
});
