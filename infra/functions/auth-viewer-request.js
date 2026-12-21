// CloudFront viewer-request Function for the Auth (login host) distribution (cloudfront-js-2.0).
// The login host takes no Tunnel identity from the viewer, and /_tunnel/grant and
// /_tunnel/logout belong to Tunnel hosts only.
const PUBLIC_ASSET_PREFIX = "/_tunnel/assets/";
const TUNNEL_ROUTE_PREFIX = "/_tunnel/";
// Kept in step with UNTRUSTED_HEADERS in viewer-request.js.
const UNTRUSTED_HEADERS = [
  "x-tunnel-host",
  "x-tunnel-user",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-tunnel-request-id",
  "forwarded",
  "x-real-ip",
  "x-forwarded-server",
  "x-original-host",
  "x-forwarded-for",
];

function handler(event) {
  const request = event.request;
  Object.keys(request.headers).forEach(function (name) {
    if (UNTRUSTED_HEADERS.indexOf(name.toLowerCase()) !== -1) delete request.headers[name];
  });

  const isAsset = request.uri.indexOf(PUBLIC_ASSET_PREFIX) === 0;
  if (!isAsset && request.uri.toLowerCase().indexOf(TUNNEL_ROUTE_PREFIX) === 0) {
    return {
      statusCode: 404,
      statusDescription: "Not Found",
      headers: {
        "content-type": { value: "application/json" },
        "cache-control": { value: "no-store" },
      },
      body: '{"error":"not_found"}',
    };
  }
  return request;
}
