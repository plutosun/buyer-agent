import { mkdtempSync, rmSync } from "node:fs";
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
    env: { BA_ROOT: root, BA_CACHE_DIR: FIXTURES, BA_OFFLINE: "1", BA_NOW: "2026-12-18T00:00:00.000Z", ...extraEnv },
    cwd: root,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ba-commute-"));
  out = "";
  err = "";
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("ba commute (recorded responses)", () => {
  it("plans the defaults and a named destination, and keeps it for the next run", async () => {
    expect(await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io())).toBe(0);
    out = "";
    const key = { TFNSW_API_KEY: "not-a-real-key" };
    expect(await run(["commute", "bradbury", "Campbelltown Hospital"], io(key))).toBe(0);
    expect(out).toContain("Commutes from 6-creigan-road-bradbury-nsw");
    expect(out).toContain("Sydney CBD (Town Hall station) (Town Hall Station, Sydney): 76 min, leave 07:05, arrive 08:21, 2 change(s), 8 min walking, walk + bus + train, first bus 884 at 07:08");
    expect(out).toContain("Campbelltown Hospital (Campbelltown Hospital, Campbelltown): 35 min");

    // The stored fact keeps the hospital: a plain run plans it again, unchanged.
    out = "";
    expect(await run(["commute", "bradbury"], io(key))).toBe(0);
    expect(out).toContain("(unchanged)");
    expect(out).toContain("Campbelltown Hospital");
    const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
    try {
      const property = await store.getProperty("6-creigan-road-bradbury-nsw");
      const fact = (await store.getFacts(property!.id)).find((f) => f.key === "transport.commute");
      expect((fact!.value as { destinations: unknown[] }).destinations).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("says the key is missing", async () => {
    await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io());
    expect(await run(["commute", "bradbury"], io())).toBe(1);
    expect(err).toContain("TFNSW_API_KEY is not set");
  });
});
