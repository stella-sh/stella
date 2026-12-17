/**
 * Which relay this computer's device link sits on. A phone reaches a computer through the computer's
 * relay, so this choice covers both ends, whatever version the phone runs. Stella's relay on Cloudflare
 * (relay.stella.sh, workers/device-relay) comes first; it refuses once past its monthly spending limit.
 * Stella's two servers back it up, nearest one first, for now; the public relay network ("default")
 * carries the link only while none of them answers.
 */
export const CLOUDFLARE_RELAY = "https://relay.stella.sh";
const SERVER_RELAYS = ["https://relay-us.stella.sh", "https://relay-eu.stella.sh"];
export const STELLA_RELAYS = [CLOUDFLARE_RELAY, ...SERVER_RELAYS];
export const PUBLIC_RELAYS = "default";
const PUBLIC_PING = "https://use1-1.relay.n0.iroh.link";

const PING_MS = 3_000;
const SECOND_LOOK_MS = 5_000;
const CHECK_MS = 5 * 60_000;
const MIN_GAP_MS = 60_000;

/** This computer's room on the Cloudflare relay: its pings go there, since a room past its monthly limit refuses on its own. */
let room = "";
export const useRelayRoom = (name: string) => {
  room = name;
};

const answers = async (relay: string): Promise<boolean> => {
  try {
    const reply = await fetch(relay === CLOUDFLARE_RELAY && room ? `${relay}/${room}/ping` : `${relay}/ping`, { cache: "no-store", signal: AbortSignal.timeout(PING_MS) });
    await reply.arrayBuffer();
    return reply.ok;
  } catch {
    return false;
  }
};

/** Whether it answers now, or on a second look: one lost ping moves nothing. */
const steady = async (relay: string): Promise<boolean> => {
  if (await answers(relay)) return true;
  await new Promise((done) => setTimeout(done, SECOND_LOOK_MS));
  return await answers(relay);
};

/** The first relay to answer in the order above, the public ones when only those do, null when nothing does (offline). */
export const pickRelay = async (): Promise<string | null> => {
  if (await answers(CLOUDFLARE_RELAY)) return CLOUDFLARE_RELAY;
  const answered = (relay: string) => answers(relay).then((ok) => (ok ? relay : Promise.reject(new Error("no answer"))));
  return await Promise.any(SERVER_RELAYS.map(answered)).catch(async () => ((await answers(PUBLIC_PING)) ? PUBLIC_RELAYS : null));
};

/** The address the engine takes: on Cloudflare, every computer has a room of its own, which its phones get with the address. */
export const relayUrl = (relay: string, room: string) => (relay === CLOUDFLARE_RELAY ? `${relay}/${room}/` : relay);

const stellaRelay = (relay: string) => STELLA_RELAYS.find((own) => new URL(own).host === new URL(relay).host.replace(/\.$/, "")) ?? null;

type RelayWatch = {
  /** The relay the link is on: the one the engine names, or the one it was started with. */
  current(): Promise<string | null>;
  /** Whether moving off a relay that works would interrupt someone. */
  busy(): boolean;
  move(relay: string): Promise<void>;
};

/** Moves the link when its relay stops answering, and back to the first choice once that answers and nobody is using it. */
export const watchRelay = (link: RelayWatch) => {
  let stopped = false;
  let checking = false;
  let last = Date.now();

  const check = async () => {
    if (stopped || checking || Date.now() - last < MIN_GAP_MS) return;
    checking = true;
    last = Date.now();
    try {
      const current = await link.current();
      if (!current) return;
      const own = current === PUBLIC_RELAYS ? null : stellaRelay(current);
      if (own) {
        if ((await steady(own)) && (own === CLOUDFLARE_RELAY || link.busy() || !(await answers(CLOUDFLARE_RELAY)))) return;
      } else if (link.busy()) return;
      const next = await pickRelay();
      if (stopped || !next || next === (own ?? PUBLIC_RELAYS) || (!own && link.busy())) return;
      console.warn(`[p2p] the device link moves from ${own ?? "the public relays"} to ${next === PUBLIC_RELAYS ? "the public relays" : next}`);
      await link.move(next);
    } catch (error) {
      console.error("[p2p] relay check:", error);
    } finally {
      checking = false;
    }
  };

  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref?.();
  return {
    check: () => void check(),
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
};