import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FactStore } from "@ba/store";
import { HttpCache } from "@ba/adapters";
import type { Property } from "@ba/core";

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** Where the CLI keeps its private files. All of them are git-ignored. */
export interface Paths {
  root: string;
  db: string;
  cache: string;
  captures: string;
  profile: string;
}

/**
 * The repository root: BA_ROOT if set, else the nearest folder up from the working
 * directory that holds pnpm-workspace.yaml, else the working directory.
 */
export function findRoot(io: Pick<Io, "env" | "cwd">): string {
  if (io.env.BA_ROOT) return resolve(io.env.BA_ROOT);
  let dir = resolve(io.cwd);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(io.cwd);
    dir = parent;
  }
}

export function paths(io: Pick<Io, "env" | "cwd">): Paths {
  const root = findRoot(io);
  return {
    root,
    db: io.env.BA_DB ? resolve(io.env.BA_DB) : join(root, "data", "buyer-agent.sqlite"),
    cache: io.env.BA_CACHE_DIR ? resolve(io.env.BA_CACHE_DIR) : join(root, "data", "cache"),
    captures: join(root, "captures"),
    profile: join(root, ".profile"),
  };
}

export function openStore(p: Paths): FactStore {
  return FactStore.open(p.db);
}

/** BA_OFFLINE=1 answers only from the cache (used by tests with recorded fixtures). */
export function openCache(p: Paths, io: Pick<Io, "env">): HttpCache {
  return new HttpCache(p.cache, { offline: io.env.BA_OFFLINE === "1" });
}

export class UsageError extends Error {
  override name = "UsageError";
}

/**
 * Finds a property by id, slug, or a part of its slug ("bradbury").
 * A part that matches several properties is an error, not a guess.
 */
export async function resolveProperty(store: FactStore, query: string): Promise<Property> {
  const exact = await store.getProperty(query);
  if (exact) return exact;
  const needle = query.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const all = await store.listProperties();
  const matches = needle ? all.filter((p) => p.slug.includes(needle)) : [];
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) {
    const known = all.map((p) => `  ${p.slug}`).join("\n") || "  (none yet: add one with `ba property add`)";
    throw new UsageError(`No property matches "${query}". Known properties:\n${known}`);
  }
  throw new UsageError(
    `"${query}" matches ${matches.length} properties; be more specific:\n${matches.map((p) => `  ${p.slug}`).join("\n")}`,
  );
}
