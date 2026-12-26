# CLI

The CLI logs in with Google through the stack's Cognito user pool. Cognito's identity pool maps only the Owner's verified `email` to an AWS role; any other Google account gets no credentials.

The Google OAuth client and its secret are created before the first deploy: see [First deploy](runbooks.md#first-deploy).

## Commands

- `tunnel init --outputs <file>` writes `~/.config/tunnel/config.toml` (mode `0600`, no secrets) from `cdk deploy --outputs-file <file>`. Without `--outputs` it asks for each value on stdin. Keys: `region`, `domain`, `login_domain`, `client_id`, `user_pool_id`, `identity_pool_id`, `iot_endpoint`, `table`, `signing_key_store_arn`, and an optional `profile`.
- Every command reads that file; a flag (`--table`, `--region`, ...) or its `TUNNEL_*` variable overrides the file key by key. Flags go after the port or the subcommand. A key a command needs and cannot find is named in the error.
- `tunnel login` opens the browser, completes authorization-code login with PKCE on `http://localhost:53682/callback` (the listener answers on both `127.0.0.1` and `[::1]`), and stores the refresh token (valid 30 days). If the port is busy it says so and stops.
- `tunnel status` prints the login state, then (when logged in or using `--profile`) the registry check, the kill switch, the online Tunnels and an HTTPS `HEAD` of `https://<domain>/`, expecting a redirect to the login host or the generic 404 page. It never prints a token.
- `tunnel <port>` takes AWS credentials from the login (`--profile` uses that AWS profile instead). It claims the name, then serves until Ctrl-C. `--name <n>` serves that name (lowercased; it must already follow the name rules), `--random` claims a random `adjective-noun-xxxx` name, and with neither the name comes from the current directory. A name the Owner already holds is served as it is. If another CLI holds the name with a live lease, the command says its state and the seconds left on the lease and stops; `--takeover` overwrites that CLI's presence, and it exits as displaced. `-v` traces frames. `--rewrite-host` is for an Origin that refuses the Tunnel's host name (see "Origin side" in the [spec](spec.md#3-components)).
- `tunnel names ls` lists claimed names with state and lease. `tunnel names release <name>` deletes the name and its visitor list; it refuses a name with a live lease unless `--force`, which also ends the CLI serving it. Allow-list entries stay.
- `tunnel allow add|rm <email>`, `tunnel allow ls`; `tunnel visitors add|rm <email> [--name <n>]`, `tunnel visitors ls [--name <n>]`. Emails are trimmed and lowercased. `visitors add` also adds the person to the Allow-list, and claims the name if it is not claimed yet. `allow rm` removes the person from the Allow-list and from every Tunnel's visitors in one transaction (above 99 Tunnels, in batches with the Allow-list entry last; run it again after a failure). Their Session stays valid until it expires but opens nothing.
- `tunnel revoke --rotate` is the routine rotation (`previous := current`, `current := new`; nobody is logged out). `tunnel revoke --all` replaces both signing keys, so every Session and Grant becomes invalid once the edge and the Auth Lambda (which caches keys for up to 60 s) pick up the new keys. Both write the KeyValueStore in one `UpdateKeys` with `IfMatch`, retry once on a conflict, and never print a key. The Owner role holds `DescribeKeyValueStore`, `GetKey` and `UpdateKeys` on that store only.
- Leases and `names release` compare against this machine's clock, so keep it in sync (a skewed clock can misjudge a live lease).
- Exit codes: `0` success, `1` failure, `2` usage error, `3` login required (no login or an expired refresh token; run `tunnel login`).
- A rejected or expired refresh token ends the run with "run `tunnel login`". A Google account other than the Owner's is refused by a Cognito Pre Token Generation trigger before any token is issued; `tunnel login` then says "this account is not allowed to use this Tunnel".
- After the first credentials the CLI attaches the stack's IoT policy (`TunnelCliPolicy`) to the Cognito identity; IoT Core checks that policy as well as the role's IAM policy.

What only a deployed run can confirm about login and the registry commands is listed in [First-deploy items](release-checklist.md#4-first-deploy-items).

The refresh token lives in the OS keychain. If the keychain cannot be used (no secret service on a headless Linux box, for instance), it is kept in `~/.config/tunnel/credentials.json` with mode `0600` and the CLI warns at login. While that file exists it is the current login; a later successful keychain save removes it. ID and access tokens and the AWS credentials are never written to disk.
