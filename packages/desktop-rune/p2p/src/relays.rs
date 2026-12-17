//! Which relay this device sits on: Stella's own unless its start names another.

use iroh::defaults::prod::default_relay_map;
use iroh::{RelayMode, RelayUrl};

const STELLA_RELAYS: [&str; 2] = ["https://relay-us.stella.sh", "https://relay-eu.stella.sh"];

fn ours() -> impl Iterator<Item = RelayUrl> {
    STELLA_RELAYS.iter().map(|url| url.parse().expect("our relay URLs parse"))
}

/// `relay` is the start's: none for the nearest of Stella's, "default" for the public ones, or a URL.
/// A computer's host names one and moves the link when it stops answering; a phone names none, since
/// it reaches a computer through the computer's relay, whichever that is.
pub(crate) fn mode(relay: Option<&str>) -> Result<RelayMode, String> {
    Ok(match relay {
        None => RelayMode::custom(ours()),
        Some("default") => RelayMode::Default,
        Some(url) => RelayMode::custom([url.parse::<RelayUrl>().map_err(|e| format!("relay {url} isn't a URL: {e}"))?]),
    })
}

/// Codes and peer records can name any relay; only Stella's and the public ones are dialed from them.
pub(crate) fn known(url: &RelayUrl) -> bool {
    ours().any(|own| own == *url) || default_relay_map().contains(url)
}