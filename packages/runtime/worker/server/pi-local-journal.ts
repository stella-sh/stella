import path from "node:path";
import { NOTIFICATION_NAMES } from "@stella/contracts/protocol";
import type { AgentActivityEntry } from "@stella/contracts/conversation-agent-activity";
import type { PiChatAgentsResult, PiChatEventsPayload, PiJournalRequest } from "@stella/contracts/pi-chat";
import { localJournals, type LocalJournals } from "@stella/agent/host/local-journal";
import { forkDelayed, type WorkerTimerHandle } from "../effect-runtime.js";
import type * as HostBus from "./host-bus.js";
import type { OpenSession } from "./sessions.js";

type DesktopChats = import("@stella/agent/host/desktop-chats").DesktopChats;

const bySession = new WeakMap<OpenSession, LocalJournals>();
/** The devices' open streams of each chat, by conversation. */
const watchersBySession = new WeakMap<OpenSession, Map<string, Set<string>>>();

const watchersOf = (session: OpenSession): Map<string, Set<string>> => {
  let known = watchersBySession.get(session);
  if (!known) watchersBySession.set(session, (known = new Map()));
  return known;
};

/**
 * This computer's own chats as journals. A change goes out with the chat's events only while a
 * device has that chat open: nothing else reads them.
 */
type AgentsHeard = { heard: string; timer: WorkerTimerHandle | null };
/** What each watched chat's devices last heard of its running tasks. */
const agentsBySession = new WeakMap<OpenSession, Map<string, AgentsHeard>>();
const AGENTS_SETTLE_MS = 300;
/** Task states that change without a chat event (a task's own turns) still reach a watching device. */
const AGENTS_POLL_MS = 3_000;

const agentsOf = (session: OpenSession): Map<string, AgentsHeard> => {
  let known = agentsBySession.get(session);
  if (!known) agentsBySession.set(session, (known = new Map()));
  return known;
};

/** The chat's tasks still going, as the cloud's conversation hub lists them for a device. */
const runningAgents = async (chats: DesktopChats, conversationId: string): Promise<AgentActivityEntry[]> => {
  const { agents } = (await chats.request({ op: "agents", conversationId })) as PiChatAgentsResult;
  return agents
    .filter((agent) => agent.status === "running" || agent.status === "waiting")
    .map((agent) => ({
      agentId: agent.threadId,
      title: agent.description,
      status: "running",
      ...(agent.status === "waiting" && agent.waitingFor ? { statusText: agent.waitingFor } : {}),
      createdAtMs: agent.startedAt,
      updatedAtMs: agent.updatedAt,
    }));
};

const heardOf = (agents: readonly AgentActivityEntry[]) =>
  JSON.stringify(agents.map((agent) => [agent.agentId, agent.title, agent.statusText ?? ""]));

const refreshAgents = async (session: OpenSession, hostBus: HostBus.Interface, chats: DesktopChats, conversationId: string) => {
  const entry = agentsOf(session).get(conversationId);
  if (!entry) return;
  const agents = await runningAgents(chats, conversationId).catch(() => null);
  if (agentsOf(session).get(conversationId) !== entry) return;
  if (agents) {
    const heard = heardOf(agents);
    if (heard !== entry.heard) {
      entry.heard = heard;
      const payload: PiChatEventsPayload = {
        conversationId,
        events: [{ type: "journal", frame: { type: "agents", agents, atMs: Date.now() } }],
      };
      hostBus.notify(NOTIFICATION_NAMES.PI_CHAT_EVENTS, payload);
    }
  }
  if (!entry.timer && (agents === null || agents.length > 0)) {
    entry.timer = forkDelayed(AGENTS_POLL_MS, () => {
      entry.timer = null;
      void refreshAgents(session, hostBus, chats, conversationId);
    });
  }
};

/** A chat's events may change its tasks: devices watching it hear the new running set. Unwatched chats cost nothing. */
export const noteLocalChatEvents = (
  session: OpenSession,
  hostBus: HostBus.Interface,
  chats: Promise<DesktopChats> | undefined,
  conversationId: string,
): void => {
  const entry = agentsBySession.get(session)?.get(conversationId);
  if (!entry || entry.timer || !chats) return;
  entry.timer = forkDelayed(AGENTS_SETTLE_MS, () => {
    entry.timer = null;
    void chats.then((loaded) => refreshAgents(session, hostBus, loaded, conversationId), () => undefined);
  });
};

export const localJournalsFor = (session: OpenSession, hostBus: HostBus.Interface): LocalJournals => {
  const known = bySession.get(session);
  if (known) return known;
  const watchers = watchersOf(session);
  const journals = localJournals({
    dir: path.join(session.config.get().stellaDataDirPath, "journals", "local"),
    deviceId: session.config.deviceId,
    report: (error) => console.error("[local-journal]", error),
  });
  journals.subscribe((change) => {
    if (!watchers.get(change.conversationId)?.size) return;
    const payload: PiChatEventsPayload = {
      conversationId: change.conversationId,
      events: ["records" in change ? { type: "journal", records: change.records } : { type: "journal", frame: change.frame }],
    };
    hostBus.notify(NOTIFICATION_NAMES.PI_CHAT_EVENTS, payload);
  });
  bySession.set(session, journals);
  return journals;
};

export const localJournalRequest = async (
  session: OpenSession,
  hostBus: HostBus.Interface,
  chats: DesktopChats,
  request: PiJournalRequest,
): Promise<unknown> => {
  if (!request.conversationId.startsWith("local_")) throw new Error("Only a chat kept on this computer has a journal here.");
  const journals = localJournalsFor(session, hostBus);
  switch (request.op) {
    case "journal.watch": {
      const watchers = watchersOf(session);
      const open = watchers.get(request.conversationId) ?? new Set<string>();
      if (request.on) open.add(request.watcher);
      else open.delete(request.watcher);
      const agents = agentsOf(session);
      if (open.size) {
        watchers.set(request.conversationId, open);
        if (!agents.has(request.conversationId)) agents.set(request.conversationId, { heard: "[]", timer: null });
      } else {
        watchers.delete(request.conversationId);
        const entry = agents.get(request.conversationId);
        entry?.timer?.cancel();
        agents.delete(request.conversationId);
      }
      return { ok: true };
    }
    case "journal.head": {
      // Opening the chat starts its mirror, which writes (or catches up) its journal.
      await chats.request({ op: "follow", conversationId: request.conversationId });
      const head = journals.head(request.conversationId);
      const agents = await runningAgents(chats, request.conversationId).catch(() => []);
      const entry = agentsOf(session).get(request.conversationId);
      if (entry) {
        entry.heard = heardOf(agents);
        if (agents.length > 0) void refreshAgents(session, hostBus, chats, request.conversationId);
      }
      return { ...head, agents };
    }
    case "journal.range":
      return journals.range(request.conversationId, request.fromSeq, request.toSeq, Math.min(500, Math.max(1, request.limit)));
    case "journal.cancel": {
      const turn = journals.turnOf(request.conversationId, request.turnId);
      if (turn) await chats.request({ op: "abort", conversationId: request.conversationId, localTurnId: turn.localTurnId });
      return { ok: true };
    }
  }
};
