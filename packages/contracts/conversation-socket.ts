import { REQUEST_BUDGET_MS, withDeadline } from "./request-deadline.js";
import { noteServerTime, steadyNow } from "./server-clock.js";
import { socketCredentialProtocol } from "./socket-ticket.js";
import {
  CHANNEL_CONNECTING,
  CHANNEL_OPEN,
  type ConversationChannel,
  type ConversationChannelOpener,
} from "./conversation-channel.js";
import {
  BACKFILL_BATCH_RECORDS,
  CLOSE_BAD_REQUEST,
  CLOSE_DELETED,
  CLOSE_FORBIDDEN,
  CLOSE_FRAME_TOO_LARGE,
  CLOSE_NOT_FOUND,
  CLOSE_PROTOCOL_VERSION,
  CLOSE_RATE_LIMITED,
  CLOSE_TOO_MANY_SOCKETS,
  CLOSE_UNAUTHENTICATED,
  INITIAL_WINDOW_RECORDS,
  MAX_BUFFERED_AHEAD,
  MAX_CATCHUP_RESUME_RECORDS,
  MAX_RESUME_RECORDS,
  PROTOCOL_VERSION,
  RATE_BACKFILL_PER_MIN,
  RE_AUTH_LEAD_MS,
  SOCKET_STALE_MS,
  TERMINAL_CLOSE_CODES,
  decodeServerFrame,
  isSubprotocolSafe,
  type JournalRecord,
  type ReadyFrame,
  type ServerFrame,
} from "./conversation-protocol.js";

export type SocketStatus =
  | "idle"
  | "connecting"
  | "live"
  | "offline"
  | "blocked";

export type SocketStatusEvent = {
  type: "status";
  status: SocketStatus;
  message?: string;
  retryable: boolean;
};

export type ConversationSocketEvent =
  | { type: "ready"; ready: ReadyFrame }
  | {
      type: "records";
      records: JournalRecord[];
      /**
       * Records the socket caught up on rather than saw happen: the burst a (re)connect replays
       * after `ready`, a resume or gap backfill, and whatever arrived while the app was hidden or
       * just after it came back. They come as one event, so a client lands them as one settled
       * commit instead of animating each in as if it were live.
       */
      catchUp?: boolean;
    }
  | {
      type: "older";
      records: JournalRecord[];
      complete?: boolean;
      fromSeq?: number;
      toSeq?: number;
    }
  | { type: "reset"; reason: string }
  | { type: "gap"; fromSeq: number; toSeq: number }
  | Extract<ServerFrame, { type: "tool" }>
  | Extract<ServerFrame, { type: "agents" }>
  | Extract<ServerFrame, { type: "brain" }>
  | Extract<ServerFrame, { type: "hold" }>
  | SocketStatusEvent;

export type ConversationSocketReadinessPhase =
  | "socket-token"
  | "socket-created"
  | "socket-open"
  | "socket-ready";

export type ConversationSocketOptions = {
  conversationId: string;
  baseUrl: string;
  socketBaseUrl?: () => string | null | undefined;
  getToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  /** Opens the stream some other way than the cloud's WebSocket (a computer over the device link). */
  channel?: ConversationChannelOpener;
  onEvent: (event: ConversationSocketEvent) => void;
  isActive?: () => boolean;
  initialCursor?: ConversationSocketCursor;
  onReadiness?: (
    phase: ConversationSocketReadinessPhase,
    startedAt?: number,
  ) => void;
};

export type ConversationSocketCursor = {
  epoch: number;
  lastSeq: number;
  headSeq: number;
  floorSeq: number;
  windowStartSeq: number;
};

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 250;
const BACKOFF_RESET_MS = 30_000;
const RESUME_GRACE_MS = 1_500;
const MAX_NO_PROGRESS_BACKFILLS = 3;
/** A catch-up burst is over once no record has come for this long (or the replay reached `ready`'s head). */
const CATCH_UP_SETTLE_MS = 120;
/** After the app comes back, records already on their way (queued while it was suspended) are catch-up too. */
const RESUME_CATCH_UP_MS = 1_000;
/** The longest a (re)connect's replay counts as catch-up when it never reaches `ready`'s head. */
const READY_CATCH_UP_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;
/**
 * Back after this long away (the app hidden), an open socket isn't trusted: a phone's OS suspends a
 * hidden app and tears its connections down, often without a close the app hears in time. A ping
 * must answer within RESUME_PROBE_TIMEOUT_MS or a new connection resumes from the last record held;
 * a socket that survived answers in one round trip and keeps what it already has on the way.
 */
const RESUME_PROBE_AWAY_MS = 3_000;
const RESUME_PROBE_TIMEOUT_MS = 1_500;
/** The resume probe waits three of the connection's measured round trips, never less than this. */
const RESUME_PROBE_MIN_MS = 600;
/** A socket credential minted ahead (a ticket lives 30 s) is used only this soon after. */
const CREDENTIAL_AHEAD_MAX_AGE_MS = 20_000;
const OPEN_TIMEOUT_MS = 20_000;
/**
 * The most gap pages asked for at once. The server answers a page with at most
 * BACKFILL_BATCH_RECORDS records, so a hole of a thousand records asked one page at a time took five
 * round trips before anything newer could show; asked together, the pages come back in one. Three, so
 * that when the first page comes back short (the server also caps a page's bytes) the records of the
 * others, buffered past the hole with the opening's newest window, stay within MAX_BUFFERED_AHEAD.
 */
const MAX_PIPELINED_GAP_PAGES = 3;
const KEEPALIVE_INTERVAL_MS = SOCKET_STALE_MS / 3;

const performanceNow = (): number =>
  typeof performance === "undefined" ? 0 : performance.now();

const closeMessage = (code: number): string => {
  switch (code) {
    case CLOSE_BAD_REQUEST:
      return "Stella could not read this conversation request.";
    case CLOSE_UNAUTHENTICATED:
      return "Your session expired. Reconnecting…";
    case CLOSE_FORBIDDEN:
      return "This conversation belongs to another account.";
    case CLOSE_NOT_FOUND:
      return "This conversation is no longer available.";
    case CLOSE_PROTOCOL_VERSION:
      return "Stella was updated. Reload to keep chatting.";
    case CLOSE_DELETED:
      return "This conversation was deleted.";
    case CLOSE_FRAME_TOO_LARGE:
      return "This conversation contains data this app cannot safely load.";
    case CLOSE_RATE_LIMITED:
      return "Too many requests. Reconnecting…";
    case CLOSE_TOO_MANY_SOCKETS:
      return "Too many devices are watching this conversation.";
    default:
      return "Lost the connection to Stella. Reconnecting…";
  }
};

class BackfillBudget {
  private perMin = RATE_BACKFILL_PER_MIN;
  private capacity = RATE_BACKFILL_PER_MIN;
  private tokens = RATE_BACKFILL_PER_MIN;
  private refilledAt = steadyNow();

  /**
   * Follows what the server says it allows a minute. The server counts frames in fixed
   * one-minute windows, so a full bucket plus a minute of refill stays within its limit.
   */
  configure(serverPerMin: number | undefined): void {
    if (serverPerMin === undefined || serverPerMin <= RATE_BACKFILL_PER_MIN) {
      this.perMin = RATE_BACKFILL_PER_MIN;
      this.capacity = RATE_BACKFILL_PER_MIN;
    } else {
      const allowed = Math.min(serverPerMin, 600);
      this.capacity = Math.floor(allowed / 4);
      this.perMin = allowed - this.capacity;
    }
    this.tokens = Math.min(this.tokens, this.capacity);
  }

  private refill(): void {
    const now = steadyNow();
    const gained = ((now - this.refilledAt) / 60_000) * this.perMin;
    if (gained >= 1) {
      this.tokens = Math.min(this.capacity, this.tokens + gained);
      this.refilledAt = now;
    }
  }

  take(reserve: number): boolean {
    this.refill();
    if (this.tokens < 1 + reserve) return false;
    this.tokens -= 1;
    return true;
  }
}

export class ConversationSocket {
  private readonly options: ConversationSocketOptions;
  private socket: ConversationChannel | null = null;
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private reauthTimer: ReturnType<typeof setTimeout> | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private reauthPeriodMs = 0;
  private liveSinceMs = 0;
  private lastFrameAtMs = 0;
  private status: SocketStatus = "idle";

  private lastSeq = -1;
  private epoch: number | null = null;
  private headSeq = -1;
  private windowStartSeq = 0;
  private floorSeq = 0;
  private openingResetHandled = false;
  /** The opening's window starts past the records held, which this connection fills in rather than dropping them. */
  private openingBridged = false;
  private readonly ahead = new Map<number, JournalRecord>();
  /** Gap and resume pages on their way (request ids); several go out at once. */
  private readonly gapRequests = new Set<string>();
  /** The last record held when the gap pages now on their way were asked for. */
  private gapBatchFromSeq = -1;
  /**
   * Back from a long time away, a second connection opens beside the one held while a ping asks
   * whether that one survived (a phone's OS often tears a hidden app's connections down without a
   * close it hears). Whichever shows life first wins: a held socket that answers keeps its place and
   * this one is closed; otherwise this one takes over as soon as its first frame comes, instead of
   * starting only once the ping has gone unanswered.
   */
  private standby: {
    socket: ConversationChannel | null;
    probedAt: number;
    startedAt: number;
    /** The held socket went silent past the probe or closed: this one is the reconnect. */
    heldDead: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private noProgressBackfills = 0;
  private requestCounter = 0;
  private readonly olderRequests = new Map<
    string,
    {
      fromSeq: number;
      toSeq: number;
      nextSeq: number;
      records: JournalRecord[];
    }
  >();
  /** Older pages asked for on a connection that closed before they came: asked again once the next one is ready. */
  private interruptedOlder: Array<{
    fromSeq: number;
    toSeq: number;
    nextSeq: number;
    records: JournalRecord[];
  }> = [];
  private readonly budget = new BackfillBudget();
  private authRetryUsed = false;
  private reauthInFlight = false;
  private connecting = false;
  /** `ready`'s head while its replay is still arriving. */
  private catchUpThroughSeq: number | null = null;
  /** Records that come before this are catch-up. */
  private catchUpUntilMs = 0;
  private catchUpRecords: JournalRecord[] = [];
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ConversationSocketOptions) {
    this.options = options;
    const cursor = options.initialCursor;
    if (
      cursor &&
      Number.isSafeInteger(cursor.epoch) &&
      cursor.epoch >= 0 &&
      Number.isSafeInteger(cursor.lastSeq) &&
      cursor.lastSeq >= -1 &&
      Number.isSafeInteger(cursor.headSeq) &&
      cursor.headSeq === cursor.lastSeq &&
      Number.isSafeInteger(cursor.floorSeq) &&
      cursor.floorSeq >= 0 &&
      Number.isSafeInteger(cursor.windowStartSeq) &&
      cursor.windowStartSeq >= cursor.floorSeq &&
      (cursor.lastSeq < 0 || cursor.windowStartSeq <= cursor.lastSeq)
    ) {
      this.epoch = cursor.epoch;
      this.lastSeq = cursor.lastSeq;
      this.headSeq = cursor.headSeq;
      this.floorSeq = cursor.floorSeq;
      this.windowStartSeq = cursor.windowStartSeq;
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.settleCatchUp();
    this.stopped = true;
    this.dropStandby();
    this.clearTimers();
    this.interruptedOlder = [];
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, "client");
      } catch {}
    }
    this.setStatus("idle", { retryable: true });
  }

  retryNow(): void {
    this.attempt = 0;
    this.authRetryUsed = false;
    this.noProgressBackfills = 0;
    if (this.stopped) {
      this.start();
      return;
    }
    if (
      this.connecting ||
      this.standby ||
      (this.socket &&
        (this.socket.readyState === CHANNEL_OPEN ||
          this.socket.readyState === CHANNEL_CONNECTING))
    ) {
      return;
    }
    this.clearTimers();
    void this.connect();
  }

  get cursor(): {
    lastSeq: number;
    windowStartSeq: number;
    headSeq: number;
    floorSeq: number;
  } {
    return {
      lastSeq: this.lastSeq,
      windowStartSeq: this.windowStartSeq,
      headSeq: this.headSeq,
      floorSeq: this.floorSeq,
    };
  }

  requestOlder(oldestHeldSeq: number): boolean {
    if (oldestHeldSeq <= this.floorSeq) return false;
    const toSeq = oldestHeldSeq - 1;
    return this.requestOlderRange(
      Math.max(this.floorSeq, toSeq - BACKFILL_BATCH_RECORDS + 1),
      toSeq,
    );
  }

  requestOlderRange(fromSeq: number, toSeq: number): boolean {
    if (fromSeq > toSeq || fromSeq < this.floorSeq) return false;
    if (!this.budget.take(4)) return false;
    const requestId = this.nextRequestId("o");
    if (!this.send({ type: "backfill", requestId, fromSeq, toSeq })) {
      return false;
    }
    this.olderRequests.set(requestId, {
      fromSeq,
      toSeq,
      nextSeq: fromSeq,
      records: [],
    });
    return true;
  }

  cancelTurn(turnId: string): boolean {
    return this.send({ type: "cancel", turnId });
  }

  /** The connection's round trip as last measured (a third of its opening, then a ping's pong). */
  private roundTripMs: number | null = null;
  private roundTripFromMs = 0;

  /** Minted while a resume probe waits, so a dead socket's new connection skips that round trip. */
  private credentialAhead: { atMs: number; credential: Promise<string | null> } | null = null;

  private mintCredentialAhead(): void {
    if (this.options.channel) return;
    const conversationId = this.options.conversationId;
    const socketUrl = new URL(
      `/conversations/${encodeURIComponent(conversationId)}/socket`,
      this.options.socketBaseUrl?.() || this.options.baseUrl,
    ).toString();
    const credential = (async () => {
      try {
        const token = await this.options.getToken({});
        if (!token || !isSubprotocolSafe(token)) return null;
        return await socketCredentialProtocol({ socketUrl, token, purpose: "conversation", resource: conversationId });
      } catch {
        return null;
      }
    })();
    this.credentialAhead = { atMs: steadyNow(), credential };
  }

  private probeTimeoutMs(): number {
    return this.roundTripMs === null
      ? RESUME_PROBE_TIMEOUT_MS
      : Math.min(RESUME_PROBE_TIMEOUT_MS, Math.max(RESUME_PROBE_MIN_MS, this.roundTripMs * 3));
  }

  /** `awayMs`: how long the app was hidden before this wake (0 when it wasn't). */
  wake(options: { awayMs?: number } = {}): void {
    if (this.stopped) return;
    this.catchUpUntilMs = steadyNow() + RESUME_CATCH_UP_MS;
    const socket = this.socket;
    if (this.connecting || socket?.readyState === CHANNEL_CONNECTING) return;
    if (!socket || socket.readyState !== CHANNEL_OPEN) {
      this.attempt = 0;
      this.clearTimers();
      void this.connect();
      return;
    }
    const probing = (options.awayMs ?? 0) >= RESUME_PROBE_AWAY_MS;
    if (!probing && steadyNow() - this.lastFrameAtMs < SOCKET_STALE_MS) return;
    try {
      socket.send("ping");
      this.roundTripFromMs = steadyNow();
    } catch {
      this.forceReconnect();
      return;
    }
    if (this.probeTimer) clearTimeout(this.probeTimer);
    const probedAt = this.lastFrameAtMs;
    if (probing) {
      this.mintCredentialAhead();
      this.openStandby(probedAt);
    }
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.lastFrameAtMs !== probedAt) return;
      // Silent: the held socket is gone. A standby already on its way is the reconnect.
      if (this.standby) this.heldSocketDead();
      else this.forceReconnect();
    }, probing ? this.probeTimeoutMs() : PROBE_TIMEOUT_MS);
  }

  /** The conversation's socket address, resuming after the last record held. */
  private socketUrl(): URL {
    const url = new URL(
      `/conversations/${encodeURIComponent(this.options.conversationId)}/socket`,
      this.options.socketBaseUrl?.() || this.options.baseUrl,
    );
    if (url.protocol === "http:") url.protocol = "ws:";
    else if (url.protocol === "https:") url.protocol = "wss:";
    url.searchParams.set("protocol", String(PROTOCOL_VERSION));
    if (this.lastSeq >= 0) url.searchParams.set("since", String(this.lastSeq));
    if (this.epoch !== null) url.searchParams.set("epoch", String(this.epoch));
    return url;
  }

  /** Opens the standby connection (see `standby`) with the credential minted for this wake. */
  private openStandby(probedAt: number): void {
    if (this.options.channel || this.standby || this.stopped) return;
    const standby: NonNullable<ConversationSocket["standby"]> = {
      socket: null,
      probedAt,
      startedAt: steadyNow(),
      heldDead: false,
      timer: null,
    };
    this.standby = standby;
    const ahead = this.credentialAhead;
    this.credentialAhead = null;
    void (async () => {
      const credential = ahead ? await ahead.credential : null;
      if (this.standby !== standby) return;
      if (!credential || this.stopped) {
        this.standbyFailed(standby);
        return;
      }
      // The held socket answered while the credential was minted: no second connection.
      if (!standby.heldDead && this.lastFrameAtMs !== probedAt) {
        this.dropStandby();
        return;
      }
      let socket: ConversationChannel;
      try {
        socket = new WebSocket(this.socketUrl().toString(), ["stella.v1", credential]) as unknown as ConversationChannel;
      } catch {
        this.standbyFailed(standby);
        return;
      }
      standby.socket = socket;
      socket.onopen = null;
      socket.onerror = () => {};
      socket.onclose = () => {
        if (this.standby === standby) this.standbyFailed(standby);
      };
      socket.onmessage = (event) => {
        if (this.standby !== standby) return;
        this.promoteStandby(standby, event);
      };
      standby.timer = setTimeout(() => {
        standby.timer = null;
        if (this.standby === standby) this.standbyFailed(standby);
      }, OPEN_TIMEOUT_MS);
    })();
  }

  /** The standby connection closes unused (the held socket lives, or the stream starts over). */
  private dropStandby(): void {
    const standby = this.standby;
    if (!standby) return;
    this.standby = null;
    if (standby.timer) clearTimeout(standby.timer);
    const socket = standby.socket;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, "not needed");
    } catch {}
  }

  /** The standby couldn't connect: with the held socket gone too, the usual reconnect takes over. */
  private standbyFailed(standby: NonNullable<ConversationSocket["standby"]>): void {
    const heldDead = standby.heldDead;
    this.dropStandby();
    if (heldDead && !this.stopped && !this.socket && !this.connecting) this.scheduleReconnect();
  }

  /** The held socket is gone (silent past the probe) while a standby is on its way. */
  private heldSocketDead(): void {
    const standby = this.standby;
    if (!standby) return;
    standby.heldDead = true;
    this.closeHeldSocket();
    this.setStatus("connecting", { retryable: true });
  }

  /** The standby's first frame came before the held socket showed life: it becomes the connection. */
  private promoteStandby(standby: NonNullable<ConversationSocket["standby"]>, first: { data: unknown }): void {
    if (!standby.heldDead && this.lastFrameAtMs !== standby.probedAt) {
      this.dropStandby();
      return;
    }
    const socket = standby.socket;
    this.standby = null;
    if (standby.timer) clearTimeout(standby.timer);
    if (!socket) return;
    if (!standby.heldDead) this.closeHeldSocket();
    this.attach(socket, standby.startedAt);
    this.opened(socket, standby.startedAt);
    socket.onmessage?.(first as MessageEvent);
  }

  /** Closes the socket held (dead, or replaced by the standby); what it buffered or was asked goes as at any close. */
  private closeHeldSocket(): void {
    this.settleCatchUp();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, "resync");
      } catch {}
    }
    this.connectionEnded();
  }

  private nextRequestId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}${this.requestCounter}`;
  }

  private setStatus(
    status: SocketStatus,
    detail: { message?: string; retryable: boolean },
  ): void {
    if (
      this.status === status &&
      status !== "blocked" &&
      detail.message === undefined
    ) {
      return;
    }
    this.status = status;
    this.options.onEvent({
      type: "status",
      status,
      ...(detail.message ? { message: detail.message } : {}),
      retryable: detail.retryable,
    });
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    if (this.reauthTimer) clearTimeout(this.reauthTimer);
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    this.reconnectTimer = null;
    this.resumeTimer = null;
    this.probeTimer = null;
    this.keepaliveTimer = null;
    this.reauthTimer = null;
  }

  private scheduleReauth(delayMs: number): void {
    if (this.reauthTimer) clearTimeout(this.reauthTimer);
    if (this.reauthPeriodMs <= 0) return;
    this.reauthTimer = setTimeout(
      () => {
        this.reauthTimer = null;
        const socket = this.socket;
        if (!socket || socket.readyState !== CHANNEL_OPEN) return;
        if (this.isActive()) void this.reauthenticate();
        this.scheduleReauth(this.reauthPeriodMs);
      },
      Math.max(1_000, delayMs),
    );
  }

  /**
   * The Durable Object answers `ping` from its hibernation auto-response, so this
   * never wakes it, but it stamps `getWebSocketAutoResponseTimestamp`, which the
   * socket-cap reaper ranks on.
   */
  private startKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      const socket = this.socket;
      if (!socket || socket.readyState !== CHANNEL_OPEN) return;
      if (!this.isActive()) return;
      if (steadyNow() - this.lastFrameAtMs < KEEPALIVE_INTERVAL_MS) return;
      try {
        socket.send("ping");
        this.roundTripFromMs = steadyNow();
      } catch {}
    }, KEEPALIVE_INTERVAL_MS);
  }

  private isActive(): boolean {
    return this.options.isActive?.() ?? true;
  }

  private async connect(): Promise<void> {
    // A standby on its way is the reconnect (and falls back to this one if it fails).
    if (this.stopped || this.connecting || this.standby) return;
    this.connecting = true;
    this.setStatus("connecting", { retryable: true });
    const channel = this.options.channel;
    if (channel) {
      let opened: ConversationChannel;
      try {
        opened = channel({
          conversationId: this.options.conversationId,
          since: this.lastSeq >= 0 ? this.lastSeq : null,
          epoch: this.epoch,
        });
      } catch {
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }
      this.connecting = false;
      this.attach(opened);
      return;
    }
    const tokenStartedAt = performanceNow();
    const url = this.socketUrl();

    // A credential minted while a resume probe waited (never after a failed attempt, which refreshes).
    const ahead = this.credentialAhead;
    this.credentialAhead = null;
    let credential: string | null =
      ahead && this.attempt === 0 && steadyNow() - ahead.atMs < CREDENTIAL_AHEAD_MAX_AGE_MS
        ? await ahead.credential
        : null;
    if (this.stopped) {
      this.connecting = false;
      return;
    }
    if (!credential) {
      let token: string | null = null;
      try {
        const forceRefresh = this.attempt > 0;
        token = await withDeadline(
          { label: "Refreshing your Stella sign-in", timeoutMs: REQUEST_BUDGET_MS.lookup },
          async () => await this.options.getToken({ forceRefresh }),
        );
      } catch {
        token = null;
      }
      if (this.stopped) {
        this.connecting = false;
        return;
      }
      if (!token || !isSubprotocolSafe(token)) {
        this.connecting = false;
        this.scheduleReconnect("Waiting for your session…");
        return;
      }
      try {
        credential = await socketCredentialProtocol({
          socketUrl: url.toString(),
          token,
          purpose: "conversation",
          resource: this.options.conversationId,
        });
      } catch {
        this.connecting = false;
        if (!this.stopped) this.scheduleReconnect();
        return;
      }
    }
    if (this.stopped) {
      this.connecting = false;
      return;
    }
    this.options.onReadiness?.("socket-token", tokenStartedAt);

    let socket: ConversationChannel;
    try {
      socket = new WebSocket(url.toString(), ["stella.v1", credential]) as unknown as ConversationChannel;
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }
    this.connecting = false;
    this.attach(socket);
  }

  private attach(socket: ConversationChannel, attachedAtMs = steadyNow()): void {
    this.openingResetHandled = false;
    this.socket = socket;
    this.options.onReadiness?.("socket-created");
    this.lastFrameAtMs = steadyNow();
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (this.socket !== socket) return;
      this.socket = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close(1000, "open timeout");
      this.handleClose(1006);
    }, OPEN_TIMEOUT_MS);

    socket.onopen = () => this.opened(socket, attachedAtMs);
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.lastFrameAtMs = steadyNow();
      // The held socket lives: a standby opened beside it isn't needed.
      if (this.standby && !this.standby.heldDead) this.dropStandby();
      if (typeof event.data !== "string") return;
      if (event.data === "pong") {
        if (this.roundTripFromMs) this.roundTripMs = this.lastFrameAtMs - this.roundTripFromMs;
        this.roundTripFromMs = 0;
        return;
      }
      const frame = decodeServerFrame(event.data);
      if (frame) this.handleFrame(frame);
    };
    socket.onerror = () => {
      // Browsers deliberately give no detail here; `onclose` carries the code.
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.handleClose(event.code);
    };
  }

  private opened(socket: ConversationChannel, attachedAtMs: number): void {
    if (this.socket !== socket) return;
    this.lastFrameAtMs = steadyNow();
    // Opening took about three round trips (TCP, TLS, the upgrade): a first estimate until a ping's pong measures one.
    this.roundTripMs = Math.max(0, this.lastFrameAtMs - attachedAtMs) / 3;
    this.options.onReadiness?.("socket-open");
    this.startKeepalive();
  }

  private send(frame: object): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== CHANNEL_OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private forceReconnect(): void {
    this.dropStandby();
    this.settleCatchUp();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onopen = null;
      try {
        socket.close(1000, "resync");
      } catch {}
    }
    this.connectionEnded();
    if (!this.stopped) void this.connect();
  }

  /**
   * What a connection held ends with it, however it ended: what it buffered goes, and the older
   * pages it was asked for are asked again once the next one is ready.
   */
  private connectionEnded(): void {
    this.clearTimers();
    this.gapRequests.clear();
    this.noProgressBackfills = 0;
    this.ahead.clear();
    this.interruptedOlder.push(...this.olderRequests.values());
    this.olderRequests.clear();
  }

  private handleClose(code: number): void {
    this.settleCatchUp();
    this.connectionEnded();
    if (steadyNow() - this.liveSinceMs > BACKOFF_RESET_MS && this.liveSinceMs) {
      this.attempt = 0;
    }
    this.liveSinceMs = 0;

    if (TERMINAL_CLOSE_CODES.has(code)) {
      this.dropStandby();
      this.stopped = true;
      this.setStatus("blocked", {
        message: closeMessage(code),
        retryable: code === CLOSE_PROTOCOL_VERSION,
      });
      return;
    }
    if (code === CLOSE_UNAUTHENTICATED) {
      if (this.authRetryUsed) {
        this.dropStandby();
        this.stopped = true;
        this.setStatus("blocked", {
          message: "Stella could not verify your session. Sign in again.",
          retryable: true,
        });
        return;
      }
      this.authRetryUsed = true;
      this.attempt = Math.max(this.attempt, 1);
    }
    // Closed while a standby is on its way: that one is the reconnect.
    if (this.standby) {
      this.standby.heldDead = true;
      this.setStatus("connecting", { retryable: true });
      return;
    }
    this.scheduleReconnect(code === 1000 ? undefined : closeMessage(code));
  }

  private scheduleReconnect(message?: string): void {
    if (this.stopped) return;
    this.setStatus("offline", {
      ...(message ? { message } : {}),
      retryable: true,
    });
    const ceiling = Math.min(
      MAX_BACKOFF_MS,
      BASE_BACKOFF_MS * 2 ** Math.min(this.attempt, 10),
    );
    const delay = Math.random() * ceiling;
    this.attempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private handleFrame(frame: ServerFrame): void {
    const openingResetHandled = this.openingResetHandled;
    const openingBridged = this.openingBridged;
    this.openingResetHandled = false;
    this.openingBridged = false;
    switch (frame.type) {
      case "ready":
        this.handleReady(frame);
        return;
      case "record": {
        const { type: frameType, ...record } = frame;
        void frameType;
        this.applyRecord(record);
        return;
      }
      case "backfill":
        this.handleBackfill(frame);
        return;
      case "gap":
        this.deliverHeldRecords();
        this.options.onEvent({
          type: "gap",
          fromSeq: frame.fromSeq,
          toSeq: frame.toSeq,
        });
        return;
      case "reset":
        // The opening reset immediately follows ready. If ready already invalidated
        // the cursor, clearing again discards the newly adopted journal metadata. A window reset
        // ready chose to bridge (the hole before the server's window is being filled in) keeps
        // the records held.
        if (!openingResetHandled && !(openingBridged && frame.reason === "window")) {
          this.resetStream(frame.reason);
        }
        return;
      case "tool":
      case "agents":
      case "brain":
      case "hold":
        // These speak of a turn the records already here may start: those go first, in the order
        // they came, so a turn's live state never arrives ahead of its own start.
        this.deliverHeldRecords();
        this.options.onEvent(frame);
        return;
      case "auth.expiring":
        void this.reauthenticate();
        return;
      case "error":
        this.setStatus(this.status === "live" ? "live" : "offline", {
          message: frame.message,
          retryable: frame.retryable,
        });
        return;
    }
  }

  private handleReady(ready: ReadyFrame): void {
    this.options.onReadiness?.("socket-ready");
    noteServerTime(ready.serverTimeMs);
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    this.liveSinceMs = steadyNow();
    this.authRetryUsed = false;
    this.reauthInFlight = false;
    this.headSeq = ready.headSeq;
    const heldWindowStartSeq = this.windowStartSeq;
    this.windowStartSeq = ready.windowStartSeq;
    this.floorSeq = ready.floorSeq;
    this.budget.configure(ready.backfillPerMin);

    const window = ready.authExpiresAtMs - ready.serverTimeMs;
    if (window > 0 && !this.options.channel) {
      this.reauthPeriodMs = Math.max(30_000, window - RE_AUTH_LEAD_MS);
      this.scheduleReauth(this.reauthPeriodMs);
    }

    const epochChanged = this.epoch !== null && this.epoch !== ready.epoch;
    const rewound = this.lastSeq > ready.headSeq;
    const beyondWindow =
      this.lastSeq >= 0 && ready.windowStartSeq > this.lastSeq + 1;
    // Back after long enough that more happened than a resume replays (a phone asleep overnight
    // while background turns kept writing), the server opens on its newest window and says the
    // records held no longer join it. They are still this conversation's history (same epoch,
    // above the floor), so the hole between them and that window is filled in with backfill pages
    // instead: dropping them blanked the chat and left only the newest records, often nothing but
    // background turns with no visible message. Only past what one resume may hold is the held
    // window dropped for the server's.
    const bridgeable =
      beyondWindow &&
      !epochChanged &&
      !rewound &&
      this.lastSeq + 1 >= ready.floorSeq &&
      ready.headSeq - this.lastSeq <= MAX_RESUME_RECORDS;
    this.epoch = ready.epoch;
    if (epochChanged || rewound || (beyondWindow && !bridgeable)) {
      this.resetStream(epochChanged || rewound ? "epoch" : "window");
      this.openingResetHandled = true;
    } else if (bridgeable) {
      this.openingBridged = true;
      this.windowStartSeq = heldWindowStartSeq;
    }

    if (
      this.lastSeq >= 0 &&
      !bridgeable &&
      ready.headSeq - this.lastSeq > MAX_CATCHUP_RESUME_RECORDS
    ) {
      this.resetStream("window");
      this.forceReconnect();
      return;
    }

    this.options.onEvent({ type: "ready", ready });
    this.setStatus("live", { retryable: true });
    if (ready.headSeq > this.lastSeq) {
      this.catchUpThroughSeq = ready.headSeq;
      this.catchUpUntilMs = Math.max(this.catchUpUntilMs, steadyNow() + READY_CATCH_UP_MS);
    }
    this.resumeInterruptedOlder();
    this.armResumeGrace();
  }

  /**
   * An older page asked for just before the connection dropped is asked for again on the new one
   * (a fresh server window), instead of leaving its reader waiting out the timeout.
   */
  private resumeInterruptedOlder(): void {
    const interrupted = this.interruptedOlder;
    this.interruptedOlder = [];
    for (const request of interrupted) {
      if (request.nextSeq < this.floorSeq || request.nextSeq > request.toSeq) {
        this.options.onEvent({
          type: "older",
          records: request.records,
          complete: false,
          fromSeq: request.fromSeq,
          toSeq: request.toSeq,
        });
        continue;
      }
      const requestId = this.nextRequestId("o");
      this.budget.take(0);
      if (
        !this.send({
          type: "backfill",
          requestId,
          fromSeq: request.nextSeq,
          toSeq: request.toSeq,
        })
      ) {
        this.interruptedOlder.push(request);
        continue;
      }
      this.olderRequests.set(requestId, request);
    }
  }

  private armResumeGrace(): void {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    if (this.headSeq < 0 || this.lastSeq >= this.headSeq) return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (this.lastSeq >= this.headSeq) return;
      if (this.gapRequests.size > 0) return;
      const fromSeq =
        this.lastSeq >= 0
          ? this.lastSeq + 1
          : Math.max(this.floorSeq, this.headSeq - INITIAL_WINDOW_RECORDS + 1);
      const toSeq = Math.min(this.headSeq, fromSeq + MAX_RESUME_RECORDS - 1);
      if (toSeq < fromSeq) return;
      // Out of budget: asked again once it refills, rather than never.
      if (!this.sendGapPages(fromSeq, toSeq)) this.armResumeGrace();
    }, RESUME_GRACE_MS);
  }

  private resetStream(reason: string): void {
    this.dropCatchUp();
    this.lastSeq = -1;
    this.ahead.clear();
    this.gapRequests.clear();
    this.noProgressBackfills = 0;
    this.olderRequests.clear();
    this.interruptedOlder = [];
    this.options.onEvent({ type: "reset", reason });
  }

  private async reauthenticate(): Promise<void> {
    if (this.reauthInFlight) return;
    this.reauthInFlight = true;
    try {
      const token = await withDeadline(
        { label: "Refreshing your Stella sign-in", timeoutMs: REQUEST_BUDGET_MS.lookup },
        async () => await this.options.getToken({ forceRefresh: true }),
      );
      if (token && isSubprotocolSafe(token)) this.send({ type: "auth", token });
    } catch {} finally {
      this.reauthInFlight = false;
    }
  }

  private handleBackfill(
    frame: Extract<ServerFrame, { type: "backfill" }>,
  ): void {
    const olderRequest = this.olderRequests.get(frame.requestId);
    if (olderRequest) {
      this.olderRequests.delete(frame.requestId);
      const records = [
        ...olderRequest.records,
        ...frame.records.filter((record) => record.seq >= olderRequest.nextSeq),
      ];
      const lastSeq = records.at(-1)?.seq ?? olderRequest.nextSeq - 1;
      if (!frame.complete && lastSeq < olderRequest.toSeq) {
        const requestId = this.nextRequestId("o");
        const fromSeq = lastSeq + 1;
        if (
          this.budget.take(4) &&
          this.send({
            type: "backfill",
            requestId,
            fromSeq,
            toSeq: olderRequest.toSeq,
          })
        ) {
          this.olderRequests.set(requestId, {
            ...olderRequest,
            nextSeq: fromSeq,
            records,
          });
          return;
        }
      }
      this.options.onEvent({
        type: "older",
        records,
        complete: frame.complete && lastSeq >= olderRequest.toSeq,
        fromSeq: olderRequest.fromSeq,
        toSeq: olderRequest.toSeq,
      });
      return;
    }
    this.gapRequests.delete(frame.requestId);
    const applied: JournalRecord[] = [];
    for (const record of frame.records) this.collect(record, applied);
    this.flush(applied, true);
    // The rest of the pages asked with this one are on their way; the stream is checked once they're in.
    if (this.gapRequests.size > 0) return;
    const before = this.gapBatchFromSeq;
    const throughSeq = this.ahead.size
      ? Math.min(frame.toSeq, Math.min(...this.ahead.keys()) - 1)
      : frame.toSeq;
    const unresolved = this.lastSeq < throughSeq;
    if (!unresolved) {
      this.noProgressBackfills = 0;
      this.continueToHead();
      return;
    }

    if (this.lastSeq > before) {
      this.noProgressBackfills = 0;
    } else {
      this.noProgressBackfills += 1;
      if (this.noProgressBackfills >= MAX_NO_PROGRESS_BACKFILLS) {
        this.failGapRecovery();
        return;
      }
    }
    if (this.gapRequests.size === 0 && !this.requestGap(throughSeq)) {
      this.failGapRecovery();
    }
  }

  /**
   * After a gap page settles (even one that brought only records already held), the stream is
   * checked against what it holds: records still buffered past a hole ask for the earliest hole at
   * once; otherwise, still behind the head the server announced with nothing asked for and no resume
   * timer due, the next page is asked for from the records actually held. Otherwise a gap that opened
   * while this page was pending, a resume timer that fired meanwhile, and a page of duplicates would
   * each leave the rest unasked for until another record or reconnect.
   */
  private continueToHead(): void {
    if (this.gapRequests.size > 0) return;
    if (this.ahead.size) {
      if (!this.requestEarliestGap()) this.armResumeGrace();
      return;
    }
    if (this.resumeTimer) return;
    if (this.headSeq < 0 || this.lastSeq < 0 || this.lastSeq >= this.headSeq) return;
    if (this.requestGap(this.headSeq)) return;
    // Out of backfill budget for now: the resume timer asks again.
    this.armResumeGrace();
  }

  private failGapRecovery(): void {
    this.settleCatchUp();
    const socket = this.socket;
    this.socket = null;
    this.stopped = true;
    this.connectionEnded();
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onopen = null;
      try {
        socket.close(1000, "incomplete-history");
      } catch {}
    }
    this.setStatus("blocked", {
      message:
        "Stella couldn't recover part of this conversation. Retry to load it safely.",
      retryable: true,
    });
  }

  private applyRecord(record: JournalRecord): void {
    const applied: JournalRecord[] = [];
    this.collect(record, applied);
    this.flush(applied);
  }

  private collect(record: JournalRecord, applied: JournalRecord[]): void {
    if (this.lastSeq < 0) {
      this.lastSeq = this.windowStartSeq - 1;
    }
    if (record.seq <= this.lastSeq) return;
    if (record.seq > this.lastSeq + 1) {
      if (this.ahead.size >= MAX_BUFFERED_AHEAD) {
        this.resetStream("window");
        this.forceReconnect();
        return;
      }
      this.ahead.set(record.seq, record);
      this.headSeq = Math.max(this.headSeq, record.seq);
      this.requestGap(record.seq - 1);
      return;
    }
    applied.push(record);
    this.lastSeq = record.seq;
    for (;;) {
      const next = this.ahead.get(this.lastSeq + 1);
      if (!next) break;
      this.ahead.delete(next.seq);
      applied.push(next);
      this.lastSeq = next.seq;
    }
  }

  private flush(applied: JournalRecord[], backfilled = false): void {
    if (!applied.length) return;
    this.headSeq = Math.max(this.headSeq, this.lastSeq);
    if (
      backfilled ||
      this.catchUpRecords.length > 0 ||
      !this.isActive() ||
      steadyNow() < this.catchUpUntilMs
    ) {
      this.holdForCatchUp(applied);
      return;
    }
    this.options.onEvent({ type: "records", records: applied });
    this.requestEarliestGap();
    this.armResumeGrace();
  }

  /**
   * Gathers a catch-up burst (one record per frame from the server) into one event: it goes out
   * as soon as the replay reaches `ready`'s head, or once records stop coming.
   */
  private holdForCatchUp(applied: JournalRecord[]): void {
    this.catchUpRecords.push(...applied);
    if (
      this.catchUpThroughSeq !== null &&
      this.lastSeq >= this.catchUpThroughSeq &&
      this.ahead.size === 0
    ) {
      // Caught up with what the server had at `ready`: what comes next is live.
      this.catchUpThroughSeq = null;
      this.catchUpUntilMs = 0;
      this.settleCatchUp();
      return;
    }
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      this.settleCatchUp();
    }, CATCH_UP_SETTLE_MS);
  }

  private settleCatchUp(): void {
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    const records = this.catchUpRecords;
    if (!records.length) return;
    this.catchUpRecords = [];
    this.options.onEvent({ type: "records", records, catchUp: true });
    this.armResumeGrace();
  }

  /**
   * Records held back to gather a catch-up burst go out now, ahead of a frame that follows them on
   * the wire. Later records still gather while the catch-up lasts.
   */
  private deliverHeldRecords(): void {
    if (this.catchUpRecords.length) this.settleCatchUp();
  }

  private dropCatchUp(): void {
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.catchUpRecords = [];
  }

  /** The hole before the earliest record still buffered, asked for unless a page is already on its way. */
  private requestEarliestGap(): boolean {
    if (!this.ahead.size) return true;
    return this.requestGap(Math.min(...this.ahead.keys()) - 1);
  }

  private requestGap(throughSeq: number): boolean {
    if (this.gapRequests.size > 0) return true;
    const fromSeq = this.lastSeq + 1;
    const toSeq = Math.min(throughSeq, fromSeq + MAX_RESUME_RECORDS - 1);
    if (toSeq < fromSeq) return true;
    return this.sendGapPages(fromSeq, toSeq);
  }

  /**
   * Asks for `fromSeq`–`toSeq` as up to MAX_PIPELINED_GAP_PAGES pages at once (the server answers
   * each with at most BACKFILL_BATCH_RECORDS); false when not even the first could be asked for.
   * The first page may spend the budget's last token, as a lone page always could; the others leave
   * the reserve that reading older history keeps.
   */
  private sendGapPages(fromSeq: number, toSeq: number): boolean {
    const before = this.lastSeq;
    let sent = 0;
    for (
      let from = fromSeq;
      from <= toSeq && sent < MAX_PIPELINED_GAP_PAGES;
      from += BACKFILL_BATCH_RECORDS
    ) {
      if (!this.budget.take(sent === 0 ? 0 : 4)) break;
      const requestId = this.nextRequestId("g");
      const last = sent === MAX_PIPELINED_GAP_PAGES - 1 ? toSeq : Math.min(toSeq, from + BACKFILL_BATCH_RECORDS - 1);
      if (!this.send({ type: "backfill", requestId, fromSeq: from, toSeq: last })) break;
      this.gapRequests.add(requestId);
      sent += 1;
    }
    if (sent > 0) this.gapBatchFromSeq = before;
    return sent > 0;
  }
}
