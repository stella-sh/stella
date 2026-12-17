/**
 * Muse Realtime Voice takes a WebSocket with Stella's own key in its first
 * frame, so the app can't connect to it directly. This relay opens that
 * socket, passes the app's audio and notes up and Muse's events down, and
 * reports to the owner's store exactly how long the socket was open: Meta
 * bills from the handshake to the close, and so does Stella.
 *
 * App → relay: one flat event per text frame, limited to CLIENT_EVENTS.
 * Relay → app: Muse's frames as they come, then `session.closed`.
 */

import { MUSE_REALTIME_MODEL, type MuseRelayEnding } from "@stella/contracts/backend/voice";
import { forkAbortTimer } from "@stella/runtime/kernel/tools/effect-runtime.js";
import { log } from "../build-session/shared/keys.js";
import { SUBPROTOCOL } from "../conversation-hub.js";
import { RpcError } from "../owner-store/errors.js";

const MUSE_SOCKET_URL = "https://api.meta.ai/v1/voice/realtime";
const UPSTREAM_OPEN_TIMEOUT_MS = 8_000;
const UPSTREAM_READY_TIMEOUT_MS = 10_000;
/** How often an open call checks that its lease still stands, and how many checks may fail in a row. */
const LEASE_CHECK_MS = 5_000;
const LEASE_CHECK_MAX_FAILURES = 3;
/** The app hears about the time limit from its own lease first, and says why; this is the backstop. */
const DEADLINE_GRACE_MS = 3_000;
/** The app sends about 25 frames a second, each a few KB of base64 audio. */
const MAX_CLIENT_FRAME_CHARS = 256 * 1024;

const CLIENT_EVENTS = new Set([
  "input_audio_buffer.append",
  "conversation.item.create",
  "response.create",
  "response.cancel",
]);
/**
 * These repeat the whole recording of each turn back to us, and the app has no
 * use for them. Their type can come first or last, so only the ends are read.
 */
const DROPPED_EVENT = /"type":\s*"conversation\.item\.(?:added|done)"/u;
const isDropped = (frame: string): boolean => DROPPED_EVENT.test(frame.slice(0, 200)) || DROPPED_EVENT.test(frame.slice(-200));

export type MuseRelayStart = { callId: string; session: Record<string, unknown>; endsAt: number };

export type MuseRelayControl = {
  start(): Promise<MuseRelayStart>;
  /** False once the call's lease is closed, replaced or lapsed. */
  stillOpen(callId: string): Promise<boolean>;
  settle(ending: { callId: string; startedAt: number | null; endedAt: number; reason: MuseRelayEnding }): Promise<void>;
};

type MuseRelayArgs = {
  env: Pick<Cloudflare.Env, "META_MODEL_API_KEY">;
  control: MuseRelayControl;
  waitUntil: (promise: Promise<unknown>) => void;
};

const trySend = (socket: WebSocket, data: string): boolean => {
  try {
    socket.send(data);
    return true;
  } catch {
    return false;
  }
};

const closeSocket = (socket: WebSocket, code: number, reason: string): void => {
  try {
    socket.close(code, reason.slice(0, 120));
  } catch {
  }
};

const envelope = (message: Record<string, unknown> & { type: string }): string =>
  JSON.stringify({ event_id: `evt_${crypto.randomUUID()}`, type: message.type, message });

const parseClientEvent = (data: unknown): (Record<string, unknown> & { type: string }) | null => {
  if (typeof data !== "string" || data.length > MAX_CLIENT_FRAME_CHARS) return null;
  try {
    const event = JSON.parse(data) as Record<string, unknown> | null;
    return typeof event?.type === "string" ? (event as Record<string, unknown> & { type: string }) : null;
  } catch {
    return null;
  }
};

// Aborting the fetch after its 101 would cut the socket, so only the upgrade is bounded.
const openUpstream = async (callId: string): Promise<WebSocket | null> => {
  const url = new URL(MUSE_SOCKET_URL);
  url.searchParams.set("session_id", callId);
  const controller = new AbortController();
  const cancelTimer = forkAbortTimer(UPSTREAM_OPEN_TIMEOUT_MS, () => controller.abort());
  try {
    const response = await fetch(url, { headers: { Upgrade: "websocket" }, signal: controller.signal });
    if (response.webSocket) return response.webSocket;
    log("error", "voice_relay_refused", { status: response.status });
    await response.body?.cancel().catch(() => undefined);
    return null;
  } catch (error) {
    log("error", "voice_relay_unreachable", { message: error instanceof Error ? error.message : String(error) });
    return null;
  } finally {
    cancelTimer();
  }
};

const run = async (args: MuseRelayArgs, apiKey: string, app: WebSocket): Promise<void> => {
  const requestedAt = Date.now();
  let ended: { reason: MuseRelayEnding; at: number } | null = null;
  let upstream: WebSocket | null = null;
  let call: MuseRelayStart | null = null;
  let startedAt: number | null = null;
  let readyAt: number | null = null;
  const timers: Array<() => void> = [];

  const end = (reason: MuseRelayEnding): void => {
    if (ended) return;
    ended = { reason, at: Date.now() };
    for (const cancel of timers.splice(0)) cancel();
    if (upstream) closeSocket(upstream, 1000, reason);
    if (call) args.waitUntil(finish(call));
  };

  const finish = async (started: MuseRelayStart): Promise<void> => {
    const { reason, at } = ended!;
    log("info", "voice_relay_ended", {
      callId: started.callId,
      reason,
      connectMs: readyAt === null ? null : readyAt - requestedAt,
      seconds: startedAt === null ? 0 : Math.round((at - startedAt) / 1_000),
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await args.control.settle({ callId: started.callId, startedAt, endedAt: at, reason });
        break;
      } catch (error) {
        log("error", "voice_relay_settle_failed", { attempt, message: error instanceof Error ? error.message : String(error) });
      }
    }
    trySend(app, JSON.stringify({ type: "session.closed", reason }));
    closeSocket(app, 1000, reason);
  };

  const fail = (message: string): void => {
    trySend(app, JSON.stringify({ type: "session.error", error: { message } }));
    closeSocket(app, 1011, "Live voice is unavailable");
  };

  app.addEventListener("message", (event) => {
    const message = parseClientEvent(event.data);
    if (!message) return;
    if (message.type === "session.close") end("ended");
    else if (upstream && readyAt !== null && !ended && CLIENT_EVENTS.has(message.type)) trySend(upstream, envelope(message));
  });
  app.addEventListener("close", () => end("client_lost"));
  app.addEventListener("error", () => end("client_lost"));

  try {
    call = await args.control.start();
  } catch (error) {
    if (!(error instanceof RpcError)) {
      log("error", "voice_relay_start_failed", { message: error instanceof Error ? error.message : String(error) });
    }
    fail(error instanceof RpcError ? error.message : "Live voice couldn't start. Try again.");
    return;
  }
  const started = call;
  // The app hung up while the call was being set up: nothing reached Meta.
  if (ended) return await finish(started);

  const socket = await openUpstream(started.callId);
  if (ended) {
    if (socket) {
      socket.accept();
      closeSocket(socket, 1000, "ended");
    }
    return;
  }
  if (!socket) {
    fail("Live voice couldn't connect. Try again.");
    end("meta_unreachable");
    return;
  }
  upstream = socket;

  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string" || ended) return;
    if (readyAt === null && event.data.includes('"session.created"')) {
      readyAt = Date.now();
      log("info", "voice_relay_ready", { callId: started.callId, connectMs: readyAt - requestedAt });
    } else if (isDropped(event.data)) return;
    if (!trySend(app, event.data)) end("client_lost");
  });
  socket.addEventListener("close", (event) => {
    if (ended) return;
    log("error", "voice_relay_upstream_closed", {
      callId: started.callId,
      code: event.code,
      reason: event.reason.slice(0, 200),
      ready: readyAt !== null,
    });
    end(readyAt === null ? "meta_refused" : "meta_closed");
  });
  socket.addEventListener("error", () => end(readyAt === null ? "meta_unreachable" : "meta_closed"));
  socket.accept();

  startedAt = Date.now();
  trySend(
    socket,
    JSON.stringify({ model: MUSE_REALTIME_MODEL, authorization: { access_token: apiKey }, session: started.session }),
  );
  timers.push(
    forkAbortTimer(UPSTREAM_READY_TIMEOUT_MS, () => {
      if (readyAt === null) end("meta_timeout");
    }),
    forkAbortTimer(Math.max(0, started.endsAt - Date.now()) + DEADLINE_GRACE_MS, () => end("session_expired")),
  );
  const checkLease = (failures = 0): void => {
    timers.push(
      forkAbortTimer(LEASE_CHECK_MS, () => {
        if (ended) return;
        args.waitUntil(
          args.control.stillOpen(started.callId).then(
            (open) => (open ? checkLease() : end("lease_closed")),
            () => (failures + 1 < LEASE_CHECK_MAX_FAILURES ? checkLease(failures + 1) : end("lease_closed")),
          ),
        );
      }),
    );
  };
  checkLease();
};

export const handleMuseVoiceSocket = (args: MuseRelayArgs): Response => {
  const apiKey = args.env.META_MODEL_API_KEY?.trim();
  if (!apiKey) return new Response("Live voice is unavailable.", { status: 503 });
  const pair = new WebSocketPair();
  pair[1].accept();
  args.waitUntil(run(args, apiKey, pair[1]));
  return new Response(null, {
    status: 101,
    webSocket: pair[0],
    headers: { "sec-websocket-protocol": SUBPROTOCOL },
  });
};