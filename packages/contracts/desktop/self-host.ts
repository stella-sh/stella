import type { PairingStatusResponse, ServerDiscovery } from "../self-host.js";

export type DesktopServerState = {
  canSwitch: boolean;
  selfHosted: boolean;
  serverId: string | null;
  name: string | null;
  backendUrl: string | null;
};

export const DESKTOP_HOSTED_SERVER_ID = "hosted";
/** Not a server's id: made on several servers, or nobody knows on which. */
export const UNKNOWN_SERVER = "?";
/** "1" for the runtime when a start couldn't tell this server's chats from the others: only ones noted here open. */
export const CHAT_SERVERS_UNREAD_ENV = "STELLA_CHAT_SERVERS_UNREAD";

export type DesktopServerEntry = {
  id: string;
  kind: "hosted" | "self-hosted";
  name: string;
  origin: string | null;
  active: boolean;
  signedIn: boolean;
};

export type SelfHostSwitchResult =
  | { ok: true; relaunching: boolean }
  | { ok: false; reason: "needs_pairing" | "error"; error: string };

export type SelfHostInspectResult =
  | { ok: true; server: string; discovery: ServerDiscovery }
  | { ok: false; error: string };

export type SelfHostConnectResult =
  | { ok: true; relaunching: boolean }
  | { ok: false; error: string };

export type SelfHostPairingStartResult =
  | { ok: true; pairingId: string; link: string; expiresAt: number }
  | { ok: false; error: string };

export type SelfHostPairingStatusResult =
  | ({ ok: true } & PairingStatusResponse)
  | { ok: false; error: string };
