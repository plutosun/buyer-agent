import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { CaptureMetaSchema, type CaptureFile, type CaptureMeta } from "@ba/core";

/**
 * Capture folders: captures/<property-slug>/<source>/<timestamp>/, holding the saved
 * files and a meta.json. The timestamp is the capture time in UTC with ":" and "."
 * replaced, because Windows does not allow ":" in a folder name.
 */
export function folderStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/** Creates a new, empty capture folder; never reuses an existing one. */
export async function createCaptureDir(
  capturesRoot: string,
  propertySlug: string,
  source: string,
  at: Date,
): Promise<string> {
  const parent = join(capturesRoot, propertySlug, source);
  await mkdir(parent, { recursive: true });
  const stamp = folderStamp(at);
  for (let n = 1; ; n++) {
    const dir = join(parent, n === 1 ? stamp : `${stamp}-${n}`);
    try {
      await mkdir(dir);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Every file under `dir` except meta.json, with size and SHA-256, paths relative and "/"-separated. */
export async function describeFiles(dir: string): Promise<CaptureFile[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files: CaptureFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const name = relative(dir, full).split(sep).join("/");
    if (name === "meta.json") continue;
    const content = await readFile(full);
    files.push({ name, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") });
  }
  return files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Validates and writes meta.json; returns what was written. */
export async function writeMeta(dir: string, meta: Omit<CaptureMeta, "files" | "schema_version">): Promise<CaptureMeta> {
  const full = CaptureMetaSchema.parse({ schema_version: 1, ...meta, files: await describeFiles(dir) });
  await writeFile(join(dir, "meta.json"), `${JSON.stringify(full, null, 2)}\n`, "utf8");
  return full;
}

export interface ImportOptions {
  capturesRoot: string;
  propertySlug: string;
  source: string;
  files: string[];
  url: string | null;
  now?: Date;
}

/**
 * Copies files (or folders, such as the "_files" folder a browser's Save Page As
 * writes) into a new capture folder and writes meta.json.
 */
export async function importCapture(options: ImportOptions): Promise<{ dir: string; meta: CaptureMeta }> {
  const names = options.files.map((file) => basename(file));
  const duplicate = names.find((name, i) => names.indexOf(name) !== i);
  if (duplicate) throw new Error(`Two of the files are both named "${duplicate}".`);
  for (const file of options.files) await stat(file); // fail before creating anything

  const now = options.now ?? new Date();
  const dir = await createCaptureDir(options.capturesRoot, options.propertySlug, options.source, now);
  for (const file of options.files) {
    await cp(file, join(dir, basename(file)), { recursive: true, errorOnExist: true, force: false });
  }
  const warnings = options.url ? [] : ["No --url given: the page's address is not recorded."];
  const meta = await writeMeta(dir, {
    url: options.url,
    final_url: null,
    title: await titleOf(dir, names),
    captured_at: now.toISOString(),
    method: "import",
    source: options.source,
    property: options.propertySlug,
    warnings,
  });
  return { dir, meta };
}

/** The <title> of the first HTML file among the top-level names, if any. */
async function titleOf(dir: string, names: string[]): Promise<string | null> {
  const html = names.find((name) => /\.html?$/i.test(name));
  if (!html) return null;
  const text = await readFile(join(dir, html), "utf8");
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  return match ? decodeEntities(match[1]!.trim().replace(/\s+/g, " ")) || null : null;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
