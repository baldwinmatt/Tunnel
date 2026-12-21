# Auth Lambda

Login host, Grants and Sessions. Token and cookie bytes: `docs/auth-tokens.md`; vectors: `spec/vectors/auth.json`.

## Environment

No variable has a default.

| Variable | Set by | Meaning |
| --- | --- | --- |
| `PARENT_DOMAIN` | P9 | Parent domain; Tunnel hosts are one label under `t.<PARENT_DOMAIN>`. |
| `LOGIN_HOST` | P9 | Fixed login host, `auth.t.<PARENT_DOMAIN>`. |
| `OWNER_EMAIL` | P9 | Always allowed by the Allow-list check. |
| `TABLE_NAME` | P9 | Registry table (`ALLOW#`, `JTI#` items). |
| `INGRESS_SECRET_ARN` | P9 | Secrets Manager secret holding the origin secret pair. |
| `INGRESS_HEADER` | P9 | Optional; header carrying the origin secret (default `x-tunnel-ingress`). |
| `KVS_ARN` | P9 | CloudFront KeyValueStore holding `current` and `previous` signing keys. |
| `COGNITO_DOMAIN` | P10 | Cognito domain hostname, without scheme. |
| `COGNITO_CLIENT_ID` | P10 | App client for the login host (public, PKCE). |
| `COGNITO_ISSUER` | P10 | Expected `iss` of the ID token. |
