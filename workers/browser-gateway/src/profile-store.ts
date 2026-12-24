import { GatewayError } from "./errors.js";

export type ProfilePhase = "AGENT_CONTROL" | "HUMAN_CONTROL";
export type InteractionKind = "login_takeover" | "device_code";
export type InteractionState =
  | "pending"
  | "human_control"
  | "resuming"
  | "completed"
  | "canceled"
  | "expired"
  | "failed";

export type SnapshotPointer = Readonly<{
  key: string;
  revision: number;
  objectSha256: string;
  contentMac?: string;
}>;

export type ProfileState = Readonly<{
  ownerDigest: string;
  ownerGenerationDigest: string;
  profileDigest: string;
  profileEpoch: number;
  phase: ProfilePhase;
  allowedOrigins: readonly string[];
  browserSessionId?: string;
  browserPolicyDigest?: string;
  snapshot?: SnapshotPointer;
  activeInteractionId?: string;
  lastActivityAt?: number;
  updatedAt: number;
}>;

export type InteractionRecord = Readonly<{
  interactionId: string;
  revision: number;
  kind: InteractionKind;
  state: InteractionState;
  conversationDigest: string;
  threadDigest: string;
  turnDigest: string;
  attemptGeneration: number;
  brokerRequestId: string;
  requestDigest: string;
  displayOrigin: string;
  displayTitle?: string;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  verification?: Readonly<Record<string, unknown>>;
  publicDetails?: Readonly<Record<string, unknown>>;
  handoffId?: string;
  targetId?: string;
}>;

export type CommandReceipt = Readonly<{
  requestId: string;
  requestDigest: string;
  response: unknown;
  createdAt: number;
}>;

export interface ProfileStore {
  bootstrap(): void;
  getState(): ProfileState | null;
  putState(state: ProfileState): void;
  touchActivity(at: number): void;
  recordSessionParticipant(
    sessionId: string,
    participantKey: string,
    now: number,
  ): void;
  removeSessionParticipant(
    sessionId: string,
    participantKey: string,
  ): readonly string[];
  sessionParticipants(sessionId: string): readonly string[];
  clearSessionParticipants(keepSessionId?: string): void;
  getInteraction(interactionId: string): InteractionRecord | null;
  putInteraction(interaction: InteractionRecord): void;
  getReceipt(requestId: string): CommandReceipt | null;
  putReceipt(receipt: CommandReceipt): void;
  deleteReceipts(): void;
  getSecrets(threadDigest: string): Uint8Array | null;
  putSecrets(threadDigest: string, sealed: Uint8Array, now: number): void;
  secretsUpdatedAt(threadDigest: string): number | null;
  deleteSecrets(threadDigest?: string): void;
  deleteInteractions(): void;
  pendingRemoteCloses(): readonly string[];
  putPendingRemoteClose(sessionId: string, recordedAt: number): void;
  deletePendingRemoteClose(sessionId: string): void;
  destroy(): Promise<void>;
}

export const THREAD_SECRETS_TTL_MS = 24 * 60 * 60_000;

const DDL = [
  `CREATE TABLE IF NOT EXISTS profile_state (
    id INTEGER PRIMARY KEY CHECK (id = 0),
    owner_digest TEXT NOT NULL,
    owner_generation_digest TEXT NOT NULL,
    profile_digest TEXT NOT NULL,
    profile_epoch INTEGER NOT NULL,
    phase TEXT NOT NULL,
    allowed_origins_json TEXT NOT NULL,
    browser_session_id TEXT,
    browser_policy_digest TEXT,
    snapshot_key TEXT,
    snapshot_revision INTEGER,
    snapshot_object_sha256 TEXT,
    snapshot_content_mac TEXT,
    active_interaction_id TEXT,
    last_activity_at INTEGER,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS interactions (
    interaction_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    conversation_digest TEXT NOT NULL,
    thread_digest TEXT NOT NULL,
    turn_digest TEXT NOT NULL,
    attempt_generation INTEGER NOT NULL,
    tool_call_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    display_origin TEXT NOT NULL,
    display_title TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    verification_json TEXT,
    public_details_json TEXT,
    handoff_id TEXT,
    target_id TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS command_receipts (
    request_id TEXT PRIMARY KEY,
    request_digest TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS interactions_by_state
   ON interactions (state, updated_at)`,
  `CREATE TABLE IF NOT EXISTS thread_secrets (
    thread_digest TEXT PRIMARY KEY,
    sealed BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS pending_remote_closes (
    session_id TEXT PRIMARY KEY,
    recorded_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS browser_session_participants (
    session_id TEXT NOT NULL,
    participant_key TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, participant_key)
  ) STRICT`,
] as const;

type StateRow = {
  owner_digest: string;
  owner_generation_digest: string;
  profile_digest: string;
  profile_epoch: number;
  phase: string;
  allowed_origins_json: string;
  browser_session_id: string | null;
  browser_policy_digest: string | null;
  snapshot_key: string | null;
  snapshot_revision: number | null;
  snapshot_object_sha256: string | null;
  snapshot_content_mac: string | null;
  active_interaction_id: string | null;
  last_activity_at: number | null;
  updated_at: number;
};

type InteractionRow = {
  interaction_id: string;
  revision: number;
  kind: string;
  state: string;
  conversation_digest: string;
  thread_digest: string;
  turn_digest: string;
  attempt_generation: number;
  tool_call_id: string;
  request_digest: string;
  display_origin: string;
  display_title: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
  verification_json: string | null;
  public_details_json: string | null;
  handoff_id: string | null;
  target_id: string | null;
};

const parseJsonRecord = (
  value: string | null,
): Readonly<Record<string, unknown>> | undefined => {
  if (value === null) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : undefined;
  } catch {
    return undefined;
  }
};

export class SqliteProfileStore implements ProfileStore {
  private bootstrapped = false;
  private cachedState: ProfileState | null | undefined = undefined;
  private cachedPendingRemoteCloses: readonly string[] | undefined = undefined;
  private cachedParticipants:
    | { sessionId: string; keys: Set<string> }
    | undefined = undefined;
  private lastSecretsPruneAt = 0;

  constructor(private readonly storage: DurableObjectStorage) {}

  bootstrap(): void {
    if (this.bootstrapped) return;
    for (const statement of DDL) this.storage.sql.exec(statement);
    const columns = new Set(
      this.storage.sql
        .exec<{ name: string }>("SELECT name FROM pragma_table_info('profile_state')")
        .toArray()
        .map((column) => column.name),
    );
    if (!columns.has("snapshot_content_mac")) {
      this.storage.sql.exec(
        "ALTER TABLE profile_state ADD COLUMN snapshot_content_mac TEXT",
      );
    }
    if (!columns.has("last_activity_at")) {
      this.storage.sql.exec(
        "ALTER TABLE profile_state ADD COLUMN last_activity_at INTEGER",
      );
    }
    this.bootstrapped = true;
  }

  getState(): ProfileState | null {
    if (this.cachedState !== undefined) return this.cachedState;
    const rows = this.storage.sql
      .exec<StateRow>("SELECT * FROM profile_state WHERE id = 0")
      .toArray();
    const row = rows[0];
    if (!row) {
      this.cachedState = null;
      return null;
    }
    let allowedOrigins: unknown;
    try {
      allowedOrigins = JSON.parse(row.allowed_origins_json);
    } catch {
      throw new GatewayError("internal_error", 500);
    }
    if (!Array.isArray(allowedOrigins)) {
      throw new GatewayError("internal_error", 500);
    }
    const boundPrefix = row.snapshot_object_sha256
      ? `${row.snapshot_object_sha256}:`
      : "";
    const boundContentMac =
      boundPrefix &&
      row.snapshot_content_mac &&
      row.snapshot_content_mac.startsWith(boundPrefix)
        ? row.snapshot_content_mac.slice(boundPrefix.length) || undefined
        : undefined;
    const snapshot =
      row.snapshot_key && row.snapshot_revision && row.snapshot_object_sha256
        ? {
            key: row.snapshot_key,
            revision: row.snapshot_revision,
            objectSha256: row.snapshot_object_sha256,
            ...(boundContentMac ? { contentMac: boundContentMac } : {}),
          }
        : undefined;
    const state: ProfileState = {
      ownerDigest: row.owner_digest,
      ownerGenerationDigest: row.owner_generation_digest,
      profileDigest: row.profile_digest,
      profileEpoch: row.profile_epoch,
      phase: row.phase as ProfilePhase,
      allowedOrigins: allowedOrigins.filter(
        (origin): origin is string => typeof origin === "string",
      ),
      ...(row.browser_session_id
        ? { browserSessionId: row.browser_session_id }
        : {}),
      ...(row.browser_policy_digest
        ? { browserPolicyDigest: row.browser_policy_digest }
        : {}),
      ...(snapshot ? { snapshot } : {}),
      ...(row.active_interaction_id
        ? { activeInteractionId: row.active_interaction_id }
        : {}),
      ...(row.last_activity_at !== null
        ? { lastActivityAt: row.last_activity_at }
        : {}),
      updatedAt: row.updated_at,
    };
    this.cachedState = state;
    return state;
  }

  putState(state: ProfileState): void {
    const encodedMac =
      state.snapshot?.contentMac && state.snapshot.objectSha256
        ? `${state.snapshot.objectSha256}:${state.snapshot.contentMac}`
        : null;
    this.storage.sql.exec(
      `INSERT INTO profile_state (
        id, owner_digest, owner_generation_digest, profile_digest,
        profile_epoch, phase, allowed_origins_json, browser_session_id,
        browser_policy_digest, snapshot_key, snapshot_revision,
        snapshot_object_sha256, snapshot_content_mac, active_interaction_id,
        last_activity_at, updated_at
      ) VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        owner_digest = excluded.owner_digest,
        owner_generation_digest = excluded.owner_generation_digest,
        profile_digest = excluded.profile_digest,
        profile_epoch = excluded.profile_epoch,
        phase = excluded.phase,
        allowed_origins_json = excluded.allowed_origins_json,
        browser_session_id = excluded.browser_session_id,
        browser_policy_digest = excluded.browser_policy_digest,
        snapshot_key = excluded.snapshot_key,
        snapshot_revision = excluded.snapshot_revision,
        snapshot_object_sha256 = excluded.snapshot_object_sha256,
        snapshot_content_mac = excluded.snapshot_content_mac,
        active_interaction_id = excluded.active_interaction_id,
        last_activity_at = excluded.last_activity_at,
        updated_at = excluded.updated_at`,
      state.ownerDigest,
      state.ownerGenerationDigest,
      state.profileDigest,
      state.profileEpoch,
      state.phase,
      JSON.stringify(state.allowedOrigins),
      state.browserSessionId ?? null,
      state.browserPolicyDigest ?? null,
      state.snapshot?.key ?? null,
      state.snapshot?.revision ?? null,
      state.snapshot?.objectSha256 ?? null,
      encodedMac,
      state.activeInteractionId ?? null,
      state.lastActivityAt ?? null,
      state.updatedAt,
    );
    this.cachedState = state;
  }

  touchActivity(at: number): void {
    this.storage.sql.exec(
      "UPDATE profile_state SET last_activity_at = ? WHERE id = 0",
      at,
    );
    if (this.cachedState) {
      this.cachedState = { ...this.cachedState, lastActivityAt: at };
    }
  }

  private loadParticipants(sessionId: string): Set<string> {
    if (this.cachedParticipants?.sessionId === sessionId) {
      return this.cachedParticipants.keys;
    }
    const keys = new Set(
      this.storage.sql
        .exec<{ participant_key: string }>(
          "SELECT participant_key FROM browser_session_participants WHERE session_id = ?",
          sessionId,
        )
        .toArray()
        .map((row) => row.participant_key),
    );
    this.cachedParticipants = { sessionId, keys };
    return keys;
  }

  recordSessionParticipant(
    sessionId: string,
    participantKey: string,
    now: number,
  ): void {
    const keys = this.loadParticipants(sessionId);
    if (keys.has(participantKey)) return;
    this.storage.sql.exec(
      `INSERT INTO browser_session_participants (session_id, participant_key, last_seen_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id, participant_key) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      sessionId,
      participantKey,
      now,
    );
    keys.add(participantKey);
  }

  removeSessionParticipant(
    sessionId: string,
    participantKey: string,
  ): readonly string[] {
    const keys = this.loadParticipants(sessionId);
    if (keys.has(participantKey)) {
      this.storage.sql.exec(
        "DELETE FROM browser_session_participants WHERE session_id = ? AND participant_key = ?",
        sessionId,
        participantKey,
      );
      keys.delete(participantKey);
    }
    return [...keys];
  }

  sessionParticipants(sessionId: string): readonly string[] {
    return [...this.loadParticipants(sessionId)];
  }

  clearSessionParticipants(keepSessionId?: string): void {
    if (keepSessionId) {
      this.storage.sql.exec(
        "DELETE FROM browser_session_participants WHERE session_id != ?",
        keepSessionId,
      );
      if (this.cachedParticipants?.sessionId !== keepSessionId) {
        this.cachedParticipants = undefined;
      }
      return;
    }
    this.storage.sql.exec("DELETE FROM browser_session_participants");
    this.cachedParticipants = undefined;
  }

  getInteraction(interactionId: string): InteractionRecord | null {
    const row = this.storage.sql
      .exec<InteractionRow>(
        "SELECT * FROM interactions WHERE interaction_id = ?",
        interactionId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      interactionId: row.interaction_id,
      revision: row.revision,
      kind: row.kind as InteractionKind,
      state: row.state as InteractionState,
      conversationDigest: row.conversation_digest,
      threadDigest: row.thread_digest,
      turnDigest: row.turn_digest,
      attemptGeneration: row.attempt_generation,
      brokerRequestId: row.tool_call_id,
      requestDigest: row.request_digest,
      displayOrigin: row.display_origin,
      ...(row.display_title ? { displayTitle: row.display_title } : {}),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(parseJsonRecord(row.verification_json)
        ? { verification: parseJsonRecord(row.verification_json) }
        : {}),
      ...(parseJsonRecord(row.public_details_json)
        ? { publicDetails: parseJsonRecord(row.public_details_json) }
        : {}),
      ...(row.handoff_id ? { handoffId: row.handoff_id } : {}),
      ...(row.target_id ? { targetId: row.target_id } : {}),
    };
  }

  putInteraction(interaction: InteractionRecord): void {
    this.storage.sql.exec(
      `INSERT INTO interactions (
        interaction_id, revision, kind, state, conversation_digest,
        thread_digest, turn_digest, attempt_generation, tool_call_id,
        request_digest, display_origin, display_title, expires_at,
        created_at, updated_at, verification_json, public_details_json,
        handoff_id, target_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(interaction_id) DO UPDATE SET
        revision = excluded.revision,
        state = excluded.state,
        updated_at = excluded.updated_at,
        verification_json = excluded.verification_json,
        public_details_json = excluded.public_details_json,
        handoff_id = excluded.handoff_id,
        target_id = excluded.target_id`,
      interaction.interactionId,
      interaction.revision,
      interaction.kind,
      interaction.state,
      interaction.conversationDigest,
      interaction.threadDigest,
      interaction.turnDigest,
      interaction.attemptGeneration,
      interaction.brokerRequestId,
      interaction.requestDigest,
      interaction.displayOrigin,
      interaction.displayTitle ?? null,
      interaction.expiresAt,
      interaction.createdAt,
      interaction.updatedAt,
      interaction.verification
        ? JSON.stringify(interaction.verification)
        : null,
      interaction.publicDetails
        ? JSON.stringify(interaction.publicDetails)
        : null,
      interaction.handoffId ?? null,
      interaction.targetId ?? null,
    );
  }

  getReceipt(requestId: string): CommandReceipt | null {
    const row = this.storage.sql
      .exec<{
        request_id: string;
        request_digest: string;
        response_json: string;
        created_at: number;
      }>("SELECT * FROM command_receipts WHERE request_id = ?", requestId)
      .toArray()[0];
    if (!row) return null;
    try {
      return {
        requestId: row.request_id,
        requestDigest: row.request_digest,
        response: JSON.parse(row.response_json) as unknown,
        createdAt: row.created_at,
      };
    } catch {
      throw new GatewayError("internal_error", 500);
    }
  }

  putReceipt(receipt: CommandReceipt): void {
    this.storage.sql.exec(
      `INSERT INTO command_receipts
       (request_id, request_digest, response_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(request_id) DO NOTHING`,
      receipt.requestId,
      receipt.requestDigest,
      JSON.stringify(receipt.response),
      receipt.createdAt,
    );
  }

  deleteReceipts(): void {
    this.storage.sql.exec("DELETE FROM command_receipts");
  }

  getSecrets(threadDigest: string): Uint8Array | null {
    const row = this.storage.sql
      .exec<{ sealed: ArrayBuffer }>(
        "SELECT sealed FROM thread_secrets WHERE thread_digest = ?",
        threadDigest,
      )
      .toArray()[0];
    return row ? new Uint8Array(row.sealed) : null;
  }

  putSecrets(threadDigest: string, sealed: Uint8Array, now: number): void {
    this.storage.sql.exec(
      `INSERT INTO thread_secrets (thread_digest, sealed, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_digest) DO UPDATE SET
         sealed = excluded.sealed, updated_at = excluded.updated_at`,
      threadDigest,
      sealed,
      now,
    );
    if (now - this.lastSecretsPruneAt >= 60_000) {
      this.storage.sql.exec(
        "DELETE FROM thread_secrets WHERE updated_at < ?",
        now - THREAD_SECRETS_TTL_MS,
      );
      this.lastSecretsPruneAt = now;
    }
  }

  secretsUpdatedAt(threadDigest: string): number | null {
    const row = this.storage.sql
      .exec<{ updated_at: number }>(
        "SELECT updated_at FROM thread_secrets WHERE thread_digest = ?",
        threadDigest,
      )
      .toArray()[0];
    return row?.updated_at ?? null;
  }

  deleteSecrets(threadDigest?: string): void {
    if (threadDigest === undefined) {
      this.storage.sql.exec("DELETE FROM thread_secrets");
    } else {
      this.storage.sql.exec(
        "DELETE FROM thread_secrets WHERE thread_digest = ?",
        threadDigest,
      );
    }
  }

  deleteInteractions(): void {
    this.storage.sql.exec("DELETE FROM interactions");
  }

  pendingRemoteCloses(): readonly string[] {
    if (this.cachedPendingRemoteCloses !== undefined) {
      return this.cachedPendingRemoteCloses;
    }
    const pending = this.storage.sql
      .exec<{ session_id: string }>(
        "SELECT session_id FROM pending_remote_closes ORDER BY recorded_at",
      )
      .toArray()
      .map((row) => row.session_id);
    this.cachedPendingRemoteCloses = pending;
    return pending;
  }

  putPendingRemoteClose(sessionId: string, recordedAt: number): void {
    this.storage.sql.exec(
      `INSERT INTO pending_remote_closes (session_id, recorded_at)
       VALUES (?, ?) ON CONFLICT(session_id) DO NOTHING`,
      sessionId,
      recordedAt,
    );
    this.cachedPendingRemoteCloses = undefined;
  }

  deletePendingRemoteClose(sessionId: string): void {
    if (
      this.cachedPendingRemoteCloses !== undefined &&
      !this.cachedPendingRemoteCloses.includes(sessionId)
    ) {
      return;
    }
    this.storage.sql.exec(
      "DELETE FROM pending_remote_closes WHERE session_id = ?",
      sessionId,
    );
    this.cachedPendingRemoteCloses = undefined;
  }

  async destroy(): Promise<void> {
    this.cachedState = null;
    this.cachedPendingRemoteCloses = [];
    this.cachedParticipants = undefined;
    this.bootstrapped = false;
    await this.storage.deleteAll();
  }
}
