import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";

const FIXTURES = join(import.meta.dirname, "..", "..", "..", "packages", "adapters", "test", "fixtures");

let root: string;
let out: string;
let err: string;
const io = (downloads: string) => ({
  stdout: (t: string) => void (out += t),
  stderr: (t: string) => void (err += t),
  env: { BA_ROOT: root, BA_DOWNLOADS_DIR: downloads },
  cwd: root,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ba-data-"));
  out = "";
  err = "";
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("ba data", () => {
  it("lists the datasets and which have been fetched", async () => {
    expect(await run(["data", "list"], io(join(FIXTURES, "downloads")))).toBe(0);
    expect(out).toMatch(/school-catchments\n {2}NSW Department of Education[^\n]*\n {2}licence: CC BY 4.0[^\n]*\n {2}fetched 2026-12-18T00:05:21.645Z, \d+ bytes/);
    out = "";
    expect(await run(["data", "list"], io(join(root, "none")))).toBe(0);
    expect(out).toMatch(/school-catchments\n(?: {2}[^\n]*\n){2} {2}not fetched/);
  });

  it("refuses an unknown dataset without downloading anything", async () => {
    expect(await run(["data", "fetch", "everything"], io(join(root, "dl")))).toBe(2);
    expect(err).toContain('Unknown dataset: everything');
    expect(await run(["data"], io(join(root, "dl")))).toBe(2);
  });
});
