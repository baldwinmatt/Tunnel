// INSECURE STUB, replaced by the real viewer-request Function in P9.
// It does NOT verify the HMAC, expiry or host binding of the Session cookie.
// Anyone who can write a cookie of the right shape is treated as that user, so
// the skeleton must only be exercised with a manually minted cookie and never
// advertised. Runtime: cloudfront-js-2.0.
var Buffer = require("buffer").Buffer;

var SESSION_COOKIE = "__Host-tunnel-session";
var NONCE_COOKIE = "__Host-tunnel-nonce";
var EMAIL_PATTERN = /^[^\s<>]+@[^\s<>]+$/;
var MAX_EMAIL_LENGTH = 254;

function reject() {
  return {
    statusCode: 401,
    statusDescription: "Unauthorized",
    headers: { "content-type": { value: "application/json" } },
    body: '{"error":"unauthenticated"}',
  };
}

function emailFromSession(cookieValue) {
  try {
    var encoded = cookieValue.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
    var payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    var email = payload.email;
    var valid =
      typeof email === "string" && email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email);
    return valid ? email : null;
  } catch (err) {
    return null;
  }
}

function handler(event) {
  var request = event.request;
  // The bridge trusts these headers, so no inbound value may survive.
  delete request.headers["x-tunnel-user"];
  delete request.headers["x-tunnel-host"];

  var session = request.cookies[SESSION_COOKIE];
  var email = session ? emailFromSession(session.value) : null;
  if (!email) return reject();

  delete request.cookies[SESSION_COOKIE];
  delete request.cookies[NONCE_COOKIE];
  request.headers["x-tunnel-user"] = { value: email };
  // A Function URL origin sees its own hostname, so the viewer host travels in a header.
  request.headers["x-tunnel-host"] = { value: request.headers.host.value };
  return request;
}
