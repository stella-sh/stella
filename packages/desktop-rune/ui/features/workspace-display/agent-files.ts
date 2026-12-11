import type { EventRecord } from "@/features/chat/lib/event-transforms";
import {
  deriveConversationFiles,
  eventFileExtractionSummary,
  type ConversationFileEntry,
} from "@/features/workspace-display/derive-conversation-files";

export function deriveAgentFilesMap(
  activities: ReadonlyArray<EventRecord>,
  eventFilter?: (event: EventRecord) => boolean,
): Map<string, ConversationFileEntry[]> {
  const eventsByAgent = new Map<string, EventRecord[]>();
  for (const event of activities) {
    if (eventFilter && !eventFilter(event)) continue;
    const agentId = (event.payload as { agentId?: unknown } | undefined)
      ?.agentId;
    if (typeof agentId !== "string" || agentId.length === 0) continue;
    const list = eventsByAgent.get(agentId);
    if (list) list.push(event);
    else eventsByAgent.set(agentId, [event]);
  }
  const filesByAgent = new Map<string, ConversationFileEntry[]>();
  for (const [agentId, events] of eventsByAgent) {
    const files = deriveConversationFiles(events);
    if (files.length > 0) filesByAgent.set(agentId, files);
  }
  return filesByAgent;
}

const eventAgentId = (event: EventRecord): string | null => {
  const agentId = (event.payload as { agentId?: unknown } | undefined)
    ?.agentId;
  return typeof agentId === "string" && agentId.length > 0 ? agentId : null;
};

export function mergeAgentFileEvents(
  activities: ReadonlyArray<EventRecord>,
  fileEvents: ReadonlyArray<EventRecord>,
): ReadonlyArray<EventRecord> {
  if (fileEvents.length === 0) return activities;
  const seenIds = new Set<string>();
  for (const event of activities) seenIds.add(event._id);
  const extras = fileEvents.filter(
    (event) =>
      !seenIds.has(event._id) &&
      eventAgentId(event) !== null &&
      eventContributesFiles(event),
  );
  if (extras.length === 0) return activities;
  const before = (a: EventRecord, b: EventRecord): boolean =>
    a.timestamp < b.timestamp ||
    (a.timestamp === b.timestamp && a._id <= b._id);
  const merged: EventRecord[] = [];
  let i = 0;
  let j = 0;
  while (i < activities.length && j < extras.length) {
    if (before(activities[i], extras[j])) merged.push(activities[i++]);
    else merged.push(extras[j++]);
  }
  while (i < activities.length) merged.push(activities[i++]);
  while (j < extras.length) merged.push(extras[j++]);
  return merged;
}

export function eventContributesFiles(event: EventRecord): boolean {
  const summary = eventFileExtractionSummary(event);
  return summary.linkTargetCount > 0 || summary.cloudDriveFilesLen > 0;
}

type AgentSigSnapshot = {
  events: EventRecord[];
  versions: number[];
  agentIds: (string | null)[];
  parts: string[];
  signature: string;
};

const MAX_AGENT_SIG_SNAPSHOTS = 2;
const agentSigSnapshots: AgentSigSnapshot[] = [];

const findMatchingAgentSigPrefix = (
  activities: ReadonlyArray<EventRecord>,
): AgentSigSnapshot | null => {
  for (let s = agentSigSnapshots.length - 1; s >= 0; s -= 1) {
    const snap = agentSigSnapshots[s]!;
    const len = snap.events.length;
    if (len === 0 || activities.length < len) continue;
    if (activities[0] !== snap.events[0] || activities[len - 1] !== snap.events[len - 1]) {
      continue;
    }
    let matched = true;
    for (let i = 0; i < len; i += 1) {
      const ev = activities[i]!;
      if (
        ev !== snap.events[i] ||
        eventAgentId(ev) !== snap.agentIds[i] ||
        eventFileExtractionSummary(ev).version !== snap.versions[i]
      ) {
        matched = false;
        break;
      }
    }
    if (matched) return snap;
  }
  return null;
};

const recordAgentSigSnapshot = (snap: AgentSigSnapshot): void => {
  const first = snap.events[0];
  const existingIdx = first
    ? agentSigSnapshots.findIndex((entry) => entry.events[0] === first)
    : -1;
  if (existingIdx !== -1) {
    agentSigSnapshots.splice(existingIdx, 1);
  } else if (agentSigSnapshots.length >= MAX_AGENT_SIG_SNAPSHOTS) {
    agentSigSnapshots.shift();
  }
  agentSigSnapshots.push(snap);
};

export function agentFilesSignature(
  activities: ReadonlyArray<EventRecord>,
): string {
  if (activities.length === 0) return "";
  const matched = findMatchingAgentSigPrefix(activities);
  if (matched && matched.events.length === activities.length) {
    return matched.signature;
  }

  let startIndex = 0;
  let versions: number[];
  let agentIds: (string | null)[];
  let parts: string[];

  if (matched) {
    startIndex = matched.events.length;
    versions = matched.versions.slice();
    agentIds = matched.agentIds.slice();
    parts = matched.parts.slice();
  } else {
    versions = new Array<number>(activities.length);
    agentIds = new Array<string | null>(activities.length);
    parts = [];
  }

  for (let i = startIndex; i < activities.length; i += 1) {
    const event = activities[i]!;
    const agentId = eventAgentId(event);
    const summary = eventFileExtractionSummary(event);
    versions[i] = summary.version;
    agentIds[i] = agentId;
    if (agentId === null) continue;
    const fileCount = summary.linkTargetCount + summary.cloudDriveFilesLen;
    if (fileCount === 0) continue;
    parts.push(
      `${agentId}\u001f${event._id}\u001f${event.timestamp}\u001f${fileCount}\u001e`,
    );
  }

  const signature = parts.join("");
  if (activities.length >= 16) {
    recordAgentSigSnapshot({
      events: activities.slice(),
      versions,
      agentIds,
      parts,
      signature,
    });
  }
  return signature;
}
