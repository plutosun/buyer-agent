import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { SlugSchema } from "@ba/core";
import { createCaptureDir, importCapture, writeMeta } from "../capture-files.ts";
import { UsageError, openStore, paths, resolveProperty, type Io, type Paths } from "../context.ts";

export const CAPTURE_USAGE = `ba capture <property> <source> <url>
ba capture import <property> <source> <file...> [--url <url>]

<source> names where the page is from, e.g. unreserved-listing, domain-profile,
council-flood-map (lowercase letters, digits and hyphens).`;

export async function captureCommand(args: string[], io: Io): Promise<number> {
  if (args[0] === "import") return captureImport(args.slice(1), io);
  return captureBrowser(args, io);
}

function checkSource(source: string): string {
  const result = SlugSchema.safeParse(source);
  if (!result.success) {
    throw new UsageError(`Source "${source}" must be lowercase letters, digits and hyphens, e.g. domain-profile.`);
  }
  return result.data;
}

function checkUrl(url: string, what: string): string {
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new UsageError(`${what} is not an http(s) URL: ${url}`);
  }
  return url;
}

async function propertySlug(p: Paths, query: string): Promise<string> {
  const store = openStore(p);
  try {
    return (await resolveProperty(store, query)).slug;
  } finally {
    store.close();
  }
}

// ------------------------------------------------------------------ import

async function captureImport(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { url: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length < 3) throw new UsageError(`Usage:\n${CAPTURE_USAGE}`);
  const [query, sourceArg, ...files] = positionals as [string, string, ...string[]];
  const source = checkSource(sourceArg);
  const url = values.url === undefined ? null : checkUrl(values.url, "--url");
  const missing = files.filter((file) => !existsSync(file));
  if (missing.length > 0) throw new UsageError(`File not found: ${missing.join(", ")}`);
  const p = paths(io);
  const slug = await propertySlug(p, query);

  const { dir, meta } = await importCapture({
    capturesRoot: p.captures,
    propertySlug: slug,
    source,
    files,
    url,
  });
  io.stdout(`Imported ${meta.files.length} file(s) into ${dir}\n`);
  for (const warning of meta.warnings) io.stdout(`  warning: ${warning}\n`);
  return 0;
}

// ------------------------------------------------------------------ browser

/**
 * Opens a headed Chromium with the persistent profile in .profile/ and the given URL.
 * The person drives the browser (signs in, navigates, scrolls, opens tabs); the
 * helper only saves, when Enter is pressed. It never clicks, scrolls or navigates
 * after opening the first page.
 */
async function captureBrowser(args: string[], io: Io): Promise<number> {
  const { positionals } = parseArgs({ args, options: {}, allowPositionals: true });
  if (positionals.length !== 3) throw new UsageError(`Usage:\n${CAPTURE_USAGE}`);
  const [query, sourceArg, urlArg] = positionals as [string, string, string];
  const source = checkSource(sourceArg);
  const url = checkUrl(urlArg, "The URL");
  const p = paths(io);
  const slug = await propertySlug(p, query);

  const { chromium } = await import("playwright");
  const context = await chromium.launchPersistentContext(p.profile, {
    headless: false,
    viewport: null,
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  context.on("close", () => {
    closed = true;
    rl.close();
  });

  try {
    const first = context.pages()[0] ?? (await context.newPage());
    await first.goto(url, { waitUntil: "domcontentloaded" }).catch((error: Error) => {
      io.stderr(`Could not open ${url}: ${error.message.split("\n")[0]}\nNavigate in the browser yourself.\n`);
    });

    for (;;) {
      let answer: string;
      try {
        answer = await rl.question(
          "\nBrowse to the page in the browser, then press Enter here to save it (q + Enter to finish): ",
        );
      } catch {
        break; // the browser or the terminal was closed
      }
      if (closed || answer.trim().toLowerCase() === "q") break;

      const pages = context.pages().filter((page) => !page.isClosed());
      const page = pages[pages.length - 1];
      if (!page) {
        io.stderr("No open tab to save.\n");
        continue;
      }
      const now = new Date();
      const dir = await createCaptureDir(p.captures, slug, source, now);
      const warnings: string[] = [];
      await writeFile(join(dir, "page.html"), await page.content(), "utf8");
      await page
        .screenshot({ path: join(dir, "page.png"), fullPage: true, timeout: 60_000 })
        .catch((error: Error) => warnings.push(`page.png not saved: ${error.message.split("\n")[0]}`));
      await page
        .pdf({ path: join(dir, "page.pdf"), printBackground: true })
        .catch((error: Error) => warnings.push(`page.pdf not saved: ${error.message.split("\n")[0]}`));
      const finalUrl = page.url();
      const meta = await writeMeta(dir, {
        url,
        final_url: URL.canParse(finalUrl) && /^https?:/.test(finalUrl) ? finalUrl : null,
        title: (await page.title()) || null,
        captured_at: now.toISOString(),
        method: "browser",
        source,
        property: slug,
        warnings,
      });
      io.stdout(`Saved ${meta.files.map((f) => f.name).join(", ")} from ${finalUrl}\n  to ${dir}\n`);
      for (const warning of warnings) io.stdout(`  warning: ${warning}\n`);
    }
  } finally {
    rl.close();
    if (!closed) await context.close();
  }
  return 0;
}
