// Calls in a SocialHub: the state of each channel's call (who is in it, from which device, with
// which SFU session and tracks, who is still being rung), and the proxy to Cloudflare Realtime.
// The hub constructs one HubCalls with a CallHost made of its own helpers; nothing here reaches
// into the hub's tables except through that host.

import {
  SOCIAL_CALL_LIMITS,
  type SocialCall,
  type SocialCallMedia,
  type SocialCallParticipant,
  type SocialCallSignal,
  type SocialCallSignalResult,
  type SocialIceServer,
  type SocialIncomingCall,
} from "@stella/contracts/backend/social-calls";
import type { SocialConversation, SocialPerson, SocialSystemEvent } from "@stella/contracts/backend/social";
import { HubError, type HubIdentity, type HubKind } from "../protocol.js";

const REALTIME = "https://rtc.live.cloudflare.com/v1";
const MEDIA: readonly SocialCallMedia[] = ["mic", "camera", "screen", "screenAudio"];
const DEVICE_PATTERN = /^[A-Za-z0-9_-]{6,40}$/u;
const SESSION_PATTERN = /^[A-Za-z0-9]{16,128}$/u;
const TRACK_PATTERN = /^p_[a-z2-7]{26}\.[A-Za-z0-9_-]{6,40}\.(mic|camera|screen|screenAudio)$/u;
const MID_PATTERN = /^[A-Za-z0-9_-]{1,16}$/u;
const RID_PATTERN = /^[a-z]{1,4}$/u;
const SDP_MAX = 64 * 1024;
const TRACKS_PER_SIGNAL = 64;

export type RealtimeEnv = {
  REALTIME_APP_ID?: string;
  REALTIME_APP_TOKEN?: string;
  REALTIME_TURN_KEY_ID?: string;
  REALTIME_TURN_KEY_TOKEN?: string;
};

/** The server can carry calls: it has the Realtime app (without it every join answers "Calls aren't set up on this server"). */
export const callsConfigured = (env: unknown): boolean => {
  const { REALTIME_APP_ID: app, REALTIME_APP_TOKEN: token } = env as RealtimeEnv;
  return Boolean(app?.trim() && token?.trim());
};

/** What the hub gives its calls. Every method is one of the hub's own helpers. */
export type CallHost = {
  sql: SqlStorage;
  env: RealtimeEnv;
  hubId(): string;
  kind(): HubKind;
  conversationId(channelId: string): string;
  /** Throws (HubError) unless the person is an active member who is in this channel. */
  requireInChannel(personId: string, channelId: string): void;
  /** Ask a peer's own gate; subscription details never travel to the caller. */
  canRing(ownerId: string, personId: string): Promise<boolean>;
  /** Active members who can be in this channel's call, with their gate and whether this channel is open on one of their devices. */
  audience(channelId: string): Array<{ personId: string; ownerId: string; focused: boolean }>;
  person(personId: string): SocialPerson | null;
  /** The conversation's own title (a group's name or a channel's), empty for a direct conversation. */
  title(channelId: string): string;
  /** Appends a system message to the channel and delivers it to the members (all but `hiddenFrom`, who never sees it). */
  appendSystem(channelId: string, event: SocialSystemEvent, now: number, hiddenFrom?: string | null): void;
  /** Wakes the members' gates so their inbox rows pick up the call mark. */
  touch(channelId: string, now: number): void;
  /** Sends one member's gate the call's state (fire and forget). */
  push(ownerId: string, payload: HubCallPush): Promise<void>;
  /** Keeps work going after the request answers (the Durable Object's waitUntil). */
  defer(work: Promise<unknown>): void;
  /** True when this is a direct conversation the other person closed (blocked, or no longer friends). */
  closedTo(personId: string): boolean;
  /** In a direct conversation the other person hid from this one (a one-sided block): who that is. */
  hiddenFrom(personId: string): string | null;
};

/** What a gate receives (internal `social.hubCall`). */
export type HubCallPush = {
  hubId: string;
  conversationId: string;
  personId: string;
  call: SocialCall | null;
  ring: SocialIncomingCall | null;
  /** Increases with every state this hub sends; a gate keeps the newest. */
  rev: number;
};

export type HubCallInput =
  | { op: "join"; identity: HubIdentity; channelId: string; deviceId: string; muted: boolean; ring: boolean; expectedCallId?: string; resume?: boolean }
  | { op: "signal"; personId: string; channelId: string; callId: string; deviceId: string; signal: SocialCallSignal; leg?: "main" | "screen"; sessionId?: string }
  | { op: "screen"; personId: string; channelId: string; callId: string; deviceId: string; open: boolean }
  | {
      op: "update";
      personId: string;
      channelId: string;
      callId: string;
      deviceId: string;
      muted?: boolean;
      deafened?: boolean;
      tracks?: Partial<Record<SocialCallMedia, string | null>>;
      recording?: boolean;
    }
  | { op: "leave"; personId: string; channelId: string; callId: string; deviceId: string }
  | { op: "decline"; personId: string; channelId: string; callId: string }
  | { op: "state"; personId: string; channelId: string };

type CallRow = {
  channel_id: string;
  call_id: string;
  started_at: number;
  started_by: string;
  ring_until: number;
  ringing: string;
  joined_ever: string;
  pushed: string;
  /** A call the other person in a direct conversation must never see (they hid the conversation from its caller). */
  hidden_from: string | null;
};

type PersonRow = {
  channel_id: string;
  person_id: string;
  device_id: string;
  session_id: string | null;
  screen_session_id: string | null;
  joined_at: number;
  seen_at: number;
  muted: number;
  deafened: number;
  tracks: string;
  recording: number | null;
};

export const CALL_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS calls (channel_id TEXT PRIMARY KEY, call_id TEXT NOT NULL, started_at INTEGER NOT NULL, started_by TEXT NOT NULL, ring_until INTEGER NOT NULL DEFAULT 0, ringing TEXT NOT NULL DEFAULT '[]', joined_ever TEXT NOT NULL DEFAULT '[]')",
  "CREATE TABLE IF NOT EXISTS call_people (channel_id TEXT NOT NULL, person_id TEXT NOT NULL, device_id TEXT NOT NULL, session_id TEXT, joined_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, muted INTEGER NOT NULL DEFAULT 0, deafened INTEGER NOT NULL DEFAULT 0, tracks TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (channel_id, person_id))",
];

const fail = (code: HubError["code"], message: string): never => {
  throw new HubError(code, message);
};

const parse = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

const checkSdp = (sdp: unknown): { type: "offer" | "answer"; sdp: string } => {
  const value = sdp as { type?: unknown; sdp?: unknown } | null;
  if (!value || (value.type !== "offer" && value.type !== "answer") || typeof value.sdp !== "string" || value.sdp.length > SDP_MAX) {
    return fail("BAD_REQUEST", "That session description isn't valid.");
  }
  return { type: value.type, sdp: value.sdp };
};

const callKind = (kind: HubKind): SocialCall["kind"] => (kind === "community" ? "channel" : kind === "dm" ? "dm" : "group");

export class HubCalls {
  constructor(private readonly host: CallHost) {
    for (const statement of CALL_SCHEMA) host.sql.exec(statement);
    for (const column of ["ALTER TABLE call_people ADD COLUMN screen_session_id TEXT", "ALTER TABLE calls ADD COLUMN pushed TEXT NOT NULL DEFAULT '{}'", "ALTER TABLE calls ADD COLUMN hidden_from TEXT", "ALTER TABLE call_people ADD COLUMN recording INTEGER NOT NULL DEFAULT 0"]) {
      try {
        host.sql.exec(column);
      } catch {
        // Already there.
      }
    }
  }

  /** Per-hub push order: strictly increasing, and ahead of any earlier instance's (time-based). */
  private rev = 0;
  private nextRev(): number {
    this.rev = Math.max(this.rev + 1, Date.now() * 1000);
    return this.rev;
  }

  /** Joins and screen sessions each make SFU sessions: at most 12 a minute per person. */
  private readonly attempts = new Map<string, number[]>();
  private limit(personId: string): void {
    const now = Date.now();
    const recent = (this.attempts.get(personId) ?? []).filter((at) => at > now - 60_000);
    if (recent.length >= 12) fail("RATE_LIMITED", "Too many call attempts. Wait a minute and try again.");
    recent.push(now);
    this.attempts.set(personId, recent);
    if (this.attempts.size > 500) for (const [id, times] of this.attempts) if (!times.some((at) => at > now - 60_000)) this.attempts.delete(id);
  }

  /** Ends SFU sessions nobody may use any more (left, removed, replaced): closes every track, so nothing keeps flowing to them. */
  private retire(...sessionIds: Array<string | null | undefined>): void {
    const ids = [...new Set(sessionIds.filter((id): id is string => !!id && SESSION_PATTERN.test(id)))];
    if (!ids.length || !this.host.env.REALTIME_APP_ID || !this.host.env.REALTIME_APP_TOKEN) return;
    const { app, token } = this.credentials();
    this.host.defer(
      Promise.all(
        ids.map(async (id) => {
          const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
          const state = (await fetch(`${REALTIME}/apps/${app}/sessions/${id}`, { headers }).then((r) => (r.ok ? r.json() : null)).catch(() => null)) as {
            tracks?: Array<{ mid?: string; status?: string }>;
          } | null;
          const mids = (state?.tracks ?? []).filter((track) => track.mid && track.status !== "inactive").map((track) => ({ mid: track.mid }));
          if (!mids.length) return;
          await fetch(`${REALTIME}/apps/${app}/sessions/${id}/tracks/close`, { method: "PUT", headers, body: JSON.stringify({ tracks: mids, force: true }) }).catch(() => undefined);
        }),
      ).catch(() => undefined),
    );
  }

  /** Takes rows out of their calls and retires their sessions. */
  private remove(rows: PersonRow[]): void {
    for (const row of rows) this.run("DELETE FROM call_people WHERE channel_id = ? AND person_id = ?", row.channel_id, row.person_id);
    this.retire(...rows.flatMap((row) => [row.session_id, row.screen_session_id]));
  }

  private all<T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]): T[] {
    return this.host.sql.exec<T>(query, ...params).toArray();
  }

  private one<T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]): T | null {
    return this.all<T>(query, ...params)[0] ?? null;
  }

  private run(query: string, ...params: SqlStorageValue[]): void {
    this.host.sql.exec(query, ...params);
  }

  private call(channelId: string): CallRow | null {
    return this.one<CallRow>("SELECT * FROM calls WHERE channel_id = ?", channelId);
  }

  private people(channelId: string): PersonRow[] {
    return this.all<PersonRow>("SELECT * FROM call_people WHERE channel_id = ? ORDER BY joined_at, person_id", channelId);
  }

  private row(channelId: string, personId: string): PersonRow | null {
    return this.one<PersonRow>("SELECT * FROM call_people WHERE channel_id = ? AND person_id = ?", channelId, personId);
  }

  async handle(input: HubCallInput): Promise<unknown> {
    switch (input.op) {
      case "join":
        return await this.join(input);
      case "signal":
        return await this.signal(input);
      case "screen":
        return await this.screen(input);
      case "update":
        return await this.update(input);
      case "leave":
        return await this.leave(input);
      case "decline":
        return await this.decline(input);
      case "state":
        this.host.requireInChannel(input.personId, input.channelId);
        return this.render(input.channelId);
    }
  }

  /** The inbox mark for a channel: how many people are in its call and since when. */
  summary(channelId: string, personId?: string): SocialConversation["call"] {
    const call = this.call(channelId);
    if (!call || (personId !== undefined && call.hidden_from === personId)) return null;
    const n = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM call_people WHERE channel_id = ?", channelId)?.n ?? 0;
    return n > 0 ? { callId: call.call_id, participants: n, startedAt: call.started_at } : null;
  }

  /** When the hub's alarm should next look at calls (a ring running out, a device going quiet). */
  nextAt(): number | null {
    const ring = this.one<{ at: number | null }>("SELECT MIN(ring_until) AS at FROM calls WHERE ringing != '[]'")?.at ?? null;
    const seen = this.one<{ at: number | null }>("SELECT MIN(seen_at) AS at FROM call_people")?.at ?? null;
    const stale = seen === null ? null : seen + SOCIAL_CALL_LIMITS.staleMs;
    if (ring === null) return stale;
    if (stale === null) return ring;
    return Math.min(ring, stale);
  }

  async alarm(now: number): Promise<void> {
    const changed = new Map<string, CallRow | null>();
    for (const call of this.all<CallRow>("SELECT * FROM calls WHERE ringing != '[]' AND ring_until <= ?", now)) {
      changed.set(call.channel_id, call);
      this.run("UPDATE calls SET ringing = '[]' WHERE channel_id = ?", call.channel_id);
    }
    const stale = this.all<PersonRow>("SELECT * FROM call_people WHERE seen_at <= ?", now - SOCIAL_CALL_LIMITS.staleMs);
    for (const row of stale) if (!changed.has(row.channel_id)) changed.set(row.channel_id, this.call(row.channel_id));
    this.remove(stale);
    for (const channelId of changed.keys()) await this.settle(channelId, now);
  }

  /** A person left the conversation or channel, was removed, or the channel/hub is gone: out of its calls at once. */
  async drop(personId: string | null, channelId?: string): Promise<void> {
    const now = Date.now();
    const channels = new Set<string>();
    for (const call of this.all<CallRow>("SELECT * FROM calls")) {
      if (channelId !== undefined && call.channel_id !== channelId) continue;
      if (personId === null || this.row(call.channel_id, personId) || parse<string[]>(call.ringing, []).includes(personId)) {
        channels.add(call.channel_id);
      }
    }
    for (const id of channels) {
      const before = this.call(id);
      if (personId === null) {
        this.remove(this.people(id));
        this.run("UPDATE calls SET ringing = '[]' WHERE channel_id = ?", id);
      } else {
        const row = this.row(id, personId);
        if (row) this.remove([row]);
        const ringing = parse<string[]>(before?.ringing ?? "[]", []).filter((ringId) => ringId !== personId);
        this.run("UPDATE calls SET ringing = ? WHERE channel_id = ?", JSON.stringify(ringing), id);
      }
      await this.settle(id, now);
    }
  }

  private async join(input: Extract<HubCallInput, { op: "join" }>) {
    const { identity, channelId } = input;
    if (!DEVICE_PATTERN.test(input.deviceId)) fail("BAD_REQUEST", "That device id isn't valid.");
    const admit = () => {
      this.host.requireInChannel(identity.id, channelId);
      if (this.host.closedTo(identity.id)) fail("FORBIDDEN", "You can only call friends and people on your teams.");
      const others = this.people(channelId).filter((row) => row.person_id !== identity.id);
      if (others.length >= SOCIAL_CALL_LIMITS.participantsMax) {
        fail("CONFLICT", `This call is full (${SOCIAL_CALL_LIMITS.participantsMax} people).`);
      }
    };
    const kind = this.host.kind();
    // Pin a Join to its original call across each await. Older clients omit the ID;
    // a silent DM (or a reconnect) still cannot start a new call or make a missed row.
    const joinOnly = !!input.expectedCallId || input.resume || (kind === "dm" && !input.ring);
    let expected = input.expectedCallId;
    const checkCall = () => {
      if (!joinOnly) return;
      const live = this.call(channelId);
      if (!live || live.hidden_from === identity.id || (expected && live.call_id !== expected)) return fail("NOT_FOUND", "This call has ended.");
      expected = live.call_id;
      if (input.resume) {
        const held = this.row(channelId, identity.id);
        if (held && held.device_id !== input.deviceId) fail("CONFLICT", "You're in this call on another device.");
      }
    };
    admit();
    checkCall();
    this.limit(identity.id);
    // Check the other gates before creating the SFU session. A DM to an
    // unavailable peer produces no ring, timeline entry or media session.
    const eligible = new Set<string>();
    if (kind === "dm" || (kind === "group" && input.ring && !this.call(channelId))) {
      const others = this.host.audience(channelId).filter((member) => member.personId !== identity.id);
      await Promise.all(others.map(async ({ ownerId, personId }) => {
        try {
          if (await this.host.canRing(ownerId, personId)) eligible.add(personId);
        } catch (error) {
          if (kind === "dm") throw error; // A single unreachable member doesn't stop a group call.
        }
      }));
      checkCall();
      if (kind === "dm" && !eligible.size && !this.call(channelId)) {
        throw new HubError("FORBIDDEN", "This person can’t join calls yet.", "calls_peer_unavailable");
      }
    }
    const [sessionId, iceServers] = await Promise.all([this.newSession(), this.iceServers()]);
    // The world may have moved while the SFU answered (a removal, another join filling the call).
    try {
      admit();
      checkCall();
    } catch (error) {
      this.retire(sessionId);
      throw error;
    }
    const now = Date.now();
    let call = this.call(channelId);
    if (call?.hidden_from === identity.id) {
      // They start a call while a call they can't see is ringing them (from someone they hid from): that one ends unanswered first.
      this.remove(this.people(channelId));
      this.run("UPDATE calls SET ringing = '[]' WHERE channel_id = ?", channelId);
      await this.settle(channelId, now);
      call = this.call(channelId);
    }
    if (!call && kind === "dm" && !eligible.size) {
      this.retire(sessionId);
      throw new HubError("FORBIDDEN", "This person can’t join calls yet.", "calls_peer_unavailable");
    }
    const replaced = this.row(channelId, identity.id);
    if (replaced) this.retire(replaced.session_id, replaced.screen_session_id);
    if (!call) {
      const ringing =
        input.ring && kind !== "community"
          ? this.host.audience(channelId).map((member) => member.personId).filter((id) => eligible.has(id))
          : [];
      // Calling someone who hid this conversation from you (a one-sided block): it rings and goes unanswered on
      // your side exactly like any other call, and nothing of it ever reaches them.
      const hiddenFrom = this.host.hiddenFrom(identity.id);
      this.run(
        "INSERT INTO calls (channel_id, call_id, started_at, started_by, ring_until, ringing, joined_ever, hidden_from) VALUES (?, ?, ?, ?, ?, ?, '[]', ?)",
        channelId,
        `c_${crypto.randomUUID().replaceAll("-", "")}`,
        now,
        identity.id,
        ringing.length ? now + SOCIAL_CALL_LIMITS.ringMs : 0,
        JSON.stringify(ringing),
        hiddenFrom,
      );
      if (kind !== "community") this.host.appendSystem(channelId, { event: "call_started", actorId: identity.id }, now, hiddenFrom);
      call = this.call(channelId)!;
    }
    this.run(
      `INSERT INTO call_people (channel_id, person_id, device_id, session_id, joined_at, seen_at, muted, deafened, tracks)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}')
       ON CONFLICT (channel_id, person_id) DO UPDATE SET session_id = excluded.session_id, seen_at = excluded.seen_at,
         muted = excluded.muted, tracks = '{}', screen_session_id = NULL, recording = 0,
         joined_at = CASE WHEN call_people.device_id = excluded.device_id THEN call_people.joined_at ELSE excluded.joined_at END,
         device_id = excluded.device_id`,
      channelId,
      identity.id,
      input.deviceId,
      sessionId,
      now,
      now,
      input.muted ? 1 : 0,
    );
    const ringing = parse<string[]>(call.ringing, []).filter((id) => id !== identity.id);
    // Who ever joined decides "missed" vs "ended"; a team channel's call never posts either, and would only grow it.
    const ever = new Set(parse<string[]>(call.joined_ever, []));
    if (kind !== "community") ever.add(identity.id);
    this.run("UPDATE calls SET ringing = ?, joined_ever = ? WHERE channel_id = ?", JSON.stringify(ringing), JSON.stringify([...ever]), channelId);
    const rev = await this.settle(channelId, now);
    return { call: this.render(channelId)!, rev, sessionId, iceServers };
  }

  private mine(personId: string, channelId: string, callId: string, deviceId: string): PersonRow {
    this.host.requireInChannel(personId, channelId);
    const call = this.call(channelId);
    if (!call || call.call_id !== callId) return fail("NOT_FOUND", "This call has ended.");
    const row = this.row(channelId, personId);
    if (!row) return fail("NOT_FOUND", "You're not in this call.");
    if (row.device_id !== deviceId) return fail("CONFLICT", "You joined this call from another device.");
    return row;
  }

  private async signal(input: Extract<HubCallInput, { op: "signal" }>): Promise<SocialCallSignalResult> {
    const me = this.mine(input.personId, input.channelId, input.callId, input.deviceId);
    const sessionId = (input.leg === "screen" ? me.screen_session_id : me.session_id) ?? fail("CONFLICT", "This device isn't connected to the call.");
    if (input.sessionId && input.sessionId !== sessionId) fail("CONFLICT", "That connection was replaced.");
    this.run("UPDATE call_people SET seen_at = ? WHERE channel_id = ? AND person_id = ?", Date.now(), input.channelId, input.personId);
    const signal = input.signal;
    const prefix = `${input.personId}.${input.deviceId}.`;
    const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value.slice(0, TRACKS_PER_SIGNAL) : []);
    switch (signal?.op) {
      case "publish": {
        const offer = checkSdp(signal.offer);
        const tracks = list(signal.tracks);
        for (const track of tracks) {
          if (!MID_PATTERN.test(String(track.mid)) || !TRACK_PATTERN.test(String(track.trackName)) || !String(track.trackName).startsWith(prefix)) {
            fail("BAD_REQUEST", "You can only publish your own tracks.");
          }
        }
        return this.result(
          await this.realtime("POST", `/sessions/${sessionId}/tracks/new`, {
            sessionDescription: offer,
            tracks: tracks.map((track) => ({ location: "local", mid: track.mid, trackName: track.trackName })),
          }),
        );
      }
      case "subscribe": {
        // Each track on its own: one whose owner just left mustn't fail the others.
        const refused: Array<{ trackName?: string; sessionId?: string; error: string }> = [];
        const tracks = list(signal.tracks).filter((track) => {
          const error = this.pullable(input.personId, input.channelId, track.sessionId, track.trackName);
          const layer = !track.simulcast || RID_PATTERN.test(String(track.simulcast.preferredRid));
          if (!error && layer) return true;
          refused.push({ trackName: String(track.trackName), sessionId: String(track.sessionId), error: error ?? "That layer isn't valid." });
          return false;
        });
        if (!tracks.length) return { tracks: refused };
        const pulled = this.result(
          await this.realtime("POST", `/sessions/${sessionId}/tracks/new`, {
            tracks: tracks.map((track) => ({
              location: "remote",
              sessionId: track.sessionId,
              trackName: track.trackName,
              ...(track.simulcast
                ? { simulcast: { preferredRid: track.simulcast.preferredRid, priorityOrdering: "asciibetical", ridNotAvailable: "asciibetical" } }
                : {}),
            })),
          }),
        );
        return refused.length ? { ...pulled, tracks: [...(pulled.tracks ?? []), ...refused] } : pulled;
      }
      case "renegotiate": {
        const answer = checkSdp(signal.answer);
        return this.result(await this.realtime("PUT", `/sessions/${sessionId}/renegotiate`, { sessionDescription: answer }));
      }
      case "close": {
        const mids = list(signal.mids).map(String);
        if (mids.some((mid) => !MID_PATTERN.test(mid))) fail("BAD_REQUEST", "That track isn't valid.");
        const offer = signal.offer ? checkSdp(signal.offer) : undefined;
        return this.result(
          await this.realtime("PUT", `/sessions/${sessionId}/tracks/close`, {
            tracks: mids.map((mid) => ({ mid })),
            ...(offer ? { sessionDescription: offer } : {}),
            force: !offer,
          }),
        );
      }
      case "update": {
        const tracks = list(signal.tracks);
        for (const track of tracks) {
          if (!MID_PATTERN.test(String(track.mid)) || !RID_PATTERN.test(String(track.simulcast?.preferredRid))) fail("BAD_REQUEST", "That layer change isn't valid.");
          const error = this.pullable(input.personId, input.channelId, track.sessionId, track.trackName);
          if (error) fail("NOT_FOUND", error);
        }
        return this.result(
          await this.realtime("PUT", `/sessions/${sessionId}/tracks/update`, {
            tracks: tracks.map((track) => ({
              location: "remote",
              mid: track.mid,
              sessionId: track.sessionId,
              trackName: track.trackName,
              simulcast: { preferredRid: track.simulcast.preferredRid, priorityOrdering: "asciibetical", ridNotAvailable: "asciibetical" },
            })),
          }),
        );
      }
      default:
        return fail("BAD_REQUEST", "Unknown call signal.");
    }
  }

  /** Why this person may not pull that track (null: they may): it must be another participant's own, on their current session. */
  private pullable(personId: string, channelId: string, sessionId: unknown, trackName: unknown): string | null {
    const name = String(trackName);
    if (!TRACK_PATTERN.test(name)) return "That track isn't valid.";
    const owner = this.one<PersonRow>(
      "SELECT * FROM call_people WHERE channel_id = ? AND (session_id = ? OR screen_session_id = ?)",
      channelId,
      String(sessionId),
      String(sessionId),
    );
    if (!owner) return "That track isn't in this call.";
    if (owner.person_id === personId) return "That's your own track.";
    if (!name.startsWith(`${owner.person_id}.${owner.device_id}.`)) return "That track isn't theirs.";
    return null;
  }

  private async screen(input: Extract<HubCallInput, { op: "screen" }>): Promise<{ sessionId: string | null; iceServers: SocialIceServer[] }> {
    const held = this.mine(input.personId, input.channelId, input.callId, input.deviceId);
    if (!input.open) {
      this.run("UPDATE call_people SET screen_session_id = NULL, recording = 0 WHERE channel_id = ? AND person_id = ?", input.channelId, input.personId);
      this.retire(held.screen_session_id);
      await this.settle(input.channelId, Date.now(), false);
      return { sessionId: null, iceServers: [] };
    }
    this.limit(input.personId);
    const [sessionId, iceServers] = await Promise.all([this.newSession(), this.iceServers()]);
    const now = this.row(input.channelId, input.personId);
    if (!now || now.device_id !== input.deviceId || now.session_id !== held.session_id) {
      this.retire(sessionId);
      return fail("NOT_FOUND", "You're not in this call.");
    }
    this.run("UPDATE call_people SET screen_session_id = ?, seen_at = ? WHERE channel_id = ? AND person_id = ?", sessionId, Date.now(), input.channelId, input.personId);
    this.retire(now.screen_session_id);
    await this.settle(input.channelId, Date.now(), false);
    return { sessionId, iceServers };
  }

  private async update(input: Extract<HubCallInput, { op: "update" }>): Promise<{ inCall: boolean }> {
    if (!this.row(input.channelId, input.personId)) this.host.requireInChannel(input.personId, input.channelId);
    const call = this.call(input.channelId);
    const row = this.row(input.channelId, input.personId);
    if (!call || call.call_id !== input.callId || !row || row.device_id !== input.deviceId) return { inCall: false };
    const now = Date.now();
    try {
      this.host.requireInChannel(input.personId, input.channelId);
    } catch {
      // No longer in the conversation or channel (a removal the hub didn't drop them for): out of the call.
      this.remove([row]);
      await this.settle(input.channelId, now);
      return { inCall: false };
    }
    const tracks = parse<Partial<Record<SocialCallMedia, string>>>(row.tracks, {});
    let changed = false;
    if (input.tracks) {
      const prefix = `${input.personId}.${input.deviceId}.`;
      for (const media of MEDIA) {
        if (!(media in input.tracks)) continue;
        const name = input.tracks[media];
        if (name === null || name === undefined) {
          if (tracks[media] !== undefined) {
            delete tracks[media];
            changed = true;
          }
        } else if (TRACK_PATTERN.test(name) && name === `${prefix}${media}` && tracks[media] !== name) {
          tracks[media] = name;
          changed = true;
        }
      }
    }
    const muted = input.muted === undefined ? row.muted : input.muted ? 1 : 0;
    const deafened = input.deafened === undefined ? row.deafened : input.deafened ? 1 : 0;
    // A recording is of the person's own share, so it can't outlast that share.
    const wanted = input.recording === undefined ? (row.recording ?? 0) : input.recording ? 1 : 0;
    const recording = wanted === 1 && tracks.screen !== undefined ? 1 : 0;
    if (muted !== row.muted || deafened !== row.deafened || recording !== (row.recording ?? 0)) changed = true;
    this.run(
      "UPDATE call_people SET seen_at = ?, muted = ?, deafened = ?, tracks = ?, recording = ? WHERE channel_id = ? AND person_id = ?",
      now,
      muted,
      deafened,
      JSON.stringify(tracks),
      recording,
      input.channelId,
      input.personId,
    );
    if (changed) await this.settle(input.channelId, now, false);
    return { inCall: true };
  }

  private async leave(input: Extract<HubCallInput, { op: "leave" }>): Promise<{ ok: true }> {
    const call = this.call(input.channelId);
    const row = this.row(input.channelId, input.personId);
    // Someone with no place in this call and no place in the conversation: answer like any outsider.
    if (!row) this.host.requireInChannel(input.personId, input.channelId);
    if (call && call.call_id === input.callId && row && row.device_id === input.deviceId) {
      this.remove([row]);
      await this.settle(input.channelId, Date.now());
    }
    return { ok: true };
  }

  private async decline(input: Extract<HubCallInput, { op: "decline" }>): Promise<{ ok: true }> {
    this.host.requireInChannel(input.personId, input.channelId);
    const call = this.call(input.channelId);
    if (call && call.call_id === input.callId) {
      const ringing = parse<string[]>(call.ringing, []);
      if (ringing.includes(input.personId)) {
        this.run("UPDATE calls SET ringing = ? WHERE channel_id = ?", JSON.stringify(ringing.filter((id) => id !== input.personId)), input.channelId);
        await this.settle(input.channelId, Date.now(), false);
      }
    }
    return { ok: true };
  }

  /**
   * After any change: end a call nobody is in (with its system message), end a direct call nobody
   * answered once its ring is over, mark the inbox rows, and tell the gates. Returns the push's rev.
   */
  private async settle(channelId: string, now: number, membership = true): Promise<number> {
    let call = this.call(channelId);
    if (call && this.host.kind() === "dm" && parse<string[]>(call.ringing, []).length === 0) {
      // The caller alone after the other declined or the ring ran out: hang up for them.
      const rows = this.people(channelId);
      const answered = parse<string[]>(call.joined_ever, []).some((id) => id !== call!.started_by);
      if (!answered && rows.length > 0 && rows.every((row) => row.person_id === call!.started_by)) this.remove(rows);
    }
    const pushed = call ? parse<Record<string, string>>(call.pushed, {}) : {};
    const hiddenFrom = call?.hidden_from ?? null;
    if (call && this.people(channelId).length === 0) {
      this.run("DELETE FROM calls WHERE channel_id = ?", channelId);
      if (this.host.kind() !== "community") {
        const answered = parse<string[]>(call.joined_ever, []).some((id) => id !== call!.started_by);
        this.host.appendSystem(channelId, { event: "call_ended", durationMs: answered ? Math.max(1, now - call.started_at) : 0, startedBy: call.started_by }, now, call.hidden_from);
      } else this.host.touch(channelId, now);
      call = null;
    } else if (membership) this.host.touch(channelId, now);
    return this.fan(channelId, pushed, hiddenFrom);
  }

  private render(channelId: string): SocialCall | null {
    const call = this.call(channelId);
    if (!call) return null;
    const rows = this.people(channelId);
    const participants: SocialCallParticipant[] = rows.map((row) => ({
      personId: row.person_id,
      deviceId: row.device_id,
      joinedAt: row.joined_at,
      muted: row.muted === 1,
      deafened: row.deafened === 1,
      sessionId: row.session_id,
      screenSessionId: row.screen_session_id ?? null,
      tracks: parse(row.tracks, {}),
      ...(row.recording === 1 ? { recording: true } : {}),
    }));
    const ringing = parse<string[]>(call.ringing, []);
    const people: Record<string, SocialPerson> = {};
    for (const id of new Set([call.started_by, ...rows.map((row) => row.person_id), ...ringing])) {
      const person = this.host.person(id);
      if (person) people[id] = person;
    }
    return {
      conversationId: this.host.conversationId(channelId),
      callId: call.call_id,
      kind: callKind(this.host.kind()),
      startedAt: call.started_at,
      startedBy: call.started_by,
      participants,
      ringing,
      people,
    };
  }

  /**
   * Sends the call's state to the gates that should hold it, and a final "no call" to the ones that
   * held it before and no longer should (left a team channel's call, removed, or the call ended).
   * The pushes go out after the request answers; their rev keeps a late one from undoing a newer one.
   */
  private fan(channelId: string, pushedBefore: Record<string, string>, hiddenFrom: string | null = null): number {
    const call = this.render(channelId);
    const row = this.call(channelId);
    const rev = this.nextRev();
    const hubId = this.host.hubId();
    const conversationId = this.host.conversationId(channelId);
    const kind = this.host.kind();
    const inCall = new Set(call?.participants.map((p) => p.personId) ?? []);
    const ringing = new Set(call?.ringing ?? []);
    const from = row ? this.host.person(row.started_by) : null;
    const title = this.host.title(channelId);
    // A direct or group call goes to every member. A team channel's call goes to who is in it and who
    // has the channel open; everyone else sees the count on their inbox row through delivery.
    const targets = call
      ? this.host
          .audience(channelId)
          .filter((member) => member.personId !== hiddenFrom && (kind !== "community" || member.focused || inCall.has(member.personId)))
      : [];
    const pushes: Array<Promise<void>> = [];
    const now: Record<string, string> = {};
    for (const member of targets) {
      now[member.personId] = member.ownerId;
      const ring: SocialIncomingCall | null =
        call && row && from && kind !== "community" && ringing.has(member.personId) && !inCall.has(member.personId)
          ? {
              conversationId,
              callId: call.callId,
              kind: kind === "dm" ? "dm" : "group",
              title: kind === "dm" ? from.name : title || from.name,
              from,
              participants: call.participants.length,
              at: row.started_at,
              until: row.ring_until,
            }
          : null;
      pushes.push(this.host.push(member.ownerId, { hubId, conversationId, personId: member.personId, call, ring, rev }));
    }
    // An ended call: everyone who could have it (members of a direct or group conversation, or the channel's audience) hears it ended.
    const ended = call ? [] : this.host.audience(channelId).filter((member) => member.personId !== hiddenFrom && (kind !== "community" || member.focused));
    for (const member of ended) pushedBefore[member.personId] ??= member.ownerId;
    for (const [personId, ownerId] of Object.entries(pushedBefore)) {
      if (personId in now) continue;
      pushes.push(this.host.push(ownerId, { hubId, conversationId, personId, call: null, ring: null, rev }));
    }
    if (row) this.run("UPDATE calls SET pushed = ? WHERE channel_id = ?", JSON.stringify(now), channelId);
    this.host.defer(Promise.all(pushes.map((push) => push.catch(() => undefined))));
    return rev;
  }

  private credentials(): { app: string; token: string } {
    const { REALTIME_APP_ID: app, REALTIME_APP_TOKEN: token } = this.host.env;
    if (!app || !token) return fail("UNAVAILABLE", "Calls aren't set up on this server.");
    return { app, token };
  }

  private async realtime(method: "POST" | "PUT", path: string, body: unknown): Promise<Record<string, unknown>> {
    const { app, token } = this.credentials();
    const response = await fetch(`${REALTIME}/apps/${app}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || !json || json.errorCode) {
      console.error(
        JSON.stringify({
          event: "social_call_realtime_failed",
          status: response.status,
        }),
      );
      return fail("UNAVAILABLE", "The call service didn't answer. Try again.");
    }
    return json;
  }

  private result(out: Record<string, unknown>): SocialCallSignalResult {
    const sdp = out.sessionDescription as { type?: string; sdp?: string } | undefined;
    const tracks = Array.isArray(out.tracks)
      ? (out.tracks as Array<Record<string, unknown>>).map((track) => ({
          ...(typeof track.mid === "string" ? { mid: track.mid } : {}),
          ...(typeof track.trackName === "string" ? { trackName: track.trackName } : {}),
          ...(typeof track.sessionId === "string" ? { sessionId: track.sessionId } : {}),
          ...(track.errorCode ? { error: "That track is unavailable." } : {}),
        }))
      : undefined;
    return {
      ...(sdp && (sdp.type === "offer" || sdp.type === "answer") && typeof sdp.sdp === "string" ? { sdp: { type: sdp.type, sdp: sdp.sdp } } : {}),
      ...(out.requiresImmediateRenegotiation === true ? { requiresImmediateRenegotiation: true } : {}),
      ...(tracks ? { tracks } : {}),
    };
  }

  private async newSession(): Promise<string> {
    const { app, token } = this.credentials();
    const response = await fetch(`${REALTIME}/apps/${app}/sessions/new`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const json = (await response.json().catch(() => null)) as { sessionId?: unknown } | null;
    const id = typeof json?.sessionId === "string" ? json.sessionId : "";
    if (!response.ok || !SESSION_PATTERN.test(id)) {
      console.error(JSON.stringify({ event: "social_call_session_failed", status: response.status }));
      return fail("UNAVAILABLE", "The call service didn't answer. Try again.");
    }
    return id;
  }

  private async iceServers(): Promise<SocialIceServer[]> {
    const { REALTIME_TURN_KEY_ID: key, REALTIME_TURN_KEY_TOKEN: token } = this.host.env;
    const stun: SocialIceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
    if (!key || !token) return stun;
    try {
      const response = await fetch(`${REALTIME}/turn/keys/${key}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl: SOCIAL_CALL_LIMITS.iceTtlSeconds }),
      });
      const json = (await response.json().catch(() => null)) as { iceServers?: Array<{ urls?: unknown; username?: unknown; credential?: unknown }> } | null;
      if (!response.ok || !json || !Array.isArray(json.iceServers)) return stun;
      return json.iceServers.map((server) => ({
        // Browsers refuse port 53; Realtime lists it for native clients.
        urls: (Array.isArray(server.urls) ? server.urls : [server.urls]).map(String).filter((url) => !/:53(\?|$)/u.test(url)),
        ...(typeof server.username === "string" ? { username: server.username } : {}),
        ...(typeof server.credential === "string" ? { credential: server.credential } : {}),
      }));
    } catch {
      return stun;
    }
  }
}