/**
 * What a client tells the owner store it understands, so a request that needs newer semantics can be
 * refused with a retryable "update Stella" error instead of being served the old, unsafe way. A client
 * that sends nothing is treated as the oldest client.
 *
 * Capabilities are short tokens in one comma-separated header. Each one is a promise about the client's
 * behaviour, never a version number: add a token when a request starts relying on new client behaviour,
 * and never change what an existing token promises.
 */
export const CLIENT_CAPABILITIES_HEADER = "x-stella-capabilities";

export const CLIENT_CAPABILITY = {
  /**
   * The request id of this connector action was minted for this request and has never been sent before,
   * so no earlier attempt can exist anywhere (including on a server older than receipts).
   */
  freshConnectorRequestId: "connector-request-id.fresh",
} as const;

export type ClientCapability = (typeof CLIENT_CAPABILITY)[keyof typeof CLIENT_CAPABILITY];

/** The reason on the retryable error a request gets when its client is too old for what it asks. */
export const CLIENT_UPGRADE_REQUIRED = "client_upgrade_required";

/** The reason a store gives while the owner's data needs a newer writer than the store's own code. */
export const OWNER_WRITER_FLOOR = "owner_writer_floor";

const TOKEN = /^[a-z0-9][a-z0-9.-]{0,63}$/u;
const MAX_CAPABILITIES = 32;

export const parseClientCapabilities = (header: string | null | undefined): string[] => {
  if (!header) return [];
  const found = new Set<string>();
  for (const part of header.split(",")) {
    const token = part.trim().toLowerCase();
    if (TOKEN.test(token)) found.add(token);
    if (found.size >= MAX_CAPABILITIES) break;
  }
  return [...found];
};

export const formatClientCapabilities = (capabilities: readonly ClientCapability[]): string =>
  [...new Set(capabilities)].join(", ");
