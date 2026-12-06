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
  movedBy?: PiBrainMover;
  previous?: PiBrainHost & { epoch: number };
  failedOver?: PiBrainFailedOver;
};

export type PiBrainMover = "user" | "stella";

export const parsePiBrainMover = (value: unknown): PiBrainMover | undefined =>
  value === "user" || value === "stella" ? value : undefined;

export type PiBrainFailedOver = { deviceId: string; presenceConnectionId?: string };

export type PiBrainHome = Extract<PiBrainHost, { host: "device" }> & { presenceConnectionId?: string };

export const PI_BRAIN_LEASE_MS = 2 * 60_000;

export const PI_BRAIN_ELSEWHERE_CODE = "brain_elsewhere";

export const isBrainElsewhere = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === PI_BRAIN_ELSEWHERE_CODE;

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
    ...(parsePiBrainMover(record.movedBy) ? { movedBy: parsePiBrainMover(record.movedBy)! } : {}),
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

export const movePiBrain = (
  prior: PiBrainRecord | null | undefined,
  host: PiBrainHost,
  now: number,
  movedBy?: PiBrainMover,
  from?: PiBrainHost,
): PiBrainRecord => ({
  ...hostOnly(host),
  epoch: (prior?.epoch ?? 0) + 1,
  updatedAt: now,
  ...(host.host === "device" ? { leaseExpiresAt: now + PI_BRAIN_LEASE_MS } : {}),
  acquired: "moved",
  ...(movedBy ? { movedBy } : {}),
  ...(from
    ? { previous: { ...hostOnly(from), epoch: prior?.epoch ?? 0 } }
    : prior
      ? { previous: { ...hostOnly(prior), epoch: prior.epoch } }
      : {}),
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

export const piBrainPreferredDevice = <T extends PiBrainPlace>(
  record: PiBrainRecord | null | undefined,
  devices: readonly T[],
): T | undefined => {
  const home = devices.find((device) => device.brainHome);
  if (home) return home;
  const away = record?.failedOver?.deviceId;
  return away ? devices.find((device) => device.deviceId === away) : undefined;
};

export const pickedRecency = (device: { brainHome?: true; selectedAt?: number }): number =>
  device.brainHome ? Number.MAX_SAFE_INTEGER : (device.selectedAt ?? 0);

export const rankFallbackDevices = <T extends { deviceId: string; brainHome?: true; selectedAt?: number }>(
  devices: readonly T[],
  senderId?: string | null,
): T[] =>
  [...devices].sort(
    (a, b) =>
      pickedRecency(b) - pickedRecency(a) || Number(b.deviceId === senderId) - Number(a.deviceId === senderId),
  );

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
  cloudIdle?: boolean;
  now: number;
}): PiBrainClaimDecision => {
  const { record, claimant, claimEpoch } = args;
  if (!record) return { kind: "free" };
  if (samePiBrainHost(record, claimant)) return { kind: "holder" };
  if (claimEpoch !== null && claimEpoch !== record.epoch) return { kind: "elsewhere", reason: "stale_epoch" };
  if (record.host === "cloud") {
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

export type PiBrainFailoverBasis = { seenEpoch: number | null };

export const parsePiBrainFailoverBasis = (value: unknown): PiBrainFailoverBasis | undefined => {
  if (!value || typeof value !== "object" || !("seenEpoch" in value)) return undefined;
  const seen = (value as { seenEpoch?: unknown }).seenEpoch;
  if (seen === null) return { seenEpoch: null };
  return typeof seen === "number" && Number.isSafeInteger(seen) && seen >= 0 ? { seenEpoch: seen } : undefined;
};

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
  `[You moved this chat here from ${from} with switch_to, and you run here now: do not move again for this brief. Files on ${from} and anything you had running there stayed there. This is your brief, not a new message from the user.]\n\n${brief}`;

const utcMinute = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const piBrainArrival = (
  record: PiBrainRecord | null | undefined,
  here: PiBrainHost,
  nameOf: (deviceId: string) => string | undefined,
): string | undefined => {
  if (!record) return undefined;
  const named0 = (host: PiBrainHost): string =>
    host.host === "cloud" ? "Stella's cloud" : nameOf(host.deviceId)?.trim() || host.label?.trim() || host.deviceId;
  if (!samePiBrainHost(record, here)) {
    if (record.previous && samePiBrainHost(record.previous, here)) return undefined;
    let last = named0(record);
    if (record.host === "device" && last === named0(here)) last = `${last} (device_id ${record.deviceId})`;
    return `Your turns run here now; before, they ran on ${last}. Files on ${last} and anything you had running there stayed there.`;
  }
  const previous = record.previous;
  if (!previous || samePiBrainHost(previous, record)) return undefined;
  const named = named0;
  let from = named(previous);
  let now = named(record);
  if (from === now && previous.host === "device" && record.host === "device") {
    from = `${from} (device_id ${previous.deviceId})`;
    now = `${now} (device_id ${record.deviceId})`;
  }
  const at = record.updatedAt > 0 ? ` at ${utcMinute(record.updatedAt)}` : "";
  const left = `Files on ${from} and anything you had running there stayed there.`;
  switch (record.acquired) {
    case "takeover": {
      const away = record.failedOver?.deviceId;
      const home = away === undefined ? undefined : previous.host === "device" && previous.deviceId === away ? from : named({ host: "device", deviceId: away });
      if (previous.host === "cloud") {
        return `Your turns moved here, to ${now}, from Stella's cloud${at} by themselves: the cloud ran them only while no computer could, and ${now} can now. ${left}`;
      }
      return `Your turns moved here, to ${now}, from ${from}${at} by themselves, because ${from} was offline or not answering. ${left}${
        home ? ` They go back to ${home} once it is online again.` : ""
      }`;
    }
    case "home":
      return `Your turns came back here, to ${now}, from ${from}${at}, now that ${now} is online again. ${left}`;
    case "moved":
      return record.movedBy === "user"
        ? `The user moved your turns here, to ${now}, from ${from}${at} with the app's picker. ${left}`
        : record.movedBy === "stella"
          ? `You moved your turns here, to ${now}, from ${from}${at} with switch_to. ${left}`
          : `Your turns moved here, to ${now}, from ${from}${at}. ${left}`;
    default:
      return undefined;
  }
};
