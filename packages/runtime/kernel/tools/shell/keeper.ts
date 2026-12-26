/**
 * A desktop worker borrows the pipes from a detached shell owner. The owner runs the ordinary
 * startShell (including Linux scopes, Windows jobs and PTYs) and keeps its two bounded output
 * buffers. Only it drains them. A replacement subscribes to the same records, never re-execs.
 */
import { shellOwners, type ShellConnection } from "../../shared/shell-owners.js";
import type { JsonRpcPeer } from "@stella/contracts/protocol/rpc-peer";
import type { ResolvedShellLaunch, ShellLaunchOptions } from "./launch.js";
import {
  drainUnreadOutput, finishShell, newShellRecord, noteTaskShellsChanged, notifyShellActivity,
  type DrainedOutput, type ManagedShellRecord, type ShellOutputDelta, type ShellSessionOwner, type ShellState,
} from "./sessions.js";
import type { ShellChannels } from "../types.js";

export type KeeperLaunch = {
  id: string; command: string; cwd: string; launch: ResolvedShellLaunch; launchOptions: ShellLaunchOptions;
  env: NodeJS.ProcessEnv; channels?: boolean;
};
export type KeeperInput = { chars: string } | { close: true } | { cols: number; rows: number };
export type KeeperRead = { drained: DrainedOutput; channels?: ShellChannels };
export type KeeperEvent = {
  id: string; pid?: number; stdinOpen: boolean; cursor: number; delta?: ShellOutputDelta; output?: string;
  exit?: { code: number | null; at: number; read: KeeperRead };
};
export type KeptShell = {
  name: string; pid?: number;
  input: (data: KeeperInput) => Promise<void>;
  read: () => Promise<KeeperRead>;
  output: () => Promise<string>;
  release: () => void;
};
export type ShellHandoff = {
  sessionId: string; command: string; cwd: string; agentId: string; conversationId: string; background: true;
  startedAt: number; pid?: number; keeper: string; owner: ShellSessionOwner; interactionSequence: number;
  acceptedWrites: [string, { fingerprint: string; acceptedAt: number }][];
  /** Whose command it is, null for nobody's. Passed on from worker to worker. */
  account?: string | null;
};

export class KeeperConnection {
  private readonly listeners = new Map<string, (event: KeeperEvent) => void>();
  private readonly peer: JsonRpcPeer;
  private readonly name: string;
  constructor(private readonly link: ShellConnection, private readonly inherited: boolean) {
    this.peer = link.peer;
    this.name = link.name;
    this.peer.registerNotificationHandler("shell", (value) => {
      const event = value as KeeperEvent;
      this.listeners.get(event.id)?.(event);
    });
    this.peer.on("closed", () => {
      for (const [id, listener] of this.listeners) {
        const text = "Stella lost the background command's process. Check its effects before running it again.";
        listener({ id, cursor: text.length, stdinOpen: false, output: text, exit: {
          code: null, at: Date.now(), read: { drained: {
            text, originalLength: text.length, cursorStart: 0, cursorEnd: text.length,
            rawOmittedBytes: 0, presentationOmittedBytes: 0, receiptKind: "interaction_result",
          } },
        } });
      }
      this.listeners.clear();
    });
  }

  private follow(state: ShellState, record: ManagedShellRecord, activity?: Activity) {
    const id = record.id;
    const request = <T>(method: string, data?: KeeperInput) => this.peer.request<T>(method, { id, ...data });
    record.kill = () => request<void>("kill").catch(() => undefined);
    record.keeper = {
      name: this.name,
      input: (data) => request<void>("input", data),
      read: () => request<KeeperRead>("read"),
      output: () => request<string>("output"),
      release: () => {
        if (!this.listeners.delete(id)) return;
        delete record.keeper;
        this.peer.notify("release", { id });
        if (this.inherited && !this.listeners.size) this.close();
      },
    };
    this.listeners.set(id, (event) => {
      if (!record.running || !record.keeper) return;
      if (event.pid && !record.keeper.pid) {
        record.keeper.pid = event.pid;
        noteTaskShellsChanged(state);
      }
      record.stdinOpen = event.stdinOpen;
      record.outputCursorBytes = event.cursor;
      if (event.output !== undefined) record.capturedOutput = event.output;
      else if (event.delta) record.capturedOutput = ((record.capturedOutput ?? "").slice(-1500) + event.delta.text).slice(-1500);
      if (event.exit) {
        record.completedUnread = event.exit.read.drained;
        record.completedChannels = event.exit.read.channels;
        finishShell(state, record, event.exit.code, event.exit.at);
      } else {
        notifyShellActivity(record);
      }
      activity?.(record, event.delta);
    });
  }

  launch(state: ShellState, record: ManagedShellRecord, spec: KeeperLaunch, activity?: Activity) {
    this.follow(state, record, activity);
    this.peer.notify("launch", spec);
  }

  async adopt(state: ShellState, shells: ShellHandoff[]) {
    for (const shell of shells) {
      const record = newShellRecord(shell.sessionId, shell.command, shell.cwd);
      record.owner = shell.owner;
      record.account = shell.account;
      record.startedAt = shell.startedAt;
      record.interactionSequence = shell.interactionSequence;
      record.acceptedWriteIds = new Map(shell.acceptedWrites);
      record.untold = true;
      this.follow(state, record);
      state.shells.set(record.id, record);
    }
    const ids: string[] = await this.peer.request<string[]>("adopt", [...this.listeners.keys()], { timeoutMs: 5_000 }).catch(() => []);
    for (const id of this.listeners.keys()) {
      if (!ids.includes(id)) {
        this.listeners.delete(id);
        state.shells.delete(id);
      }
    }
    if (!ids.length) this.close();
    return ids;
  }

  close(keep?: string[]) {
    this.listeners.clear();
    if (!this.peer.isClosed()) this.peer.notify("leave", { keep });
    this.link.close();
  }
}

type Activity = (record: ManagedShellRecord, delta?: ShellOutputDelta) => void;
export class ShellKeepers {
  private current?: Promise<KeeperConnection>;
  private readonly connections = new Map<string, KeeperConnection>();
  constructor(private state: ShellState) {}

  private async open(name?: string) {
    const link = await shellOwners.connect!(name);
    const connection = new KeeperConnection(link, !!name);
    this.connections.set(link.name, connection);
    link.peer.on("closed", () => {
      this.connections.delete(link.name);
      if (!name) this.current = undefined;
    });
    return connection;
  }

  start(): Promise<KeeperConnection> | undefined {
    if (!shellOwners.connect) return;
    return this.current ??= this.open().catch((error) => {
      this.current = undefined;
      throw error;
    });
  }

  async adopt(shells: ShellHandoff[]) {
    const names = new Set(shells.map((s) => s.keeper));
    const ids = await Promise.all([...names].map(async (name) => {
      try {
        const owner = await this.open(name);
        return await owner.adopt(this.state, shells.filter((s) => s.keeper === name));
      } catch (error) {
        console.warn("[shell] could not reattach commands", error);
        return [];
      }
    }));
    return new Set(ids.flat());
  }

  /** Write the transfer receipt before releasing any pipes. No receipt (e.g. disk full) means normal shutdown. */
  handoff(save: (shells: ShellHandoff[]) => void) {
    if (!shellOwners.restarting) return;
    const shells: ShellHandoff[] = [];
    for (const record of this.state.shells.values()) {
      const { owner, keeper } = record;
      if (!owner?.agentId || !keeper || record.stoppedWithTask || !(record.untold || record.claimed)) continue;
      shells.push({
        sessionId: record.id, command: record.command, cwd: record.cwd, startedAt: record.startedAt,
        conversationId: owner.conversationId, agentId: owner.agentId, owner, background: true,
        keeper: keeper.name, pid: keeper.pid, interactionSequence: record.interactionSequence,
        acceptedWrites: [...record.acceptedWriteIds],
        account: record.account === undefined ? shellOwners.account?.() : record.account,
      });
    }
    if (!shells.length) return;
    save(shells);
    for (const shell of shells) this.state.shells.delete(shell.sessionId);
    for (const [name, connection] of this.connections) {
      const keep = shells.filter((s) => s.keeper === name).map((s) => s.sessionId);
      if (keep.length) {
        connection.close(keep);
        this.connections.delete(name);
      }
    }
    this.current = undefined;
  }

  close() {
    for (const connection of this.connections.values()) connection.close();
    this.connections.clear();
    this.current = undefined;
  }
}

export const readCommandOutput = async (record: ManagedShellRecord): Promise<KeeperRead> => {
  if (record.keeper && record.running) {
    const read = await record.keeper.read();
    record.unreadCursorStart = read.drained.cursorEnd;
    // A final notification already queued on the socket can arrive alongside this reply.
    // Never serve the same unread bytes again on a later write_stdin.
    const last = record.completedUnread;
    if (last && last.cursorEnd === read.drained.cursorEnd) {
      delete record.completedUnread;
      delete record.completedChannels;
    }
    return read;
  }
  const drained = drainUnreadOutput(record);
  const channels = record.completedChannels;
  delete record.completedChannels;
  return { drained, channels };
};
