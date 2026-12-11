import "@stella/node-shared/shared/http-proxy.js";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { CLOUD_BROWSER_HANDOFF_METHODS, CLOUD_BROWSER_METHODS } from "@stella/contracts/cloud-browser";
import { CLOUD_TOOL_HOME } from "@stella/contracts/cloud-tool-home";
import { registerCodeAgentToolBridge } from "@stella/contracts/worker-code-mode";
import type { ReplConnectClient } from "@stella/runtime/kernel/connectors/connect-service.js";
import {
  createBackgroundExitWake,
  truncateMiddle,
} from "@stella/runtime/kernel/runner/background-exit-wake.js";
import { redactSecureValuesInText } from "@stella/runtime/kernel/shared/secure-value-redaction.js";
import { createToolHost, type ToolHost } from "@stella/runtime/kernel/tools/host.js";
import type { ShellExitSnapshot } from "@stella/runtime/kernel/tools/shell.js";
import type { ToolDefinition } from "@stella/runtime/kernel/extensions/types.js";
import { toolCallIdentity, type ToolResult } from "@stella/runtime/kernel/tools/types.js";
import { CLOUD_DRIVE_CALL_PATH, type CloudDriveCallResponse } from "./cloud-drive-protocol.js";
import { CLOUD_ACTIVITY_PATH, type CloudStepsRequest, type CloudStepsResponse } from "./cloud-activity-protocol.js";
import { createBrokerCloudBrowser, type BrokerCloudBrowser } from "./cloud-browser-client.js";
import { createBrokerConnectClient } from "./cloud-code-services.js";
import { CLOUD_HOST_STATE, CLOUD_TOOL_PROCESS_IDENTITY } from "./cloud-process-isolation.js";
import { createCloudSecureValueStore, type CloudSecureValueStore } from "./cloud-secure-values.js";
import { createCloudUserAskHost, type CloudUserAskHost } from "./cloud-user-ask.js";
import {
  CLOUD_VIEW_PATH,
  type CloudViewDataRequest,
  type CloudViewDataResponse,
  type CloudViewLookupRequest,
  type CloudViewLookupResponse,
  type CloudViewRequest,
  type CloudViewResponse,
  type CloudViewShotRequest,
  type CloudViewShotResponse,
} from "./cloud-view-protocol.js";
import {
  CODE_KEEPER_EXIT_LOGS,
  codeKeeperPaths,
  frameReader,
  serializeKeeperResult,
  type AgentToolReply,
  type CodeKeeperEvent,
  type CodeKeeperRequest,
  type CodeKeeperRpc,
  type CodeWakeAccess,
  type CodeWakeRequest,
  type CodeWakeResponse,
  type KeeperBackground,
  type PostReply,
  restartEventIdFor,
} from "./code-keeper-protocol.js";
import { CODE_WAKE_TEXT_MAX_CHARS } from "./code-wake-protocol.js";
import { resolveOfficeBinPath } from "./cloud-tool-workspace.js";
import { ensureFingerprints, storeFingerprints } from "./secure-value-fingerprints.js";
import { WORLD_ROOT } from "./workspace-paths.js";

const socketPath = process.argv[2];
if (!socketPath || !path.isAbsolute(socketPath)) {
  console.error("code keeper requires an absolute socket path");
  process.exit(2);
}

const log = (event: string, fields: Record<string, unknown> = {}): void => {
  console.error(JSON.stringify({ at: Date.now(), event, ...fields }));
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** With nothing attached and no background work for this long, the keeper ends (its kernel's bindings with it). */
const IDLE_EXIT_MS = 30 * 60_000;
const LEDGER_OUTPUT_CHARS = 1_500;

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/** One turn's executor, attached: the broker it answers for and the per-turn hosts built on it. */
type Attached = {
  socket: net.Socket;
  turnId: string;
  pending: Map<string, Pending>;
  /** Its calls still running; interrupting one aborts its tool call's signal. */
  calls: Map<string, Fiber.Fiber<ToolResult>>;
  browser: BrokerCloudBrowser;
  connect: ReplConnectClient;
  asks: CloudUserAskHost;
};

let threadId: string | undefined;
let conversationId: string | undefined;
let paths: ReturnType<typeof codeKeeperPaths> | undefined;
let attached: Attached | undefined;
let host: ToolHost | undefined;
let secureValues: Promise<CloudSecureValueStore> | undefined;
let wakeAccess: CodeWakeAccess | undefined;
let lastActive = Date.now();
let fresh = true;

const send = (socket: net.Socket, event: CodeKeeperEvent): void => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(event)}\n`);
};

const rpc = (turn: Attached, request: CodeKeeperRpc): Promise<unknown> =>
  new Promise((resolve, reject) => {
    if (attached !== turn || turn.socket.destroyed) {
      reject(new Error("This turn has ended."));
      return;
    }
    const id = randomUUID();
    turn.pending.set(id, { resolve, reject });
    send(turn.socket, { t: "rpc", id, ...request } as CodeKeeperEvent);
  });

/** The turn a tool's broker call goes through; a background job that outlived its turn has none. */
const live = (what: string): Attached => {
  if (!attached) {
    throw new Error(
      `${what} runs only while you are running: call it from a new code call after you are woken.`,
    );
  }
  return attached;
};

const postThrough = (turn: Attached) => async (route: string, body: unknown): Promise<Response> => {
  const reply = (await rpc(turn, { op: "post", route, body })) as PostReply;
  const empty = reply.status === 204 || reply.status === 205 || reply.status === 304;
  return new Response(empty ? null : reply.text, {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
};

const livePost = (what: string) => async (route: string, body: unknown): Promise<Response> =>
  await postThrough(live(what))(route, body);

const delegatingConnect: ReplConnectClient = {
  discover: async (query) => await live("connect").connect.discover(query),
  connectors: async () => await live("connect").connect.connectors(),
  addMcp: async (options) => await live("connect").connect.addMcp(options),
  remove: async (id) => await live("connect").connect.remove(id),
  tools: async () => await live("connect").connect.tools(),
  callTool: async (name, args) => await live(`tools.${name}`).connect.callTool(name, args),
};

const createHost = (): ToolHost => {
  const officeBinPath = resolveOfficeBinPath();
  return createToolHost({
    stellaAppDir: WORLD_ROOT,
    stellaDataDir: CLOUD_HOST_STATE,
    recoverStaleSecrets: false,
    enableShellShims: false,
    allowCloudCode: true,
    cloudBrowser: {
      methods: CLOUD_BROWSER_METHODS,
      awaitsUser: (method) => CLOUD_BROWSER_HANDOFF_METHODS.has(method),
      call: async (method, args, signal) => await live("The cloud browser").browser.call(method, args, signal),
    },
    codeConnectClient: delegatingConnect,
    // The account's Drive (list, fetch, delete, Recently deleted, restore) through the turn broker: this sandbox has
    // no sign-in of its own.
    driveBackend: {
      scope: `cloud-turn-broker\0${threadId ?? ""}`,
      call: async (name, args) => {
        const turn = live("drive");
        const response = await postThrough(turn)(CLOUD_DRIVE_CALL_PATH, { turnId: turn.turnId, name, args });
        const body = (await response.json().catch(() => null)) as CloudDriveCallResponse | null;
        if (!body) throw new Error(`the Drive didn't answer (${response.status})`);
        if (!body.ok) throw new Error(body.error);
        return body.value;
      },
    },
    ...(officeBinPath ? { stellaOfficeBinPath: officeBinPath } : {}),
    askUser: async (...args) => await live("ask_user").asks.handlers.askUser(...args),
    requestSecureInput: async (...args) => await live("request_secure_input").asks.handlers.requestSecureInput(...args),
    useSecureValue: async (...args) => {
      const handler = live("use_secure_value").asks.handlers.useSecureValue;
      if (!handler) throw new Error("use_secure_value is not available here.");
      return await handler(...args);
    },
    // A task's views go into the user's conversation (out of sight until Stella shows them) through the turn broker,
    // named for that chat rather than this task's own thread.
    viewConversationId: conversationId!,
    publishView: async (view) => {
      const turn = live("view");
      const request: CloudViewRequest = { turnId: turn.turnId, ...view };
      const response = await postThrough(turn)(CLOUD_VIEW_PATH, request);
      const body = (await response.json().catch(() => null)) as CloudViewResponse | null;
      if (!body) return { error: `the chat didn't answer (${response.status})` };
      return body.ok ? { posted: body.posted } : { error: body.error };
    },
    // New data alone for a view: the turn broker puts it into the account's view index.
    setViewData: async ({ slug, data, createdAt }) => {
      const turn = live("view");
      const request: CloudViewDataRequest = { turnId: turn.turnId, dataOnly: true, slug, data, createdAt };
      const response = await postThrough(turn)(CLOUD_VIEW_PATH, request);
      const body = (await response.json().catch(() => null)) as CloudViewDataResponse | null;
      if (!body) throw new Error(`the chat didn't answer (${response.status})`);
      if (!body.ok) throw new Error(body.error);
      return { updated: body.updated, id: "", filePath: body.filePath, title: body.title, dataAt: body.dataAt };
    },
    // A picture of a view: nothing draws it in this sandbox, so the turn broker's cloud browser does.
    shootView: async ({ slug, title, source, data }) => {
      const turn = live("view");
      const request: CloudViewShotRequest = {
        turnId: turn.turnId,
        shot: true,
        slug,
        title,
        source,
        ...(data !== undefined ? { data } : {}),
      };
      const response = await postThrough(turn)(CLOUD_VIEW_PATH, request);
      const body = (await response.json().catch(() => null)) as CloudViewShotResponse | null;
      if (!body) return { missing: `the chat didn't answer (${response.status})` };
      if (!body.ok) return { missing: body.error };
      if ("missing" in body) return { missing: body.missing };
      return { shot: { ...body.shot, image: new Uint8Array(Buffer.from(body.shot.image, "base64")) } };
    },
    // A view's newest version (its edits apply to it): the turn broker reads the account's view index.
    lookupView: async (_conversationId, slug) => {
      const turn = live("view");
      const request: CloudViewLookupRequest = { turnId: turn.turnId, lookup: true, slug };
      const response = await postThrough(turn)(CLOUD_VIEW_PATH, request);
      const body = (await response.json().catch(() => null)) as CloudViewLookupResponse | null;
      if (!body) throw new Error(`the chat didn't answer (${response.status})`);
      if (!body.ok) throw new Error(body.error);
      return body.view;
    },
    // A task's step checklist goes into the account (every device shows it) through the turn broker.
    activityWriter: {
      steps: async ({ ops }) => {
        const turn = live("steps");
        const request: CloudStepsRequest = { turnId: turn.turnId, ops };
        const response = await postThrough(turn)(CLOUD_ACTIVITY_PATH, request);
        const body = (await response.json().catch(() => null)) as CloudStepsResponse | null;
        if (!body) throw new Error(`the chat didn't answer (${response.status})`);
        if (!body.ok) throw new Error(body.error);
        return { steps: body.steps };
      },
    },
    agentHistoryQuery: async (args) => {
      const turn = live("history");
      const response = await postThrough(turn)("/api/cloud/history", { turnId: turn.turnId, args });
      const body = (await response.json().catch(() => null)) as { ok?: boolean; result?: unknown; error?: string } | null;
      if (!response.ok || !body?.ok) {
        throw new Error(body?.error ?? `Your history is unavailable right now (${response.status}).`);
      }
      return body.result;
    },
    webSearch: async (query, options) => {
      const response = await livePost("web")("/api/cloud/web-search", { query, category: options?.category });
      if (!response.ok) return { text: `WebSearch failed (${response.status}).` };
      return (await response.json()) as {
        text: string;
        results?: Array<{ title: string; url: string; snippet: string }>;
      };
    },
  });
};

// ---------------------------------------------------------------------------------------------------------------------
// Background work: what runs and ended, the wakes it owes, and the ledger a restart reports from.

// This keeper's run: a ledger it leaves names it, so a restart notice about that ledger has one id wherever it is sent
// from (here, after the restart, or the builder, when the container stops while the thread waits on that work).
const epoch = `${Date.now().toString(36)}-${process.pid}-${randomUUID().slice(0, 8)}`;

// Moves on every change to the thread's background work (started, ended, claimed, told): with `epoch` it fences the
// container hold the builder keeps for that work, so a wake about older work never releases a hold for newer work.
let revision = 0;
const bumpRevision = () => {
  revision += 1;
};

// Commands and paths leave this process only redacted: wakers, the restart ledger, a hold's notice, logs.
const redacted = async (text: string): Promise<string> => await redactSecureValuesInText(text);

/** Outstanding work of the thread: running, or ended and not yet acknowledged (its wake may be on its way). */
const outstanding = (): string[] => {
  if (!host || !threadId) return [];
  const own = threadId;
  const running = host
    .listRunningTaskShells()
    .filter((shell) => shell.agentId === own)
    .map((shell) => shell.sessionId);
  const ended = host
    .listUntoldTaskExits()
    .filter((exit) => exit.owner?.agentId === own && !exit.stoppedWithTask && !running.includes(exit.sessionId))
    .map((exit) => exit.sessionId);
  return [...running, ...ended];
};

const background = async (): Promise<KeeperBackground> => {
  if (!host || !threadId) return { running: [], ended: [], incarnation: epoch, revision };
  const own = threadId;
  const fence = { incarnation: epoch, revision };
  const item = async (sessionId: string, command: string, startedAt: number) => ({
    sessionId,
    command: await redacted(command),
    startedAt,
  });
  const live = host.listRunningTaskShells().filter((shell) => shell.agentId === own);
  const running = await Promise.all(live.map((shell) => item(shell.sessionId, shell.command, shell.startedAt)));
  const ended = await Promise.all(
    host
      .listUntoldTaskExits()
      .filter((exit) => exit.owner?.agentId === own && !exit.stoppedWithTask)
      .filter((exit) => !live.some((shell) => shell.sessionId === exit.sessionId))
      .map((exit) => item(exit.sessionId, exit.command, exit.startedAt)),
  );
  return { restartEventId: restartEventIdFor(own, epoch), running, ended, ...fence };
};

const postWake = async (request: CodeWakeRequest): Promise<boolean> => {
  const access = wakeAccess;
  if (!access) return false;
  try {
    const response = await fetch(access.url, {
      method: "POST",
      headers: { authorization: `Bearer ${access.capability}`, "content-type": "application/json" },
      body: JSON.stringify({ ...request, text: request.text.slice(0, CODE_WAKE_TEXT_MAX_CHARS) }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => null)) as CodeWakeResponse | null;
    if (response.ok && body?.ok) return true;
    // The thread is gone: nothing is left to tell.
    if (body && !body.ok && body.gone) return true;
    log("wake_refused", { status: response.status, error: body && !body.ok ? body.error : null });
    return false;
  } catch (error) {
    log("wake_failed", { message: errorText(error) });
    return false;
  }
};

/** Outstanding work once the given sessions are told. */
const remainingAfter = (told: readonly string[]): number => outstanding().filter((id) => !told.includes(id)).length;

// The full output of background work too long for its wake, in the spool (CODE_KEEPER_EXIT_LOGS). Root writes only into
// a directory it verified it owns, under a parent it verified too, creates each file exclusively and never follows a link.
const EXIT_LOG_TTL_MS = 24 * 60 * 60_000;
const SESSION_FILE = /^[A-Za-z0-9._-]{1,128}$/u;
const trustedDirectory = (directory: string): boolean => {
  try {
    const stat = lstatSync(directory);
    return stat.isDirectory() && stat.uid === 0 && (stat.mode & 0o022) === 0;
  } catch {
    return false;
  }
};
const ensureExitSpool = (): boolean => {
  if (!trustedDirectory(path.dirname(CODE_KEEPER_EXIT_LOGS))) return false;
  try {
    mkdirSync(CODE_KEEPER_EXIT_LOGS, { mode: 0o755 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  return trustedDirectory(CODE_KEEPER_EXIT_LOGS);
};
const ownFile = (file: string): boolean => {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.uid === 0;
  } catch {
    return false;
  }
};
const writeExitLog = (sessionId: string, contents: string): string | null => {
  if (!SESSION_FILE.test(sessionId) || !ensureExitSpool()) {
    log("exit_spool_untrusted", {});
    return null;
  }
  const cutoff = Date.now() - EXIT_LOG_TTL_MS;
  for (const name of readdirSync(CODE_KEEPER_EXIT_LOGS)) {
    const stale = path.join(CODE_KEEPER_EXIT_LOGS, name);
    try {
      if (ownFile(stale) && lstatSync(stale).mtimeMs < cutoff) unlinkSync(stale);
    } catch {}
  }
  const file = path.join(CODE_KEEPER_EXIT_LOGS, `${sessionId}.log`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  let fd: number | undefined;
  try {
    try {
      fd = openSync(file, flags, 0o644);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !ownFile(file)) return null;
      unlinkSync(file);
      fd = openSync(file, flags, 0o644);
    }
    writeSync(fd, contents);
    return file;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

const sessionOfWake = (wakeConversation: string): string => wakeConversation.split("\u0000")[1] ?? "";

const exitWake = createBackgroundExitWake({
  watchShellExit: (sessionId, listener) => host!.watchShellExit(sessionId, listener),
  claimShellExit: (sessionId) => {
    const claimed = host!.claimShellExit(sessionId);
    bumpRevision();
    return claimed;
  },
  releaseShellExit: (sessionId) => {
    host!.releaseShellExit(sessionId);
    bumpRevision();
  },
  ackShellExit: (sessionId) => {
    host!.ackShellExit(sessionId);
    bumpRevision();
    void recordLedger();
  },
  // A command that has printed nothing for a while wakes its task too, as on a computer.
  watchShellIdle: (sessionId, onIdle) => host!.watchShellIdle(sessionId, onIdle),
  readRunningShell: (sessionId) => host!.readRunningShell(sessionId),
  writeExitLog,
  deliver: async ({ conversationId: wakeConversation, agentId, eventId, text }) => {
    const told = eventId.startsWith("background-idle:") ? [] : [sessionOfWake(wakeConversation)];
    const delivered = await postWake({
      threadId: agentId,
      eventId,
      text: await redacted(text),
      remaining: remainingAfter(told),
      incarnation: epoch,
      revision,
    });
    if (delivered) log("wake_delivered", { eventId });
    return delivered;
  },
});

// Each piece of background work is armed on its own (its own wake entry), once, so a new one never re-arms (and so
// never drops) one whose wake is on its way.
const armed = new Set<string>();
const armBackground = () => {
  if (!host || !threadId || !conversationId) return;
  const ids = [
    ...host.listRunningTaskShells().filter((shell) => shell.agentId === threadId).map((shell) => shell.sessionId),
    ...host.listUntoldTaskShells(threadId).map((shell) => shell.sessionId),
  ];
  for (const sessionId of ids) {
    if (armed.has(sessionId)) continue;
    armed.add(sessionId);
    exitWake.arm({ conversationId: `${conversationId}\u0000${sessionId}`, agentId: threadId, sessionIds: [sessionId] });
  }
};

type LedgerEntry = {
  sessionId: string;
  command: string;
  cwd: string;
  startedAt: number;
  exitCode?: number | null;
  completedAt?: number;
  output?: string;
};
type Ledger = { at: number; threadId: string; running: LedgerEntry[]; ended: LedgerEntry[]; eventId?: string };


const endedEntry = (exit: ShellExitSnapshot): LedgerEntry => ({
  sessionId: exit.sessionId,
  command: exit.command,
  cwd: exit.cwd,
  startedAt: exit.startedAt,
  exitCode: exit.exitCode,
  completedAt: exit.completedAt,
  output: exit.output.length > LEDGER_OUTPUT_CHARS ? `…${exit.output.slice(-LEDGER_OUTPUT_CHARS)}` : exit.output,
});

const currentLedger = async (): Promise<Ledger | undefined> => {
  if (!host || !threadId) return undefined;
  const own = threadId;
  const running = await Promise.all(
    host
      .listRunningTaskShells()
      .filter((shell) => shell.agentId === own)
      .map(async (shell) => ({
        sessionId: shell.sessionId,
        command: await redacted(shell.command),
        cwd: await redacted(shell.cwd),
        startedAt: shell.startedAt,
      })),
  );
  const ended: LedgerEntry[] = [];
  for (const exit of host.listUntoldTaskExits()) {
    if (exit.owner?.agentId !== own || exit.stoppedWithTask) continue;
    const entry = endedEntry(exit);
    ended.push({
      ...entry,
      command: await redacted(entry.command),
      cwd: await redacted(entry.cwd),
      output: await redacted(entry.output ?? ""),
    });
  }
  if (running.length === 0 && ended.length === 0) return undefined;
  return { at: Date.now(), threadId: own, running, ended, eventId: restartEventIdFor(own, epoch) };
};

const writeJson = async (file: string, value: unknown): Promise<void> => {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, file);
};

let ledgerWrites: Promise<void> = Promise.resolve();
const recordLedger = (): Promise<void> => {
  const write = async () => {
    if (!paths) return;
    try {
      const ledger = await currentLedger();
      if (ledger) await writeJson(paths.ledger, ledger);
      else await rm(paths.ledger, { force: true });
    } catch (error) {
      log("ledger_write_failed", { message: errorText(error) });
    }
  };
  ledgerWrites = ledgerWrites.then(write, write);
  return ledgerWrites;
};

const onBackgroundChanged = () => {
  lastActive = Date.now();
  bumpRevision();
  armBackground();
  void recordLedger();
};

// A restart: the ledger an earlier keeper left says what its background work was doing when it went away.
let restart: Ledger | undefined;

const readLedger = async (file: string): Promise<Ledger | undefined> => {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<Ledger>;
    if (typeof parsed.threadId !== "string" || !Array.isArray(parsed.running) || !Array.isArray(parsed.ended)) return undefined;
    return {
      at: Number(parsed.at) || Date.now(),
      threadId: parsed.threadId,
      running: parsed.running,
      ended: parsed.ended,
      ...(typeof parsed.eventId === "string" ? { eventId: parsed.eventId } : {}),
    };
  } catch {
    return undefined;
  }
};

const takeOverLedger = async (): Promise<void> => {
  if (!paths || !threadId) return;
  const [left, unreported] = await Promise.all([readLedger(paths.ledger), readLedger(paths.restart)]);
  const owned = [unreported, left].filter((ledger): ledger is Ledger => ledger?.threadId === threadId);
  await rm(paths.ledger, { force: true });
  if (owned.length === 0) {
    await rm(paths.restart, { force: true });
    return;
  }
  const seen = new Set<string>();
  const unique = (entries: LedgerEntry[]) =>
    entries.filter((entry) => (seen.has(entry.sessionId) ? false : (seen.add(entry.sessionId), true)));
  const ended = unique(owned.flatMap((ledger) => ledger.ended));
  const running = unique(owned.flatMap((ledger) => ledger.running));
  // One notice for what it reports: the one owed already, else the one the builder may have sent for the left ledger.
  const eventId = owned.find((ledger) => ledger.eventId)?.eventId;
  restart = {
    at: Math.min(...owned.map((ledger) => ledger.at)),
    threadId,
    running,
    ended,
    ...(eventId ? { eventId } : {}),
  };
  await writeJson(paths.restart, restart);
};

const describeEnded = (entry: LedgerEntry) =>
  [
    `- \`${entry.command}\` (cwd: ${entry.cwd}) ${
      entry.exitCode === 0
        ? "succeeded"
        : entry.exitCode === null || entry.exitCode === undefined
          ? "ended without an exit code"
          : `failed with exit code ${entry.exitCode}`
    } before the restart.`,
    ...(entry.output?.trim() ? ["", truncateMiddle(entry.output.trim()), ""] : []),
  ].join("\n");

const restartText = (ledger: Ledger): string =>
  [
    ledger.running.length > 0
      ? "[wake: Your cloud workspace restarted (a Stella update, a restart, or a stop), and that stopped background work you had started there before it finished, so it will not report.]"
      : "[wake: Your cloud workspace restarted (a Stella update, a restart, or a stop) before you were told how background work you had started there ended.]",
    ...(ledger.ended.length > 0 ? ["", "Finished before the restart:", ...ledger.ended.map(describeEnded)] : []),
    ...(ledger.running.length > 0 ? ["", "Stopped by the restart, so it did not finish:"] : []),
    ...ledger.running.map((entry) => `- \`${entry.command}\` (cwd: ${entry.cwd}, session ${entry.sessionId})`),
    "",
    ledger.running.length > 0
      ? "If you were working, you have picked up where you were. If you were waiting on one of them, check directly whether what it was for has happened. Start again any you still need (a code cell's variables are gone too); their earlier sessions and output are gone."
      : "Carry on from these results.",
  ].join("\n");

let restartTelling: Promise<void> | undefined;
const tellRestart = (): void => {
  if (!restart || !wakeAccess || restartTelling) return;
  const ledger = restart;
  restartTelling = (async () => {
    const eventId =
      ledger.eventId ??
      `restart-shells:${createHash("sha256").update(JSON.stringify([ledger.threadId, ledger.at])).digest("hex").slice(0, 48)}`;
    const text = await redactSecureValuesInText(restartText(ledger));
    if (
      await postWake({
        threadId: ledger.threadId,
        eventId,
        text,
        remaining: remainingAfter([]),
        incarnation: epoch,
        revision,
      })
    ) {
      log("restart_told", { eventId, ended: ledger.ended.length, stopped: ledger.running.length });
      if (restart === ledger) restart = undefined;
      if (paths) await rm(paths.restart, { force: true });
    }
  })()
    .catch((error: unknown) => log("restart_tell_failed", { message: errorText(error) }))
    .finally(() => {
      restartTelling = undefined;
    });
};

// ---------------------------------------------------------------------------------------------------------------------
// Turns: attach, calls, detach.

const settlePending = (turn: Attached, reason: string) => {
  for (const pending of turn.pending.values()) pending.reject(new Error(reason));
  turn.pending.clear();
};

const endTurn = (turn: Attached, reason: string) => {
  if (attached === turn) attached = undefined;
  // A call whose executor went away (its turn was stopped or failed) stops with it; work it left in the background
  // (a code job, a background command) carries on.
  for (const fiber of turn.calls.values()) Effect.runFork(Fiber.interrupt(fiber));
  turn.calls.clear();
  settlePending(turn, reason);
  lastActive = Date.now();
};

const attach = async (
  socket: net.Socket,
  request: Extract<CodeKeeperRequest, { t: "attach" }>,
): Promise<void> => {
  if (threadId && threadId !== request.threadId) {
    send(socket, { t: "error", message: "This keeper belongs to another thread." });
    socket.end();
    return;
  }
  if (!threadId) {
    threadId = request.threadId;
    conversationId = request.conversationId;
    paths = codeKeeperPaths(threadId);
    await takeOverLedger().catch((error: unknown) => log("ledger_takeover_failed", { message: errorText(error) }));
    const own = threadId;
    secureValues = createCloudSecureValueStore({
      load: async () => (await ensureFingerprints(`stella-cloud:claude:${own}`)).fingerprints,
      persist: (fingerprints) => storeFingerprints(`stella-cloud:claude:${own}`, fingerprints),
    });
    host = createHost();
    host.onTaskShellsChanged(onBackgroundChanged);
  }
  if (request.wake) wakeAccess = request.wake;
  // The conversation's own tools (a Pi conversation's schedules and media), each run by the attached turn.
  if (request.remoteTools) {
    host!.unregisterExtensionTools();
    host!.registerExtensionTools(
      request.remoteTools.map((spec): ToolDefinition => ({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        execute: async (args, context) => {
          const reply = (await rpc(live(`tools.${spec.name}`), {
            op: "remote-tool",
            name: spec.name,
            args: (args ?? {}) as Record<string, unknown>,
            callId: toolCallIdentity(context),
          })) as AgentToolReply;
          return reply.isError ? { error: reply.text } : { result: reply.text };
        },
      })),
    );
  }
  const previous = attached;
  if (previous) {
    endTurn(previous, "A newer turn of this agent took over.");
    previous.socket.destroy();
  }
  const turn: Attached = {
    socket,
    turnId: request.turnId,
    pending: new Map(),
    calls: new Map(),
    browser: undefined as unknown as BrokerCloudBrowser,
    connect: undefined as unknown as ReplConnectClient,
    asks: undefined as unknown as CloudUserAskHost,
  };
  const post = postThrough(turn);
  turn.browser = createBrokerCloudBrowser({ post, turnId: request.turnId });
  turn.connect = createBrokerConnectClient({ post, turnId: request.turnId });
  turn.asks = createCloudUserAskHost({
    post,
    turnId: request.turnId,
    conversationId: request.conversationId,
    threadId: request.threadId,
    secureValues: await secureValues!,
    commandScope: {
      identity: { ...CLOUD_TOOL_PROCESS_IDENTITY, home: WORLD_ROOT },
      workspaceRoot: WORLD_ROOT,
      toolHome: CLOUD_TOOL_HOME,
    },
    browser: turn.browser,
  });
  attached = turn;
  lastActive = Date.now();
  send(socket, { t: "attached", fresh });
  fresh = false;
  // Background work that ended while nothing could be told now has a way to wake its thread.
  armBackground();
  tellRestart();
};

const call = async (turn: Attached, request: Extract<CodeKeeperRequest, { t: "call" }>): Promise<void> => {
  // The agent tools a cell calls (`tools.send_message(...)`) run in the executor, as nested calls of this code call.
  const releaseBridge =
    request.name === "code" && threadId
      ? registerCodeAgentToolBridge(
          { threadId, callId: request.context.requestId },
          async (name, args) =>
            (await rpc(turn, { op: "agent-tool", name, args, callId: request.context.requestId })) as AgentToolReply,
        )
      : undefined;
  const fiber = Effect.runFork(
    Effect.tryPromise({
      try: (signal) =>
        host!.executeTool(request.name, request.params, request.context, signal, (update) => {
          send(turn.socket, { t: "update", id: request.id, update: serializeKeeperResult(update) });
        }),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error: unknown) => Effect.succeed<ToolResult>({ error: errorText(error) })),
    ),
  );
  turn.calls.set(request.id, fiber);
  const exit = await Effect.runPromise(Fiber.await(fiber));
  releaseBridge?.();
  turn.calls.delete(request.id);
  const result: ToolResult = Exit.isSuccess(exit) ? exit.value : { error: "The call was canceled." };
  send(turn.socket, { t: "result", id: request.id, result: serializeKeeperResult(result) });
};

const detach = async (turn: Attached): Promise<void> => {
  await turn.browser.checkpoint().catch(() => undefined);
  await turn.asks
    .cancelOpenAsks("This agent stopped before you answered, so the question was withdrawn.")
    .catch(() => undefined);
  await recordLedger();
  send(turn.socket, { t: "detached", background: await background() });
  endTurn(turn, "This turn has ended.");
};

const stopBackground = async (): Promise<void> => {
  if (!host || !threadId) return;
  for (const item of (await background()).running) {
    await Promise.resolve(host.stopTaskShell(item.sessionId)).catch((error: unknown) =>
      log("stop_failed", { sessionId: item.sessionId, message: errorText(error) }),
    );
  }
  await recordLedger();
};

const onRequest = (socket: net.Socket, request: CodeKeeperRequest): void => {
  const turn = attached?.socket === socket ? attached : undefined;
  switch (request.t) {
    case "attach":
      void attach(socket, request).catch((error: unknown) => {
        send(socket, { t: "error", message: errorText(error) });
        socket.destroy();
      });
      return;
    case "call":
      if (!turn) {
        send(socket, { t: "result", id: request.id, result: { error: "This turn has ended." } });
        return;
      }
      void call(turn, request);
      return;
    case "abort":
      {
        const fiber = turn?.calls.get(request.id);
        if (fiber) Effect.runFork(Fiber.interrupt(fiber));
      }
      return;
    case "reply": {
      const pending = turn?.pending.get(request.id);
      if (!pending) return;
      turn!.pending.delete(request.id);
      if (request.ok) pending.resolve(request.value);
      else pending.reject(new Error(request.error));
      return;
    }
    case "status":
      void background().then((work) => send(socket, { t: "status", background: work }));
      return;
    case "detach":
      if (turn) void detach(turn);
      else void background().then((work) => send(socket, { t: "detached", background: work }));
      return;
    case "stop":
      void stopBackground().then(() => send(socket, { t: "stopped" }));
      return;
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// The process.

const removeStaleSocket = async (): Promise<void> => {
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (live) {
    log("already_running");
    process.exit(0);
  }
  await rm(socketPath, { force: true });
};

const shutdown = async (reason: string): Promise<never> => {
  log("shutdown", { reason });
  await recordLedger().catch(() => undefined);
  await host?.shutdown().catch(() => undefined);
  await rm(socketPath, { force: true }).catch(() => undefined);
  await rm(`${socketPath}.pid`, { force: true }).catch(() => undefined);
  process.exit(0);
};

await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
await chmod(path.dirname(socketPath), 0o700);
if (!ensureExitSpool()) log("exit_spool_untrusted", { path: CODE_KEEPER_EXIT_LOGS });
await removeStaleSocket();
const server = net.createServer((socket) => {
  socket.on(
    "data",
    frameReader((frame) => onRequest(socket, frame as CodeKeeperRequest)),
  );
  socket.on("error", () => undefined);
  socket.on("close", () => {
    if (attached?.socket === socket) endTurn(attached, "The turn's executor went away.");
  });
});
server.listen(socketPath, () => {
  void chmod(socketPath, 0o600).catch(() => undefined);
  void writeFile(`${socketPath}.pid`, `${process.pid}\n`, { mode: 0o600 }).catch(() => undefined);
  log("listening", { pid: process.pid });
});

// Once a minute: background work keeps it (and retries a restart notice); with none and no turn attached it goes idle.
Effect.runFork(
  Effect.sync(() => {
    if (attached) return;
    if (outstanding().length > 0 || restart) {
      lastActive = Date.now();
      tellRestart();
      return;
    }
    if (Date.now() - lastActive >= IDLE_EXIT_MS) void shutdown("idle");
  }).pipe(Effect.repeat(Schedule.spaced("60 seconds"))),
);

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("uncaughtException", (error) => log("uncaught", { message: errorText(error), stack: error.stack }));
process.on("unhandledRejection", (error) => log("unhandled_rejection", { message: errorText(error) }));
