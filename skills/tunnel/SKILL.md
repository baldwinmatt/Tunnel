---
name: tunnel
description: Tunnel a local port to an authenticated public URL with the `tunnel` CLI. Use when the user wants to share or open a localhost server from a phone or another machine, to let someone into or out of a Tunnel, or when a Tunnel page or command fails.
---

# Tunnel

`tunnel <port>` serves the Origin on localhost as `https://<name>.<domain>`. Visitors sign in with Google at the edge. The Owner always gets in; anyone else must be on that Tunnel's visitor list.

`tunnel --help` and `tunnel <command> --help` are the reference for commands and flags. `--help` works on any subcommand; `tunnel status` shows login, kill switch and online Tunnels.

## Serve a port

1. **Check the Origin answers**: `curl -sI http://127.0.0.1:<port>/` returns a status line. Tunnel speaks plain HTTP to `127.0.0.1`, then `::1`. Repeat with `-H 'Host: <name>.<domain>'`: if only that one is refused (Vite and other dev servers answer 403), add `--rewrite-host` in step 4.
2. **Pick the name** and pass it as `--name`. Without it the name is the current directory's.
3. **Check who gets in**: `tunnel visitors ls --name <name>`. Visitor lists outlive the CLI, so a reused name may already admit people. Tell the user who.
4. **Start** `tunnel <port> --name <name>` as a background process that stays running. Done when its output shows `state: online`.
5. **Report** the URL from the `Tunnel https://... -> ...` line, who can reach it, and how to stop it.

Stop with SIGINT (Ctrl-C) to your own process, which shuts the Tunnel down cleanly.

Each request prints as `METHOD path status time visitor`: read these to confirm traffic arrives.

## Let people in or out

| Goal | Command |
| --- | --- |
| Into one Tunnel | `tunnel visitors add <email> --name <name>` |
| Into every Tunnel the user has now | the above, once per name in `tunnel names ls` |
| Out of one Tunnel | `tunnel visitors rm <email> --name <name>` |
| Out of everything | `tunnel allow rm <email>` |

`allow add` alone opens no Tunnel. `visitors add` does both, and claims the name if it is new.

Add only addresses the user gave you. Confirm with `tunnel visitors ls --name <name>`.

## Ask the user first

These cut off someone who may be using the Tunnel: `--takeover` (stops the other CLI), `names release` (deletes the name and its visitors; `--force` also ends a live one), `revoke --all` (logs out everyone, the Owner included).

## When it fails

| Symptom | Cause and fix |
| --- | --- |
| Exit code 3 | Login expired. The user runs `tunnel login`; it needs their browser. |
| A command hangs silently on macOS | A rebuilt binary is waiting on a keychain dialog. The user answers it. |
| Name is held by a live lease | Another CLI is serving it. Use another name, or ask about `--takeover`. |
| Origin rejects the host ("blocked request", invalid host) | Restart with `--rewrite-host`: the Origin then sees `Host: localhost:<port>` and a matching `Origin`. Links or redirects it builds from `Host` will point at localhost; the Visitor's host is in `X-Forwarded-Host`. |
| Visitor sees "Not Active" | Tunnel offline, or that account is not on the visitor list. The page is the same for both on purpose. |
| WebSocket or hot reload fails (501) | Visitor WebSockets are unsupported. SSE works. |
| Large upload or download fails, or a stream is cut | A platform limit: see [known limits](https://github.com/baldwinmatt/Tunnel/blob/main/docs/known-limits.md). |

## Deploying or operating the stack

First deploy, kill switch, key rotation, logs and teardown: [runbooks](https://github.com/baldwinmatt/Tunnel/blob/main/docs/runbooks.md). No `tunnel` config yet (`~/.config/tunnel/config.toml`) means starting there.
