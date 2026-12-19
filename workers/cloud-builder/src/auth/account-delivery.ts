import { readJsonObject } from "../http/body.js";

export type Device = "phone" | "desktop";
export type VerifiedIdentity = {
  id: string;
  email: string;
  emailVerified: true;
};
export type DeliveryBinding = {
  issue(identity: VerifiedIdentity, platform: Device): Promise<Response>;
};
export const empty = (status: number) =>
  new Response(null, {
    status,
    headers: { "cache-control": "private, no-store" },
  });

// Hands an enrolled account over to its own service. No routing decision rests on
// text a client supplies: only identities from our own active, verified sessions
// may match the server-held digest list (ACCOUNT_DELIVERY_DIGESTS, SHA-256 of the
// trimmed lowercase email). With no list, or no match, the answer is an empty 204
// and nothing is forwarded. No third-party sign-in token is forwarded.
export async function deliver(
  request: Request,
  enrolled: string | undefined,
  resolve: (headers: Headers) => Promise<Response>,
  binding?: DeliveryBinding,
): Promise<Response> {
  if (!enrolled?.trim()) return empty(204);
  const auth = request.headers.get("authorization");
  if (!auth || !/^Bearer [^\s,]{1,4096}$/i.test(auth)) return empty(401);
  const body = await readJsonObject(request, 128);
  if (!body.ok) return empty(body.status);
  const { platform } = body.value;
  if (platform !== "desktop" && platform !== "phone") return empty(400);
  const session = await resolve(new Headers({ authorization: auth }));
  if (!session.ok) return empty(session.status === 401 ? 401 : 503);
  const record = await session.json<{
    user?: {
      id?: string;
      email?: string;
      emailVerified?: boolean;
      isAnonymous?: boolean;
    };
    session?: { userId?: string; expiresAt?: string };
  } | null>();
  const user = record?.user;
  if (
    !user?.id ||
    record?.session?.userId !== user.id ||
    !(Date.parse(record.session.expiresAt ?? "") > Date.now())
  )
    return empty(401);
  if (user.isAnonymous || user.emailVerified !== true || !user.email)
    return empty(204);
  const email = user.email.trim().toLowerCase();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(email),
  );
  const key = Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
  if (!enrolled.split(/[,\s]+/u).includes(key)) return empty(204);
  if (!binding) return empty(503);
  return binding.issue({ id: user.id, email, emailVerified: true }, platform);
}
