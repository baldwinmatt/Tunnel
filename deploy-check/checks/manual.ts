import type { ManualItem } from "../lib/phases.ts";

const TUNNEL_URL = "https://<TUNNEL_NAME>.<TUNNEL_DOMAIN>/";

/** Only a human with a browser, a Google account or a second machine can do these. */
export const MANUAL_CHECKS: ManualItem[] = [
  {
    id: "manual.google-login",
    area: "manual",
    serve: true,
    title: "Google login from a private window reaches the Tunnel",
    steps: `The CLI serves the fixture Origin behind the Tunnel. In a private window open ${TUNNEL_URL}: expect the login host, Google sign-in as the Owner, then the fixture page, with the address bar back on the Tunnel host. \`tunnel login\` in a terminal must complete in the browser too (this is the only check of Cognito's \`http://localhost:53682/callback\`).`,
  },
  {
    id: "manual.non-owner-login",
    area: "manual",
    title: "A Google account that is not the Owner is refused",
    steps: `1. In a private window open ${TUNNEL_URL} and sign in with a Google account that is not on the Allow-list: expect the generic page and no Tunnel content.
2. Run \`tunnel login\` and choose that same account: expect "this account is not allowed" and no stored token.`,
  },
  {
    id: "manual.browser-fidelity",
    area: "manual",
    serve: true,
    title: "Fixture page: form, multipart, redirect, cookies, headers, encoding",
    steps: `Signed in, open ${TUNNEL_URL} and work through every section of the page, recording each row in docs/release-checklist.md. Answer y when every row passed or its limit is recorded, n when one failed. Multiple Set-Cookie, duplicate headers and header order are recorded as observed, not pass or fail.`,
  },
  {
    id: "manual.headless-keyring",
    area: "manual",
    title: "Keyring fallback on headless Ubuntu",
    steps: `On a Linux machine with no secret service run \`tunnel login\`: expect one warning and ~/.config/tunnel/credentials.json written with mode 600.`,
  },
  {
    id: "manual.refresh-23h",
    area: "manual",
    title: "The 23 hour refresh of a long-running CLI",
    steps: `Leave a CLI serving for 24 hours: it must reconnect between 23 h and 23.5 h at an idle moment, and a Visitor request must work afterwards. Answer y once you have observed it; Enter to leave it pending.`,
  },
];
