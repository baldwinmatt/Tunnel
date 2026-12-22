import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import vm from "node:vm";
import { authViewerRequestSource, viewerRequestSource } from "../../lib/edge-function.ts";

export const TUNNEL_DOMAIN = "t.example.test";

export type Headers = Record<string, { value: string; multiValue?: Array<{ value: string }> }>;
export interface EdgeRequest {
  method: string;
  uri: string;
  headers: Headers;
  cookies: Record<string, { value: string; multiValue?: Array<{ value: string }> }>;
  querystring: Record<string, { value: string; multiValue?: Array<{ value: string }> }>;
}
export interface EdgeResponse {
  statusCode: number;
  headers: Headers;
  cookies?: Record<string, { value: string; attributes: string }>;
  body?: string;
}
export type EdgeResult = EdgeRequest | EdgeResponse;

export interface FakeStore {
  values: Record<string, string>;
  /** Makes every call to the store reject, as an outage would. */
  failing?: boolean;
  reads: string[];
}

export function storeWith(values: Record<string, string>): FakeStore {
  return { values, reads: [] };
}

function fakeKvs(store: FakeStore) {
  const fail = () => Promise.reject(new Error("kvs unavailable"));
  return {
    get: (key: string) => {
      store.reads.push(key);
      if (store.failing) return fail();
      const value = store.values[key];
      return value === undefined
        ? Promise.reject(new Error("KeyNotFound"))
        : Promise.resolve(value);
    },
  };
}

const nodeRequire = createRequire(import.meta.url);

export function loadAuthHandler(): (event: unknown) => EdgeResult {
  const sandbox = { result: undefined as unknown };
  vm.runInNewContext(`${authViewerRequestSource()}\nresult = handler;`, sandbox);
  return sandbox.result as (event: unknown) => EdgeResult;
}

export interface Invocation {
  request: EdgeRequest;
  store: FakeStore;
  nowSeconds: number;
  requestId?: string;
  source?: string;
}

export async function invoke(call: Invocation): Promise<EdgeResult> {
  const sandbox = {
    require: (name: string) =>
      name === "cloudfront" ? { kvs: () => fakeKvs(call.store) } : nodeRequire(name),
    Date: { now: () => call.nowSeconds * 1000 },
    result: undefined as unknown,
  };
  vm.runInNewContext(
    `${call.source ?? viewerRequestSource(TUNNEL_DOMAIN)}\nresult = handler;`,
    sandbox,
  );
  const handler = sandbox.result as (event: unknown) => Promise<EdgeResult>;
  return handler({
    request: call.request,
    context: { requestId: call.requestId ?? "request-id-1" },
  });
}

export function request(overrides: Partial<EdgeRequest> & { host?: string } = {}): EdgeRequest {
  const { host = "demo.t.example.test", headers, ...rest } = overrides;
  return {
    method: "GET",
    uri: "/",
    headers: { host: { value: host }, ...headers },
    cookies: {},
    querystring: {},
    ...rest,
  };
}

export const isResponse = (result: EdgeResult): result is EdgeResponse => "statusCode" in result;

export function asRequest(result: EdgeResult): EdgeRequest {
  if (isResponse(result)) throw new Error(`expected a forwarded request, got ${result.statusCode}`);
  return result;
}

export function asResponse(result: EdgeResult): EdgeResponse {
  if (!isResponse(result)) throw new Error("expected a response, got a forwarded request");
  return result;
}

export const sha256Base64Url = (text: string): string =>
  createHash("sha256").update(text, "ascii").digest("base64url");
