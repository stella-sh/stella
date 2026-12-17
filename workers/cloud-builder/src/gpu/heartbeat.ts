import { fleet, settings } from "./settings.js";

// Only a lease generation's random capability can read this timestamp. The
// request neither extends funding nor lets a guest issue commands or touch keys.
export async function gpuHeartbeat(request: Request, env: Cloudflare.Env) {
  const credential = /^Bearer ([0-9a-f-]{36})\.([0-9a-f-]{36})$/.exec(request.headers.get("authorization") ?? "");
  const headers = { "cache-control": "no-store" };
  if (!credential || !settings(env)) return new Response(null, { status: 404, headers });
  const deadline = await fleet(env).heartbeat(credential[1]!, credential[2]!);
  return deadline === null
    ? new Response(null, { status: 404, headers })
    : Response.json(deadline, { headers });
}
