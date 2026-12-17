export const SOCKET_TICKET_PATH = "/api/socket-ticket";
export const SOCKET_TICKET_SUBPROTOCOL_PREFIX = "stella.ticket.";
export const LEGACY_SOCKET_TOKEN_SUBPROTOCOL_PREFIX = "stella.token.";
export const SOCKET_TICKET_TTL_MS = 30_000;
export const SOCKET_TICKET_REQUEST_TIMEOUT_MS = 10_000;

export const SOCKET_TICKET_PURPOSES = [
  "conversation",
  "live",
  "presence",
  "dictation",
  "voice",
] as const;

export type SocketTicketPurpose = (typeof SOCKET_TICKET_PURPOSES)[number];

export type SocketTicketSpec = {
  purpose: SocketTicketPurpose;
  resource?: string;
};

export type SocketTicketRequest = SocketTicketSpec & {
  batch?: SocketTicketSpec[];
};

export type SocketTicketResponse = {
  ticket: string;
  expiresAtMs: number;
  tickets?: Record<string, { ticket: string; expiresAtMs: number }>;
};

const TICKET_POOL_MAX = 128;
const TICKET_MIN_REMAINING_MS = 4_000;
const TICKET_REFRESH_LEAD_MS = 12_000;

const ticketPool = new Map<string, { ticket: string; expiresAtMs: number }>();
const inflightRequests = new Map<string, Promise<string>>();

const httpOriginOf = (socketUrl: string): string => {
  const url = new URL(socketUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  return url.origin;
};

const isTicket = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._-]{16,4096}$/u.test(value);

const poolKey = (
  origin: string,
  token: string,
  purpose: SocketTicketPurpose,
  resource: string,
): string => `${origin}\0${token}\0${purpose}\0${resource}`;

const putPooledTicket = (
  origin: string,
  token: string,
  purpose: SocketTicketPurpose,
  resource: string,
  ticket: string,
  expiresAtMs: number,
): void => {
  if (!isTicket(ticket) || !Number.isFinite(expiresAtMs)) return;
  if (ticketPool.size >= TICKET_POOL_MAX) {
    const now = Date.now();
    for (const [k, v] of ticketPool) {
      if (v.expiresAtMs <= now + TICKET_MIN_REMAINING_MS) ticketPool.delete(k);
    }
    if (ticketPool.size >= TICKET_POOL_MAX) {
      const oldest = ticketPool.keys().next().value;
      if (oldest !== undefined) ticketPool.delete(oldest);
    }
  }
  ticketPool.set(poolKey(origin, token, purpose, resource), { ticket, expiresAtMs });
};

const getPooledTicket = (
  origin: string,
  token: string,
  purpose: SocketTicketPurpose,
  resource: string,
  now: number,
): { ticket: string; expiresAtMs: number } | null => {
  const exact = ticketPool.get(poolKey(origin, token, purpose, resource));
  if (exact && exact.expiresAtMs - now >= TICKET_MIN_REMAINING_MS) return exact;
  if (purpose === "conversation" && resource) {
    const wildcard = ticketPool.get(poolKey(origin, token, "conversation", "*"));
    if (wildcard && wildcard.expiresAtMs - now >= TICKET_MIN_REMAINING_MS) return wildcard;
  }
  return null;
};

const DEFAULT_PREWARM_BATCH: SocketTicketSpec[] = [
  { purpose: "live" },
  { purpose: "conversation", resource: "*" },
  { purpose: "dictation" },
];

const fetchAndCacheTicket = async (args: {
  origin: string;
  token: string;
  purpose: SocketTicketPurpose;
  resource: string;
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<string> => {
  const key = poolKey(args.origin, args.token, args.purpose, args.resource);
  const existing = inflightRequests.get(key);
  if (existing) return existing;

  const task = (async () => {
    const batch = DEFAULT_PREWARM_BATCH.filter(
      (spec) => spec.purpose !== args.purpose || (spec.resource ?? "") !== args.resource,
    );
    const body: SocketTicketRequest = {
      purpose: args.purpose,
      ...(args.resource ? { resource: args.resource } : {}),
      ...(batch.length > 0 ? { batch } : {}),
    };
    const legacy = `${LEGACY_SOCKET_TOKEN_SUBPROTOCOL_PREFIX}${args.token}`;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      SOCKET_TICKET_REQUEST_TIMEOUT_MS,
    );
    try {
      const response = await args.fetchImpl(
        `${args.origin}${SOCKET_TICKET_PATH}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${args.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (!response.ok) return legacy;
      const value = (await response.json().catch(() => null)) as
        | Partial<SocketTicketResponse>
        | null;
      if (isTicket(value?.ticket) && typeof value?.expiresAtMs === "number") {
        putPooledTicket(
          args.origin,
          args.token,
          args.purpose,
          args.resource,
          value.ticket,
          value.expiresAtMs,
        );
      }
      if (value?.tickets && typeof value.tickets === "object") {
        for (const [entryKey, entry] of Object.entries(value.tickets)) {
          const sep = entryKey.indexOf(":");
          if (sep <= 0 || !entry || typeof entry !== "object") continue;
          const p = entryKey.slice(0, sep) as SocketTicketPurpose;
          const r = entryKey.slice(sep + 1);
          if (
            (SOCKET_TICKET_PURPOSES as readonly string[]).includes(p) &&
            isTicket(entry.ticket) &&
            typeof entry.expiresAtMs === "number"
          ) {
            putPooledTicket(args.origin, args.token, p, r, entry.ticket, entry.expiresAtMs);
          }
        }
      }
      return isTicket(value?.ticket)
        ? `${SOCKET_TICKET_SUBPROTOCOL_PREFIX}${value.ticket}`
        : legacy;
    } catch {
      return legacy;
    } finally {
      clearTimeout(timer);
      inflightRequests.delete(key);
    }
  })();

  inflightRequests.set(key, task);
  return task;
};

export const warmSocketTickets = async (args: {
  baseUrl: string;
  token: string;
  deviceId?: string;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<void> => {
  const fetchImpl =
    args.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
  const origin = httpOriginOf(args.baseUrl);
  await fetchAndCacheTicket({
    origin,
    token: args.token,
    purpose: args.deviceId ? "presence" : "live",
    resource: args.deviceId ?? "",
    fetchImpl,
  }).catch(() => undefined);
};

export const clearSocketTicketPool = (): void => {
  ticketPool.clear();
};

export const socketCredentialProtocol = async (args: {
  socketUrl: string;
  token: string;
  purpose: SocketTicketPurpose;
  resource?: string;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<string> => {
  const fetchImpl =
    args.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
  const origin = httpOriginOf(args.socketUrl);
  const resource = args.resource ?? "";
  const now = Date.now();
  const cached = getPooledTicket(origin, args.token, args.purpose, resource, now);
  if (cached) {
    if (cached.expiresAtMs - now < TICKET_REFRESH_LEAD_MS) {
      void fetchAndCacheTicket({
        origin,
        token: args.token,
        purpose: args.purpose,
        resource,
        fetchImpl,
      }).catch(() => undefined);
    }
    return `${SOCKET_TICKET_SUBPROTOCOL_PREFIX}${cached.ticket}`;
  }
  return await fetchAndCacheTicket({
    origin,
    token: args.token,
    purpose: args.purpose,
    resource,
    fetchImpl,
  });
};
