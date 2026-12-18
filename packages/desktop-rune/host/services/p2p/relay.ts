/**
 * The relay paired devices meet on: Stella's own, on Cloudflare (relay.stella.sh, workers/device-relay).
 * A phone reaches a computer through the computer's relay, so this covers both ends, whatever version the
 * phone runs. Every computer has a room of its own there, which its phones get with the address. There is
 * no other relay: past its monthly spending limit it refuses until the 1st.
 */
export const RELAY = "https://relay.stella.sh";

export const relayUrl = (room: string) => `${RELAY}/${room}/`;
