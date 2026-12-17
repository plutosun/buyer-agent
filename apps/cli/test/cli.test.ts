import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureMetaSchema } from "@ba/core";
import { FactStore } from "@ba/store";
import { run } from "../src/cli.ts";
import { folderStamp } from "../src/capture-files.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const FIXTURES = join(REPO, "packages", "adapters", "test", "fixtures");
const MAIN = join(REPO, "apps", "cli", "src", "main.ts");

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
    env: { BA_ROOT: root, BA_CACHE_DIR: FIXTURES, BA_OFFLINE: "1", ...extraEnv },
    cwd: root,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ba-cli-"));
  out = "";
  err = "";
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The single capture folder under captures/<slug>/<source>/. */
function onlyCaptureDir(slug: string, source: string): string {
  const parent = join(root, "captures", slug, source);
  const dirs = readdirSync(parent);
  expect(dirs).toHaveLength(1);
  return join(parent, dirs[0]!);
}

describe("ba property add and ba facts (recorded responses)", () => {
  it("stores the house and prints its facts with their sources", async () => {
    const url = "https://unreservedrealestate.com.au/properties/1f53c06d-7698-4415-88b4-687d634d270a";
    expect(await run(["property", "add", "6 Creigan Rd, Bradbury NSW", "--listing-url", url], io())).toBe(0);
    expect(out).toContain("Stored 6-creigan-road-bradbury-nsw: 7 new fact(s), 0 unchanged");

    out = "";
    expect(await run(["facts", "bradbury"], io())).toBe(0);
    expect(out).toContain("6 Creigan Road, Bradbury NSW  [6-creigan-road-bradbury-nsw, house]");
    expect(out).toContain(`listing: ${url}`);
    expect(out).toMatch(/\nparcel\.lot_plan\n {2}501\/\/DP1108696\n {4}source nsw-spatial-services · 2026-\S+ · api · high · unverified\n/);
    expect(out).toMatch(/land\.area\s+694\.56 m2/);
  });

  it("adds nothing the second time", async () => {
    await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io());
    out = "";
    expect(await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io())).toBe(0);
    expect(out).toContain("0 new fact(s), 7 unchanged");
  });

  it("filters by key and rejects a key outside the taxonomy", async () => {
    await run(["property", "add", "42/459-463 Church St, Parramatta NSW"], io());
    out = "";
    expect(await run(["facts", "church", "--key", "strata.plan_number"], io())).toBe(0);
    expect(out).toMatch(/\nstrata\.plan_number\n {2}\["SP89502","SP89503"\]\n/);
    expect(out).not.toContain("address.lga");

    expect(await run(["facts", "church", "--key", "vibes"], io())).toBe(2);
    expect(err).toContain('Unknown key "vibes"');
  });

  it("shows every source's current value under one key", async () => {
    await run(["property", "add", "6 Creigan Rd, Bradbury NSW"], io());
    const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
    const property = (await store.getProperty("6-creigan-road-bradbury-nsw"))!;
    await store.upsertSource({
      id: "unreserved-listing",
      name: "Unreserved listing page",
      kind: "capture",
      url: "https://unreservedrealestate.com.au/",
      licence_note: null,
    });
    await store.addFacts([
      {
        property_id: property.id,
        key: "land.area",
        value: 689,
        unit: "m2",
        source_id: "unreserved-listing",
        captured_at: "2026-12-19T09:00:00.000Z",
        method: "capture_extract",
        confidence: "medium",
        citations: [{ url: "https://unreservedrealestate.com.au/properties/1f53c06d", quote: "689 m²" }],
      },
    ]);
    store.close();

    out = "";
    expect(await run(["facts", "bradbury", "--key", "land.area"], io())).toBe(0);
    // One key heading, then both sources' current values: nothing is picked or hidden.
    expect(out.match(/^land\.area$/gm)).toHaveLength(1);
    const values = [...out.matchAll(/^ {2}(\S.*)\n {4}source (\S+) · /gm)].map((m) => [m[1], m[2]]);
    expect(values).toEqual([
      ["694.56 m2", "nsw-spatial-services"],
      ["689 m2", "unreserved-listing"],
    ]);
  });

  it("explains an address it cannot parse", async () => {
    expect(await run(["property", "add", "somewhere nice"], io())).toBe(2);
    expect(err).toMatch(/comma before the suburb/);
  });
});

describe("ba capture import", () => {
  async function seedProperty(): Promise<string> {
    const store = FactStore.open(join(root, "data", "buyer-agent.sqlite"));
    const property = await store.upsertProperty({
      slug: "6-creigan-road-bradbury-nsw",
      address: "6 Creigan Road, Bradbury NSW",
    });
    store.close();
    return property.slug;
  }

  it("copies the files into captures/<property>/<source>/<timestamp>/ and writes meta.json", async () => {
    const slug = await seedProperty();
    const downloads = join(root, "downloads");
    mkdirSync(join(downloads, "Listing_files"), { recursive: true });
    const html = "<html><head><title>6 Creigan Rd &amp; more | Listing</title></head><body>hi</body></html>";
    writeFileSync(join(downloads, "Listing.html"), html);
    writeFileSync(join(downloads, "Listing_files", "style.css"), "body{}");
    writeFileSync(join(downloads, "print.pdf"), "%PDF-1.4 fake");
    const url = "https://unreservedrealestate.com.au/properties/1f53c06d-7698-4415-88b4-687d634d270a";

    const before = new Date();
    const code = await run(
      [
        "capture",
        "import",
        "bradbury",
        "unreserved-listing",
        join(downloads, "Listing.html"),
        join(downloads, "Listing_files"),
        join(downloads, "print.pdf"),
        "--url",
        url,
      ],
      io(),
    );
    expect(err).toBe("");
    expect(code).toBe(0);

    const dir = onlyCaptureDir(slug, "unreserved-listing");
    const meta = CaptureMetaSchema.parse(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")));
    expect(meta).toMatchObject({
      schema_version: 1,
      url,
      final_url: null,
      title: "6 Creigan Rd & more | Listing",
      method: "import",
      source: "unreserved-listing",
      property: slug,
      warnings: [],
    });
    expect(new Date(meta.captured_at).getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(dir.endsWith(folderStamp(new Date(meta.captured_at)))).toBe(true);
    expect(meta.files.map((f) => f.name)).toEqual(["Listing.html", "Listing_files/style.css", "print.pdf"]);
    const htmlEntry = meta.files[0]!;
    expect(htmlEntry.bytes).toBe(Buffer.byteLength(html));
    expect(htmlEntry.sha256).toBe(createHash("sha256").update(html).digest("hex"));
    expect(readFileSync(join(dir, "Listing.html"), "utf8")).toBe(html);
  });

  it("warns when no --url is given, and uses a new folder for each import", async () => {
    const slug = await seedProperty();
    const file = join(root, "note.pdf");
    writeFileSync(file, "%PDF");
    expect(await run(["capture", "import", slug, "council-flood-map", file], io())).toBe(0);
    expect(await run(["capture", "import", slug, "council-flood-map", file], io())).toBe(0);
    const parent = join(root, "captures", slug, "council-flood-map");
    const dirs = readdirSync(parent);
    expect(dirs).toHaveLength(2);
    const meta = JSON.parse(readFileSync(join(parent, dirs[0]!, "meta.json"), "utf8"));
    expect(meta.url).toBeNull();
    expect(meta.title).toBeNull();
    expect(meta.warnings).toEqual(["No --url given: the page's address is not recorded."]);
  });

  it("rejects a bad source name, a missing file and an unknown property without writing anything", async () => {
    const slug = await seedProperty();
    const file = join(root, "page.html");
    writeFileSync(file, "<html></html>");

    expect(await run(["capture", "import", slug, "Domain Profile", file], io())).toBe(2);
    expect(err).toMatch(/lowercase letters, digits and hyphens/);
    expect(await run(["capture", "import", slug, "domain-profile", join(root, "missing.html")], io())).toBe(2);
    expect(err).toMatch(/File not found: .*missing.html/);
    expect(await run(["capture", "import", "nowhere", "domain-profile", file], io())).toBe(2);
    expect(err).toMatch(/No property matches "nowhere"/);
    expect(await run(["capture", "import", slug, "domain-profile", file, "--url", "file:///c:/x"], io())).toBe(2);

    expect(existsSync(join(root, "captures", slug, "domain-profile"))).toBe(false);
  });

  it("works through the real entry point", async () => {
    const slug = await seedProperty();
    const file = join(root, "page.html");
    writeFileSync(file, "<title>Entry point</title>");
    const stdout = execFileSync(
      process.execPath,
      [MAIN, "capture", "import", slug, "domain-profile", file, "--url", "https://www.domain.com.au/x"],
      { env: { ...process.env, BA_ROOT: root }, encoding: "utf8" },
    );
    expect(stdout).toMatch(/Imported 1 file\(s\) into /);
    const meta = JSON.parse(readFileSync(join(onlyCaptureDir(slug, "domain-profile"), "meta.json"), "utf8"));
    expect(meta.title).toBe("Entry point");
  });
});
