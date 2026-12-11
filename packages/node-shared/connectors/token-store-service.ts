import {
  beginConnectorTokenRefresh,
  claimConnectorTokenReference,
  CONNECTOR_CREDENTIAL_AUTHORITY,
  deleteStoredConnectorTokens,
  endConnectorTokenRefresh,
  readStoredConnectorTokenEntry,
  releaseConnectorTokenReference,
  removeConnectorAndUnreferencedTokens,
  writeStoredConnectorToken,
  type ConnectorCredentialProcess,
  type ConnectorTokenCommit,
  type ConnectorTokenPayload,
} from "./token-store.js";

/**
 * What a process without its own access to protected storage (the runtime
 * worker) asks the desktop, which owns the credential authority. Every
 * successful answer carries `authority`; a writer that predates it omits it,
 * and requesters refuse such a writer for anything that needs a revision,
 * a pending reference or a combined removal.
 *
 * Saves and deletes name what they are: a save is a new sign-in
 * (`commit: "sign-in"`) or a refresh fenced by its lease and revision, and a
 * delete is an explicit `intent: "forget"`. A writer that predates these
 * sends neither and is refused, since its saves can't be told apart from an
 * unfenced refresh commit.
 */
export type ConnectorTokenStoreRequest =
  | { operation: "load"; tokenKey: string }
  | {
      operation: "save";
      tokenKey: string;
      payload: ConnectorTokenPayload;
      commit?: "sign-in" | "refresh";
      expectedRevision?: number;
      refreshLease?: string;
    }
  | { operation: "delete"; tokenKeys: string[]; intent?: "forget" }
  | { operation: "claim"; tokenKey: string; owner: ConnectorCredentialProcess }
  | { operation: "release-claim"; claimId: string }
  | { operation: "refresh-begin"; tokenKey: string; owner: ConnectorCredentialProcess }
  | { operation: "refresh-end"; tokenKey: string; lease: string }
  | { operation: "remove-connector"; id: string };

export type ConnectorTokenStoreResult =
  | {
      ok: true;
      authority?: number;
      payload?: ConnectorTokenPayload | null;
      revision?: number;
      committed?: boolean;
      claimId?: string;
      admitted?: boolean;
      lease?: string;
      removedCommands?: unknown[];
      removedApis?: unknown[];
      deletedTokenKeys?: string[];
    }
  | { ok: false; reason: string };

const text = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

const owner = (value: unknown): ConnectorCredentialProcess | null => {
  const candidate = value as { pid?: unknown; identity?: unknown } | null;
  if (!candidate || typeof candidate !== "object") return null;
  if (typeof candidate.pid !== "number" || !Number.isInteger(candidate.pid) || candidate.pid <= 0) {
    return null;
  }
  if (candidate.identity !== null && typeof candidate.identity !== "string") return null;
  return { pid: candidate.pid, identity: candidate.identity };
};

const INVALID = { ok: false as const, reason: "invalid_request" };

const OUTDATED_CLIENT = { ok: false as const, reason: "credential_client_outdated" };

const commitOf = (request: Record<string, unknown>): ConnectorTokenCommit | null => {
  const lease = text(request.refreshLease);
  if (typeof request.expectedRevision === "number" && lease) {
    return { kind: "refresh", expectedRevision: request.expectedRevision, lease };
  }
  if (request.commit === "sign-in") return { kind: "sign-in" };
  return null;
};

export const serveConnectorTokenStoreRequest = async (
  stellaDataDir: string,
  raw: unknown,
): Promise<ConnectorTokenStoreResult> => {
  const request = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const authority = CONNECTOR_CREDENTIAL_AUTHORITY;
  switch (request.operation) {
    case "load": {
      const tokenKey = text(request.tokenKey);
      if (!tokenKey) return INVALID;
      return { ok: true, authority, ...(await readStoredConnectorTokenEntry(stellaDataDir, tokenKey)) };
    }
    case "save": {
      const tokenKey = text(request.tokenKey);
      const payload = request.payload as ConnectorTokenPayload | undefined;
      if (!tokenKey || !payload || typeof payload !== "object" || !text(payload.accessToken)) {
        return INVALID;
      }
      const commit = commitOf(request);
      if (!commit) return request.commit === "refresh" ? INVALID : OUTDATED_CLIENT;
      const saved = await writeStoredConnectorToken(stellaDataDir, tokenKey, payload, commit);
      return {
        ok: true,
        authority,
        committed: saved.committed,
        revision: saved.revision,
        ...(saved.committed ? {} : { payload: saved.payload }),
      };
    }
    case "delete": {
      if (!Array.isArray(request.tokenKeys)) return INVALID;
      if (request.intent !== "forget") return OUTDATED_CLIENT;
      await deleteStoredConnectorTokens(
        stellaDataDir,
        request.tokenKeys.filter((key): key is string => typeof key === "string"),
      );
      return { ok: true, authority };
    }
    case "claim": {
      const tokenKey = text(request.tokenKey);
      const by = owner(request.owner);
      if (!tokenKey || !by) return INVALID;
      return {
        ok: true,
        authority,
        claimId: await claimConnectorTokenReference(stellaDataDir, tokenKey, by),
      };
    }
    case "release-claim": {
      const claimId = text(request.claimId);
      if (!claimId) return INVALID;
      await releaseConnectorTokenReference(stellaDataDir, claimId);
      return { ok: true, authority };
    }
    case "refresh-begin": {
      const tokenKey = text(request.tokenKey);
      const by = owner(request.owner);
      if (!tokenKey || !by) return INVALID;
      return { ok: true, authority, ...(await beginConnectorTokenRefresh(stellaDataDir, tokenKey, by)) };
    }
    case "refresh-end": {
      const tokenKey = text(request.tokenKey);
      const lease = text(request.lease);
      if (!tokenKey || !lease) return INVALID;
      await endConnectorTokenRefresh(stellaDataDir, tokenKey, lease);
      return { ok: true, authority };
    }
    case "remove-connector": {
      const id = text(request.id);
      if (!id) return INVALID;
      return { ok: true, authority, ...(await removeConnectorAndUnreferencedTokens(stellaDataDir, id)) };
    }
    default:
      return { ok: false, reason: "unsupported_operation" };
  }
};
