/**
 * The relay's monthly spending limits, so an open relay can't run up a bill: every room adds what its
 * traffic cost to the month's meter, and the relay refuses once the month's total, or one room's share,
 * is past its limit. Both start again on the 1st (UTC). A refusing relay answers its pings with 503, so
 * computers move to Stella's servers.
 */
export const month = () => new Date().toISOString().slice(0, 7);

/** Limits are set in dollars (wrangler.jsonc) and kept in millionths of one. */
const MICRO = 1_000_000;
export const monthlyLimit = (env: Env) => Number(env.MONTHLY_USD) * MICRO;
export const roomLimit = (env: Env) => Number(env.ROOM_MONTHLY_USD) * MICRO;

/**
 * What a room's traffic costs at Cloudflare's prices: each message into the room (20 to a billed request
 * at $0.15 a million), each second the room is awake (128 MB at $12.50 a million GB-seconds), and the
 * porters' CPU (about 31 s a GB at $0.02 a million ms). Measured: 1 GB of files cost about $0.0014.
 */
export const cost = (messages: number, awakeMs: number, bytes: number) =>
  messages * 0.0075 + (awakeMs / 1000) * 0.125 * 12.5 + (bytes / 1024 ** 3) * 650;

/** What each location remembers: whether the month's total, or one room, is past its limit. */
const marker = (room?: string) => new Request(`https://limits.invalid/${month()}/${room ?? "all"}`);
const MARK_SECONDS = 300;

export const remember = (room: string | undefined, full: boolean) =>
  caches.default.put(marker(room), new Response(full ? "1" : "0", { headers: { "cache-control": `max-age=${MARK_SECONDS}` } }));

/** Whether this relay is refusing, for everyone or for this room. The month's meter is asked at most every few minutes per location. */
export const refusing = async (env: Env, room?: string): Promise<boolean> => {
  if (room) {
    let shut = await (await caches.default.match(marker(room)))?.text();
    if (shut === undefined) {
      shut = (await env.ROOMS.getByName(room)
        .full()
        .catch(() => false))
        ? "1"
        : "0";
      await remember(room, shut === "1");
    }
    if (shut === "1") return true;
  }
  const known = await (await caches.default.match(marker()))?.text();
  if (known !== undefined) return known === "1";
  const full = await env.METER.getByName(month())
    .full()
    .catch(() => false);
  await remember(undefined, full);
  return full;
};
