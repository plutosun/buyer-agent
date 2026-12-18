import { cpSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FactSchema, type Fact } from "@ba/core";
import { expect } from "vitest";
import { HttpCache, type CachedResponse } from "../src/index.ts";
import { FIXTURES } from "./demo.ts";

export * from "./demo.ts";

export function offlineCache(): HttpCache {
  return new HttpCache(FIXTURES, { offline: true });
}


/** Every recorded response under a fixture namespace, by URL. */
export function recorded(namespace: string): Map<string, CachedResponse> {
  const dir = join(FIXTURES, namespace);
  return new Map(
    readdirSync(dir)
      .filter((name) => name.endsWith(".json") && statSync(join(dir, name)).isFile())
      .map((name) => {
        const entry = JSON.parse(readFileSync(join(dir, name), "utf8")) as CachedResponse;
        return [entry.url, entry];
      }),
  );
}

export function byKey(facts: readonly Fact[]): Record<string, Fact> {
  return Object.fromEntries(facts.map((f) => [f.key, f]));
}

/**
 * The rules every adapter's facts keep: valid, from a declared source, cited, and each
 * quote found verbatim in the response it cites.
 */
export function expectSourcedFacts(facts: readonly Fact[], responses: Map<string, { body: string }>, sources: string[]): void {
  for (const fact of facts) {
    expect(FactSchema.parse(fact)).toEqual(fact);
    expect(sources, `${fact.key} has a declared source`).toContain(fact.source_id);
    if (fact.method === "not_found") continue;
    expect(fact.citations.length, `${fact.key} has a citation`).toBeGreaterThan(0);
    expect(fact.citations.some((c) => c.quote), `${fact.key} has a quote`).toBe(true);
    for (const citation of fact.citations) {
      const response = responses.get(citation.url);
      expect(response, `${fact.key} cites a recorded request: ${citation.url}`).toBeDefined();
      if (citation.quote) expect(response!.body, `${fact.key} quote`).toContain(citation.quote);
    }
  }
}

/**
 * A copy of some fixture namespaces in a temporary folder, for a test that changes one
 * recorded response to see how the adapter handles it.
 */
export function copyFixtures(dir: string, namespaces: string[]): void {
  for (const ns of namespaces) cpSync(join(FIXTURES, ns), join(dir, ns), { recursive: true });
}

/** Replaces the body of the recorded responses whose URL matches. Returns how many changed. */
export function editFixtures(dir: string, namespace: string, match: (url: string) => boolean, body: (old: string) => string): number {
  let changed = 0;
  for (const name of readdirSync(join(dir, namespace))) {
    const path = join(dir, namespace, name);
    const entry = JSON.parse(readFileSync(path, "utf8")) as CachedResponse;
    if (!match(entry.url)) continue;
    writeFileSync(path, JSON.stringify({ ...entry, body: body(entry.body) }));
    changed++;
  }
  return changed;
}
