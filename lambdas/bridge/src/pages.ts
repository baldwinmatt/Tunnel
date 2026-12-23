import { BUSY_RETRY_AFTER_SECONDS, PAGE_LOAD_TIMEOUT_MS } from "./limits.ts";
import type { PageKey, PageStore, ResponseSink, Scheduler } from "./ports.ts";

/** What the Visitor sees when the bridge itself answers: the page body from `key` with this status. */
export interface PageResponse {
  key: PageKey;
  status: number;
  retryAfterSeconds?: number;
}

export const RESPONSES = {
  offline: { key: "offline", status: 404 },
  noAck: { key: "offline", status: 504 },
  busy: { key: "busy", status: 503, retryAfterSeconds: BUSY_RETRY_AFTER_SECONDS },
  timeout: { key: "timeout", status: 504 },
  update: { key: "update", status: 503 },
  badGateway: { key: "error", status: 502 },
  badRequest: { key: "error", status: 400 },
  tooLarge: { key: "error", status: 413 },
  headTooLarge: { key: "error", status: 431 },
  upgradeUnsupported: { key: "error", status: 501 },
} as const satisfies Record<string, PageResponse>;

const PLACEHOLDER_PAGES: Record<PageKey, string> = {
  offline: "<h1>Not Active</h1>",
  busy: "<h1>Busy, try again shortly</h1>",
  timeout: "<h1>The service took too long to answer</h1>",
  update: "<h1>This Tunnel needs its CLI updated</h1>",
  error: "<h1>Something went wrong</h1>",
};

/**
 * Pages come from the pages bucket once per cold start. A missing, unreadable or slow page falls back to a
 * placeholder, so a bucket problem never turns a handled error into a crash or a hung response.
 */
export function createPageStore(
  loadPages: () => Promise<Partial<Record<PageKey, string>>>,
  scheduler: Scheduler,
): PageStore {
  let loaded: Promise<Record<PageKey, string>> | undefined;
  const load = (): Promise<Record<PageKey, string>> =>
    new Promise((resolve) => {
      const cancel = scheduler.after(PAGE_LOAD_TIMEOUT_MS, () => resolve({ ...PLACEHOLDER_PAGES }));
      loadPages().then(
        (fetched) => {
          cancel();
          resolve({ ...PLACEHOLDER_PAGES, ...fetched });
        },
        () => {
          cancel();
          resolve({ ...PLACEHOLDER_PAGES });
        },
      );
    });
  return {
    async get(key) {
      loaded ??= load();
      return (await loaded)[key];
    },
  };
}

export async function respondWithPage(
  sink: ResponseSink,
  pages: PageStore,
  response: PageResponse,
  requestId: string,
): Promise<void> {
  const body = await pages.get(response.key);
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-tunnel-request-id": requestId,
  };
  if (response.retryAfterSeconds !== undefined) {
    headers["retry-after"] = String(response.retryAfterSeconds);
  }
  sink.start({ status: response.status, headers, cookies: [] });
  await sink.write(Buffer.from(body));
  sink.end();
}
