import { manualCheck, type DeployCheck } from "./support.ts";

export const browserFidelity: DeployCheck[] = [
  manualCheck({
    id: "browser-fidelity.fixture",
    area: "browser-fidelity",
    serve: true,
    title: "Fixture page: form, multipart, redirect, cookies, headers, encoding",
    steps: `The fixture Origin is serving behind the Tunnel (this run started it). In a signed-in browser open https://<TUNNEL_NAME>.<TUNNEL_DOMAIN>/ and work through every section of the page.
Record each result in the table in docs/release-checklist.md, then answer here: y when every row passed or its limit is recorded, n when one failed.
Multiple Set-Cookie, duplicate headers and header order are recorded as observed, not pass/fail: add any limit to the docs.`,
  }),
];
