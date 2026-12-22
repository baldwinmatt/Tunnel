//! The registry and key commands of spec section 7, over the table and key
//! store seams. Each writes its plain lines to `out`; none prints a key.

use std::io::Write;

use anyhow::Context;
use rand::{CryptoRng, Rng};

use crate::access::{self, Email};
use crate::claims::{self, NameClaim};
use crate::signing_keys::{self, Change, KeyStore};
use crate::table::Table;

pub async fn names_ls(table: &impl Table, now: u64, out: &mut impl Write) -> anyhow::Result<()> {
    let tunnels = claims::list_tunnels(table, now).await?;
    if tunnels.is_empty() {
        writeln!(out, "no names claimed")?;
    }
    let width = tunnels
        .iter()
        .map(|tunnel| tunnel.name.len())
        .max()
        .unwrap_or(0);
    for tunnel in tunnels {
        writeln!(out, "{:width$}  {}", tunnel.name, tunnel.presence)?;
    }
    Ok(())
}

pub async fn names_release(
    table: &impl Table,
    name: &str,
    force: bool,
    now: u64,
    out: &mut impl Write,
) -> anyhow::Result<()> {
    claims::release(table, name, force, now).await?;
    writeln!(
        out,
        "Released `{name}`: the name and its visitor list are deleted. Allow-list entries are unchanged."
    )?;
    if force {
        writeln!(
            out,
            "A CLI serving it stops at its next heartbeat (within 30 s)."
        )?;
    }
    Ok(())
}

pub async fn allow_add(
    table: &impl Table,
    email: &Email,
    now: u64,
    out: &mut impl Write,
) -> anyhow::Result<()> {
    access::allow_add(table, email, now).await?;
    writeln!(
        out,
        "Added {email} to the Allow-list. They can log in, and see a Tunnel once its visitor list names them (`tunnel visitors add`)."
    )?;
    Ok(())
}

pub async fn allow_rm(
    table: &impl Table,
    email: &Email,
    out: &mut impl Write,
) -> anyhow::Result<()> {
    let removed = access::allow_remove(table, email).await?;
    let tunnels = removed.tunnels_updated;
    let plural = if tunnels == 1 { "" } else { "s" };
    writeln!(
        out,
        "Removed {email} from the Allow-list and from the visitor lists of {tunnels} Tunnel{plural}."
    )?;
    writeln!(
        out,
        "Their Session stays valid until it expires (at most 12 hours after their login) but opens nothing. \
         `tunnel revoke --all` logs everyone out."
    )?;
    Ok(())
}

pub async fn allow_ls(table: &impl Table, out: &mut impl Write) -> anyhow::Result<()> {
    let emails = access::allow_list(table).await?;
    if emails.is_empty() {
        writeln!(out, "(the Allow-list is empty)")?;
    }
    for email in emails {
        writeln!(out, "{email}")?;
    }
    Ok(())
}

pub async fn visitors_add(
    table: &impl Table,
    name: &str,
    email: &Email,
    now: u64,
    name_is_default: bool,
    out: &mut impl Write,
) -> anyhow::Result<()> {
    if name_is_default {
        writeln!(
            out,
            "Using `{name}`, the current directory's name; pass --name to choose another Tunnel."
        )?;
    }
    if access::visitor_add(table, name, email, now).await? == NameClaim::Created {
        writeln!(out, "Claimed `{name}`.")?;
    }
    writeln!(
        out,
        "Added {email} to the visitors of `{name}` and to the Allow-list."
    )?;
    Ok(())
}

pub async fn visitors_rm(
    table: &impl Table,
    name: &str,
    email: &Email,
    out: &mut impl Write,
) -> anyhow::Result<()> {
    access::visitor_remove(table, name, email).await?;
    writeln!(
        out,
        "Removed {email} from the visitors of `{name}`. New requests are refused now; open streams end within about 30 s. \
         The Allow-list is unchanged (`tunnel allow rm` removes them everywhere)."
    )?;
    Ok(())
}

pub async fn visitors_ls(
    table: &impl Table,
    name: &str,
    out: &mut impl Write,
) -> anyhow::Result<()> {
    let visitors = access::visitor_list(table, name).await?;
    if visitors.is_empty() {
        writeln!(out, "(no visitors)")?;
    }
    for visitor in visitors {
        writeln!(out, "{visitor}")?;
    }
    Ok(())
}

pub async fn revoke(
    store: &impl KeyStore,
    change: Change,
    rng: &mut (impl Rng + CryptoRng),
    out: &mut impl Write,
) -> anyhow::Result<()> {
    signing_keys::change_keys(store, change, rng)
        .await
        .context("could not change the signing keys")?;
    match change {
        Change::Rotate => writeln!(
            out,
            "Rotated the signing key: new Sessions and Grants use a new key, and nobody is logged out. \
             Sessions signed before the previous rotation stop working."
        )?,
        Change::RevokeAll => writeln!(
            out,
            "Replaced both signing keys. Every Session and Grant is invalid once the edge and the Auth Lambda pick up the new keys \
             (the Lambda caches keys for up to 60 s)."
        )?,
    }
    Ok(())
}
