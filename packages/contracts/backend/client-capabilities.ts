export const CLIENT_CAPABILITIES_HEADER = "x-stella-capabilities";

export const CLIENT_CAPABILITY = {
  freshConnectorRequestId: "connector-request-id.fresh",
} as const;

export type ClientCapability = (typeof CLIENT_CAPABILITY)[keyof typeof CLIENT_CAPABILITY];

export const CLIENT_UPGRADE_REQUIRED = "client_upgrade_required";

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
