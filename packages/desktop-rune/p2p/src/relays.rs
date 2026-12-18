//! Which relay this device sits on: Stella's own, on Cloudflare (relay.stella.sh, workers/device-relay),
//! and no other. There, every device has a room; a computer's host names its own, a phone names none
//! and sits in a room of its own key, and each reaches the other in the other's room.

use iroh::{EndpointId, RelayMode, RelayUrl};

const STELLA_RELAY_HOST: &str = "relay.stella.sh";

/// This device's room when its start names none: the first half of its key, the same at every start.
fn own(id: &EndpointId) -> RelayUrl {
    let room: String = id.as_bytes()[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!("https://{STELLA_RELAY_HOST}/{room}/").parse().expect("our relay URL parses")
}

/// `relay` is the start's: a URL, or none (or the old "default") for this device's own room.
pub(crate) fn mode(relay: Option<&str>, id: &EndpointId) -> Result<RelayMode, String> {
    Ok(match relay {
        None | Some("") | Some("default") => RelayMode::custom([own(id)]),
        Some(url) => RelayMode::custom([url.parse::<RelayUrl>().map_err(|e| format!("relay {url} isn't a URL: {e}"))?]),
    })
}

/// Codes and peer records can name any relay; only Stella's is dialed from them. Any other (the old
/// servers, the public relays) is left out, and the peer's current relay is looked up by its key.
pub(crate) fn known(url: &RelayUrl) -> bool {
    url.host_str() == Some(STELLA_RELAY_HOST)
}
