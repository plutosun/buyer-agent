import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { slugify } from "@ba/core";

/** One raw response, as stored on disk under data/cache/. */
export interface CachedResponse {
  url: string;
  fetched_at: string;
  status: number;
  content_type: string | null;
  body: string;
}

export interface HttpCacheOptions {
  /** The fetch to use on a miss; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Never call the service: a miss is an error. Tests use this with recorded fixtures. */
  offline?: boolean;
  timeoutMs?: number;
}

export class CacheMissError extends Error {
  override name = "CacheMissError";
}

export class HttpError extends Error {
  override name = "HttpError";
  readonly url: string;
  readonly status: number;
  constructor(url: string, status: number) {
    super(`HTTP ${status} from ${url}`);
    this.url = url;
    this.status = status;
  }
}

const USER_AGENT = "buyer-agent/0.0 (personal research demo)";

/**
 * A read-through cache of raw responses: one JSON file per URL, so repeated runs
 * do not call the service again. Only successful responses are cached.
 */
export class HttpCache {
  readonly dir: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #offline: boolean;
  readonly #timeoutMs: number;

  constructor(dir: string, options: HttpCacheOptions = {}) {
    this.dir = dir;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#offline = options.offline ?? false;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** The file a URL is cached in: `<namespace>/<label>-<hash of url>.json`. */
  pathFor(namespace: string, url: string, label: string): string {
    const hash = createHash("sha256").update(url).digest("hex").slice(0, 12);
    return join(this.dir, namespace, `${slugify(label).slice(0, 60)}-${hash}.json`);
  }

  async get(namespace: string, url: string, label: string): Promise<CachedResponse> {
    const path = this.pathFor(namespace, url, label);
    try {
      const cached = JSON.parse(await readFile(path, "utf8")) as CachedResponse;
      if (cached.url === url) return cached;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (this.#offline) throw new CacheMissError(`Not cached (offline): ${url}`);

    const response = await this.#fetch(url, {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const body = await response.text();
    if (!response.ok) throw new HttpError(url, response.status);
    const entry: CachedResponse = {
      url,
      fetched_at: new Date().toISOString(),
      status: response.status,
      content_type: response.headers.get("content-type"),
      body,
    };
    await mkdir(join(this.dir, namespace), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(entry, null, 2), "utf8");
    await rename(tmp, path);
    return entry;
  }
}
