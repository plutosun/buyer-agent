import type { CachedResponse } from "../src/index.ts";

/**
 * How each namespace's responses are cut down before they become test fixtures. A
 * trimmer only removes: what stays is verbatim from the recorded response, so the
 * quotes the tests check are real.
 */
export const TRIMMERS: Record<string, (entry: CachedResponse) => CachedResponse> = {
  planning: dropArcgisMetadata,
  hazards: dropArcgisMetadata,
  terrain: dropArcgisMetadata,
};

/** Drops ArcGIS's field list and aliases (repeated in every response, not read by the adapters). */
export function dropArcgisMetadata(entry: CachedResponse): CachedResponse {
  try {
    const json = JSON.parse(entry.body) as Record<string, unknown>;
    if (!Array.isArray(json.features)) return entry;
    delete json.fields;
    delete json.fieldAliases;
    return { ...entry, body: JSON.stringify(json) };
  } catch {
    return entry;
  }
}

/** Keeps the first `n` features of an ArcGIS response (after dropping its metadata). */
export function keepFeatures(entry: CachedResponse, keep: (feature: unknown, index: number) => boolean): CachedResponse {
  const json = JSON.parse(dropArcgisMetadata(entry).body) as { features: unknown[] };
  json.features = json.features.filter(keep);
  return { ...entry, body: JSON.stringify(json) };
}
