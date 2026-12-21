import { describe, expect, it } from "vitest";
import { MAX_FUNCTION_BYTES, authViewerRequestSource } from "../../lib/edge-function.ts";
import { asRequest, asResponse, loadAuthHandler, request, type EdgeRequest } from "./support.ts";

const handle = (req: EdgeRequest) => loadAuthHandler()({ request: req });

const PROXY_IDENTITY = [
  "x-tunnel-user",
  "x-tunnel-host",
  "x-tunnel-request-id",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-for",
  "x-forwarded-server",
  "x-real-ip",
  "x-original-host",
  "forwarded",
];

describe("auth host viewer-request Function", () => {
  it("removes every proxy identity header, whatever the case, and keeps the rest", () => {
    const headers = Object.fromEntries(PROXY_IDENTITY.map((name) => [name, { value: "forged" }]));
    const forwarded = asRequest(
      handle(
        request({
          uri: "/login",
          host: "auth.t.example.test",
          headers: { ...headers, "X-Tunnel-User": { value: "forged" }, accept: { value: "*/*" } },
        }),
      ),
    );
    expect(Object.keys(forwarded.headers).sort()).toEqual(["accept", "host"]);
  });

  it.each(["/login", "/callback", "/logout", "/", "/_tunnel/assets/style.css"])(
    "forwards %s",
    (uri) => {
      expect(asRequest(handle(request({ uri, host: "auth.t.example.test" }))).uri).toBe(uri);
    },
  );

  it.each([
    "/_tunnel/grant",
    "/_tunnel/logout",
    "/_tunnel/",
    "/_tunnel/anything",
    "/_Tunnel/grant",
    "/_TUNNEL/LOGOUT",
    "/_tunnel/assets",
    "/_tunnel/assetsX",
  ])("answers %s with a generic 404 and never forwards", (uri) => {
    const response = asResponse(
      handle(request({ uri, headers: { "x-tunnel-user": { value: "forged" } } })),
    );
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('{"error":"not_found"}');
    expect(JSON.stringify(response)).not.toContain("forged");
  });

  it("stays under the size limit", () => {
    expect(Buffer.byteLength(authViewerRequestSource(), "utf8")).toBeLessThan(MAX_FUNCTION_BYTES);
  });
});
