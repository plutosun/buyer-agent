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

  /**
   * The response for a URL, from disk or (on a miss) from the service.
   *
   * `headers` are request parameters some APIs take as headers (the ePlanning DA API's
   * filters). They are part of what is asked, so they are appended to the URL as a
   * fragment: the cached and cited URL then says exactly what was asked. A fragment is
   * never sent to the server. `secretHeaders` (an API key) are sent but never stored,
   * cited or used in the cache key.
   */
  async get(namespace: string, url: string, label: string, options: GetOptions = {}): Promise<CachedResponse> {
    const identity = requestIdentity(url, options.headers);
    const path = this.pathFor(namespace, identity, label);
    try {
      const cached = JSON.parse(await readFile(path, "utf8")) as CachedResponse;
      if (cached.url === identity) return this.onResponse(namespace, label, cached);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (this.#offline) throw new CacheMissError(`Not cached (offline): ${identity}`);

    const response = await this.#fetch(url, {
      headers: {
        "user-agent": USER_AGENT,
        accept: options.accept ?? "application/json",
        ...options.headers,
        ...options.secretHeaders,
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs),
    });
    const body = await response.text();
    if (!response.ok) throw new HttpError(identity, response.status);
    const entry: CachedResponse = {
      url: identity,
      fetched_at: new Date().toISOString(),
      status: response.status,
      content_type: response.headers.get("content-type"),
      body,
    };
    await mkdir(join(this.dir, namespace), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(entry, null, 2), "utf8");
    await rename(tmp, path);
    return this.onResponse(namespace, label, entry);
  }

  /** A hook for subclasses (the fixture recorder): called with every response returned. */
  protected onResponse(_namespace: string, _label: string, entry: CachedResponse): CachedResponse {
    return entry;
  }
}

export interface GetOptions {
  /** Request headers that are part of the question asked (recorded in the URL's fragment). */
  headers?: Record<string, string>;
  /** Headers sent but never recorded: credentials. */
  secretHeaders?: Record<string, string>;
  /** The Accept header; application/json by default. */
  accept?: string;
  /** For a service known to be slow; otherwise the cache's timeout. */
  timeoutMs?: number;
}

/** The URL as cached and cited: the URL itself, plus `#header=value&...` when headers carry parameters. */
export function requestIdentity(url: string, headers?: Record<string, string>): string {
  if (!headers || Object.keys(headers).length === 0) return url;
  if (url.includes("#")) throw new Error(`A URL with headers must not have a fragment: ${url}`);
  const sorted = Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${url}#${new URLSearchParams(sorted)}`;
}
