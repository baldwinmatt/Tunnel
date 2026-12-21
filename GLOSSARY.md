# Glossary

**Tunnel**: A named, authenticated path from the public internet to one Origin on the Owner's machine. Exists while the CLI is serving it.

**Origin**: The local resource a Tunnel exposes, such as a web server on a localhost port.

**Owner**: The person who runs the CLI and serves Origins. v1 has exactly one.

**Visitor**: An authenticated person who reaches a Tunnel from a browser or phone. Must be on the allow-list.

**Allow-list**: The set of identities permitted to authenticate at all.

**Relay**: The cloud-side component that accepts traffic for a Tunnel and forwards it to the Owner's machine.

**Edge**: The public entry point where Visitors are authenticated, before any traffic reaches a Tunnel.

**CLI**: The program the Owner runs to serve an Origin as a Tunnel.

**Name**: The subdomain a Tunnel is served under. Claimed by the Owner on first use and held until released.

**Tunnel visitor list**: The Visitors permitted to reach one particular Tunnel. Empty means only the Owner.

**Session**: A Visitor's proof of having signed in to one Tunnel, valid only on that Tunnel's host for up to 12 hours from sign-in. Removing someone from the Allow-list ends their access to every Tunnel at once; the Session itself simply expires.

**Tunnel domain**: The dedicated domain beneath which every Name and the sign-in page live. A Session is never shared between hosts within it.

**Grant**: A one-time, short-lived pass issued at sign-in that lets a Visitor start a Session on one specific Tunnel.

**Takeover**: The Owner deliberately starts serving a Name that another CLI is already serving, displacing it. The displaced CLI stops and says why.
