import type {
  CloudExecutionSelection,
  LegacyCloudExecutionSelection,
} from "../agent-engine.js";
import { NEEDS_ACCOUNT } from "./protocol.js";

export const ENGINE_PROVIDERS = ["anthropic", "chatgpt"] as const;
export type EngineProvider = (typeof ENGINE_PROVIDERS)[number];

export type ClaudeLoginPlace =
  | {
      kind: "cloud";
      active?: boolean;
      loginEndsAt?: number;
      loginEnded?: boolean;
      updatedAt: number;
    }
  | {
      kind: "device";
      deviceId: string;
      deviceName?: string;
      isDefault?: boolean;
      active?: boolean;
      updatedAt: number;
    };

export type EngineConnection = {
  provider: EngineProvider;
  accountId: string;
  label: string;
  email?: string;
  plan?: string;
  /** A Claude account's Team or Enterprise seat tier, as Anthropic's profile gives it (contracts/claude-plan.ts). */
  seatTier?: string;
  name?: string;
  status?: "signed_out" | "reauth_required";
  planUsage?: boolean;
  clientId?: string;
  active: boolean;
  places?: ClaudeLoginPlace[];
  updatedAt: number;
};

export type ClaudeInUseReason = "selected" | "own_login" | "other_login";

export type ClaudePlaceStatus = {
  kind: "cloud" | "device";
  deviceId?: string;
  deviceName?: string;
  cliInstalled?: boolean;
  inUse: { accountId: string; email?: string; reason: ClaudeInUseReason } | null;
  ownLogin?: { accountId: string; email?: string };
  missingChosen: boolean;
  updatedAt: number;
};

export type ClaudeOverview = {
  chosenAccountId: string | null;
  places: ClaudePlaceStatus[];
};

export type ChatGptSharedRegistration = {
  clientId: string;
  email?: string;
  name?: string;
  updatedAt: number;
};

export type EngineSettings = {
  execution: LegacyCloudExecutionSelection;
  selection?: CloudExecutionSelection;
  /** When the account's pick was saved; null only when the account has none. */
  selectedAt: number | null;
  /**
   * The account has a pick this server can't read (a newer server saved it): `selection` is only a
   * stand-in, so a device keeps its own model and never writes over the pick. Older servers leave it out.
   */
  selectionUnreadable?: true;
  connections: EngineConnection[];
  chatGptRegistrations: ChatGptSharedRegistration[];
  claude?: ClaudeOverview;
};

export const isEngineConnectionUsable = (connection: EngineConnection): boolean =>
  connection.provider === "anthropic"
    ? (connection.places ?? []).some((place) => place.kind === "cloud")
    : !connection.status && connection.planUsage !== false;

/** The account's pick after a conditional write; `selection` is null when the stored pick is unreadable. */
export type EngineSelectionWrite = {
  applied: boolean;
  selection: CloudExecutionSelection | null;
  selectedAt: number | null;
};

/**
 * Whether a store refused an engine call only because it predates it: the cloud answers
 * "Unknown function", and a computer's own store asks for an account.
 */
export const isUnsupportedEngineCall = (error: unknown): boolean => {
  const { code, message, reason } = (error ?? {}) as { code?: unknown; message?: unknown; reason?: unknown };
  return (
    (code === "NOT_FOUND" && typeof message === "string" && message.startsWith("Unknown function")) ||
    (code === "FORBIDDEN" && reason === NEEDS_ACCOUNT)
  );
};

export type ClaudeLocalLogin = { email: string; plan?: string; isDefault?: boolean };

export type EngineCalls = {
  "engines.cancelConnect": {
    args: { connectId: string };
    result: null;
  };
  "engines.startConnect": {
    args: {
      provider: "chatgpt";
      redirectPort?: number;
      accountId?: string;
      clientId?: string;
      enablePlanUsage?: boolean;
    };
    result: { connectId: string; authorizeUrl: string; redirectUri: string };
  };
  "engines.finishConnect": {
    args: { connectId: string; pastedInput: string };
    result: { accountId: string; planUsage: boolean };
  };
  "engines.shareChatGptRegistration": {
    args: { clientId: string; email?: string; name?: string };
    result: null;
  };
  "engines.reportClaudeLogins": {
    args: {
      deviceId: string;
      deviceName?: string;
      logins: ClaudeLocalLogin[];
      cliInstalled?: boolean;
    };
    result: null;
  };
  "engines.chooseClaudeAccount": {
    args: { accountId?: string };
    result: null;
  };
  "engines.startClaudeDeviceLogin": {
    args: { deviceId: string; email?: string };
    result: { loginId: string; authorizeUrl: string };
  };
  "engines.finishClaudeDeviceLogin": {
    args: { deviceId: string; loginId: string; code: string };
    result: { email?: string };
  };
  "engines.cancelClaudeDeviceLogin": {
    args: { deviceId: string; loginId: string };
    result: null;
  };
  "engines.startClaudeCloudLogin": {
    args: { email?: string };
    result: { loginId: string; authorizeUrl: string };
  };
  "engines.finishClaudeCloudLogin": {
    args: { loginId: string; code: string };
    result: { accountId: string; email: string };
  };
  "engines.cancelClaudeCloudLogin": {
    args: { loginId: string };
    result: null;
  };
  "engines.signOutClaudeCloud": {
    args: { accountId: string };
    result: null;
  };
  "engines.disconnect": {
    args: { provider: EngineProvider; accountId?: string; forget?: boolean };
    result: { revoked: boolean } | null;
  };
  "engines.setActiveAccount": {
    args: { provider: EngineProvider; accountId: string; deviceId?: string };
    result: null;
  };
  "engines.setExecution": {
    args: { execution: CloudExecutionSelection };
    result: null;
  };
  /** Saves `execution` only if the account has no pick at all; an automatic default, never a user's pick. */
  "engines.setExecutionIfUnpicked": {
    args: { execution: CloudExecutionSelection };
    result: EngineSelectionWrite;
  };
  /** The models an engine offers: the account's ChatGPT plan, or (from a computer's own store) that computer's ChatGPT or Claude Code. */
  "engines.listModels": {
    args: { provider: "chatgpt" | "anthropic" };
    result: { models: Array<{ id: string; name: string; description?: string }> } | null;
  };
};

export type EngineViews = {
  "engines.get": { args: Record<string, never>; result: EngineSettings };
};
