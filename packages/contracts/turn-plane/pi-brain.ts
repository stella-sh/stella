export type PiBrainHost =
  | { host: "cloud" }
  | {
      host: "device";
      deviceId: string;
      label?: string;
    };

export type PiBrainRecord = PiBrainHost & {
  epoch: number;
  updatedAt: number;
  leaseExpiresAt?: number;
  acquired?: "claimed" | "moved" | "home" | "takeover";
  previous?: PiBrainHost & { epoch: number };
  failedOver?: PiBrainFailedOver;
};

/** The computer a chat was moved off without the user choosing it (failover or takeover while it was away), kept through
 * further fallbacks until the chat goes back to it or the user picks another place. `presenceConnectionId` is the
 * presence connection it still had when it was passed over, so the chat waits for a new one before returning. */
export type PiBrainFailedOver = { deviceId: string; presenceConnectionId?: string };

export type PiBrainHome = Extract<PiBrainHost, { host: "device" }> & { presenceConnectionId?: string };

export const PI_BRAIN_LEASE_MS = 2 * 60_000;

export const PI_BRAIN_ELSEWHERE_CODE = "brain_elsewhere";

export type PiBrainClaim = { epoch: number | null };

export type PiBrainClaimAck = { record: PiBrainRecord | null; takenOver?: true };

export const parsePiBrainClaim = (value: unknown): PiBrainClaim | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const epoch = (value as { epoch?: unknown }).epoch;
  if (epoch === null) return { epoch: null };
  return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 ? { epoch } : undefined;
};

export const parsePiBrainRecord = (value: unknown): PiBrainRecord | null => {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const host = parsePiBrainHost(record);
  if (!host || typeof record.epoch !== "number" || !Number.isSafeInteger(record.epoch)) return null;
  const previous =
    record.previous && typeof record.previous === "object"
      ? (() => {
          const prior = record.previous as Record<string, unknown>;
          const priorHost = parsePiBrainHost(prior);
          return priorHost && typeof prior.epoch === "number" && Number.isSafeInteger(prior.epoch)
            ? { ...priorHost, epoch: prior.epoch }
            : undefined;
        })()
      : undefined;
  return {
    ...host,
    epoch: record.epoch,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
    ...(typeof record.leaseExpiresAt === "number" ? { leaseExpiresAt: record.leaseExpiresAt } : {}),
    ...(record.acquired === "claimed" ||
    record.acquired === "moved" ||
    record.acquired === "home" ||
    record.acquired === "takeover"
      ? { acquired: record.acquired }
      : {}),
    ...(previous ? { previous } : {}),
    ...parseFailedOver(record.failedOver),
  };
};

const parseFailedOver = (value: unknown): { failedOver?: PiBrainFailedOver } => {
  if (!value || typeof value !== "object") return {};
  const from = value as Record<string, unknown>;
  const deviceId = typeof from.deviceId === "string" ? from.deviceId.trim() : "";
  if (!deviceId || deviceId.length > 256) return {};
  const connection = typeof from.presenceConnectionId === "string" ? from.presenceConnectionId.trim().slice(0, 256) : "";
  return { failedOver: { deviceId, ...(connection ? { presenceConnectionId: connection } : {}) } };
};

export const samePiBrainHost = (left: PiBrainHost, right: PiBrainHost): boolean =>
  left.host === right.host && (left.host === "cloud" || (right.host === "device" && left.deviceId === right.deviceId));

export const piBrainHostName = (host: PiBrainHost): string =>
  host.host === "cloud" ? "the cloud" : host.label?.trim() || host.deviceId;

const hostOnly = (host: PiBrainHost): PiBrainHost =>
  host.host === "cloud"
    ? { host: "cloud" }
    : { host: "device", deviceId: host.deviceId, ...(host.label ? { label: host.label } : {}) };

export const movePiBrain = (prior: PiBrainRecord | null | undefined, host: PiBrainHost, now: number): PiBrainRecord => ({
  ...hostOnly(host),
  epoch: (prior?.epoch ?? 0) + 1,
  updatedAt: now,
  ...(host.host === "device" ? { leaseExpiresAt: now + PI_BRAIN_LEASE_MS } : {}),
  acquired: "moved",
  ...(prior ? { previous: { ...hostOnly(prior), epoch: prior.epoch } } : {}),
});

export const claimFreePiBrain = (
  claimant: Extract<PiBrainHost, { host: "device" }>,
  now: number,
): PiBrainRecord => ({
  ...movePiBrain(null, claimant, now),
  acquired: "claimed",
});

export const homePiBrain = (
  prior: PiBrainRecord | null | undefined,
  home: Extract<PiBrainHost, { host: "device" }>,
  now: number,
): PiBrainRecord => ({
  ...movePiBrain(prior, home, now),
  acquired: "home",
});

const awayFrom = (
  prior: PiBrainRecord | null | undefined,
  claimant: PiBrainHost,
  holderConnectionId: string | undefined,
): PiBrainFailedOver | undefined => {
  const from: PiBrainFailedOver | undefined =
    prior?.failedOver ??
    (prior?.host === "device"
      ? { deviceId: prior.deviceId, ...(holderConnectionId ? { presenceConnectionId: holderConnectionId } : {}) }
      : undefined);
  return from && !(claimant.host === "device" && claimant.deviceId === from.deviceId) ? from : undefined;
};

export const takeOverPiBrain = (
  prior: PiBrainRecord | null | undefined,
  claimant: PiBrainHost,
  now: number,
  holderConnectionId?: string,
): PiBrainRecord => {
  const from = awayFrom(prior, claimant, holderConnectionId);
  return { ...movePiBrain(prior, claimant, now), acquired: "takeover", ...(from ? { failedOver: from } : {}) };
};

export const piBrainHomeIsBack = (
  record: PiBrainRecord | null | undefined,
  home: { deviceId: string; presenceConnectionId?: string },
): boolean =>
  record?.failedOver?.deviceId !== home.deviceId ||
  record.failedOver.presenceConnectionId === undefined ||
  (home.presenceConnectionId !== undefined && home.presenceConnectionId !== record.failedOver.presenceConnectionId);

type PiBrainPlace = {
  deviceId: string;
  label?: string;
  brainHome?: true;
  online: boolean;
  presenceConnectionId?: string;
  availability?: { ready: boolean };
};

/** The computer the user wants this chat on: the account's home computer, else the one it was moved off while away. */
export const piBrainPreferredDevice = <T extends PiBrainPlace>(
  record: PiBrainRecord | null | undefined,
  devices: readonly T[],
): T | undefined => {
  const home = devices.find((device) => device.brainHome);
  if (home) return home;
  const away = record?.failedOver?.deviceId;
  return away ? devices.find((device) => device.deviceId === away) : undefined;
};

/** How recently the user picked a computer for Stella: the account's home computer is the latest pick. */
export const pickedRecency = (device: { brainHome?: true; selectedAt?: number }): number =>
  device.brainHome ? Number.MAX_SAFE_INTEGER : (device.selectedAt ?? 0);

/**
 * Where a chat goes while the computer it's on is away, best first: the computers the user picked most recently,
 * then the one sending (`senderId`), then any other, in the order given. The cloud comes after all of them.
 * Pass only the computers that can take the chat.
 */
export const rankFallbackDevices = <T extends { deviceId: string; brainHome?: true; selectedAt?: number }>(
  devices: readonly T[],
  senderId?: string | null,
): T[] =>
  [...devices].sort(
    (a, b) =>
      pickedRecency(b) - pickedRecency(a) || Number(b.deviceId === senderId) - Number(a.deviceId === senderId),
  );

/** The preferred computer, once it is up again and the chat isn't already on it. */
export const piBrainReturnsTo = <T extends PiBrainPlace>(
  record: PiBrainRecord | null | undefined,
  devices: readonly T[],
): T | undefined => {
  const preferred = piBrainPreferredDevice(record, devices);
  if (!preferred?.online || preferred.availability?.ready !== true) return undefined;
  if (record?.host === "device" && record.deviceId === preferred.deviceId) return undefined;
  return piBrainHomeIsBack(record, preferred) ? preferred : undefined;
};

export const renewPiBrainLease = (record: PiBrainRecord, seenAt: number): PiBrainRecord | undefined => {
  if (record.host !== "device") return undefined;
  const expiresAt = seenAt + PI_BRAIN_LEASE_MS;
  if (record.leaseExpiresAt !== undefined && record.leaseExpiresAt >= expiresAt - PI_BRAIN_LEASE_MS / 4) return undefined;
  return { ...record, leaseExpiresAt: Math.max(record.leaseExpiresAt ?? 0, expiresAt) };
};

export type PiBrainClaimDecision =
  | { kind: "free" }
  | { kind: "holder" }
  | { kind: "takeover"; reason: "unavailable" | "expired" }
  | { kind: "elsewhere"; reason: "holder_live" | "stale_epoch" };

export const decidePiBrainClaim = (args: {
  record: PiBrainRecord | null | undefined;
  claimant: PiBrainHost;
  claimEpoch: number | null;
  holderGone?: boolean;
  /** The cloud holds it and isn't answering right now. */
  cloudIdle?: boolean;
  now: number;
}): PiBrainClaimDecision => {
  const { record, claimant, claimEpoch } = args;
  if (!record) return { kind: "free" };
  if (samePiBrainHost(record, claimant)) return { kind: "holder" };
  if (claimEpoch !== null && claimEpoch !== record.epoch) return { kind: "elsewhere", reason: "stale_epoch" };
  if (record.host === "cloud") {
    // The cloud stands in only while no computer is online: once one claims it (and the cloud is idle), it takes it.
    return record.failedOver && claimant.host === "device" && args.cloudIdle
      ? { kind: "takeover", reason: "unavailable" }
      : { kind: "elsewhere", reason: "holder_live" };
  }
  if (args.holderGone) return { kind: "takeover", reason: "unavailable" };
  if (record.leaseExpiresAt !== undefined && record.leaseExpiresAt <= args.now) {
    return { kind: "takeover", reason: "expired" };
  }
  return { kind: "elsewhere", reason: "holder_live" };
};

export type PiBrainResponse = { record: PiBrainRecord | null };

/** What a computer taking a chat over (`failover: true`) saw when it decided to: the place's epoch then, or null when
 * the chat had no place. The cloud takes it over only while the chat is still there, so a pick, Automatic or another
 * move made since wins. A computer that sends none is held to `piBrainFailoverAllowed` alone. */
export type PiBrainFailoverBasis = { seenEpoch: number | null };

export const parsePiBrainFailoverBasis = (value: unknown): PiBrainFailoverBasis | undefined => {
  if (!value || typeof value !== "object" || !("seenEpoch" in value)) return undefined;
  const seen = (value as { seenEpoch?: unknown }).seenEpoch;
  if (seen === null) return { seenEpoch: null };
  return typeof seen === "number" && Number.isSafeInteger(seen) && seen >= 0 ? { seenEpoch: seen } : undefined;
};

/** Whether a computer may take the chat over from where it is now, by the state alone: from no place (as its next
 * turn would claim it anyway), from the cloud standing in because no computer was online, or from a computer that is
 * away. Never from a place the user picked that can still run it: the cloud they picked, or a computer they picked
 * that is up (a computer that is up but holds the chat without a pick, as after its own takeover, may be passed). */
export const piBrainFailoverAllowed = (
  record: PiBrainRecord | null,
  holder: { away: boolean } | undefined,
  cloudIdle: boolean,
): boolean => {
  if (!record) return true;
  if (record.host === "cloud") return Boolean(record.failedOver) && cloudIdle;
  if (holder?.away) return true;
  return record.acquired !== "moved";
};

/** POST body that clears the chat's place (Automatic): no device or cloud holds it until one claims it or is picked. */
export type PiBrainClear = { clear: true };

export const isPiBrainClear = (value: unknown): value is PiBrainClear =>
  Boolean(value) && typeof value === "object" && (value as { clear?: unknown }).clear === true;

export const piBrainPath = (conversationId: string): string =>
  `/conversations/${encodeURIComponent(conversationId)}/pi-brain`;

export const parsePiBrainHost = (value: unknown): PiBrainHost | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.host === "cloud") return { host: "cloud" };
  if (record.host !== "device" || typeof record.deviceId !== "string") return undefined;
  const deviceId = record.deviceId.trim();
  if (!deviceId || deviceId.length > 256) return undefined;
  const label = typeof record.label === "string" ? record.label.trim().slice(0, 200) : "";
  return { host: "device", deviceId, ...(label ? { label } : {}) };
};

export const piBrainHandoffPrompt = (from: string, brief: string): string =>
  `[You moved this chat here from ${from} with switch_to, and you run here now: do not move again for this brief. This is your brief, not a new message from the user.]\n\n${brief}`;
