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
import type { SocialPerson, SocialSystemEvent } from "@stella/contracts/backend/social";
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

/** What the hub gives its calls. Every method is one of the hub's own helpers. */
export type CallHost = {
  sql: SqlStorage;
  env: RealtimeEnv;
  hubId(): string;
  kind(): HubKind;
  conversationId(channelId: string): string;
  /** Throws (HubError) unless the person is an active member who is in this channel. */
  requireInChannel(personId: string, channelId: string): void;
  /** Active members who can be in this channel's call, with their gate and whether this channel is open on one of their devices. */
  audience(channelId: string): Array<{ personId: string; ownerId: string; focused: boolean }>;
  person(personId: string): SocialPerson | null;
  /** The conversation's own title (a group's name or a channel's), empty for a direct conversation. */
  title(channelId: string): string;
  /** Appends a system message to the channel and delivers it to the members. */
  appendSystem(channelId: string, event: SocialSystemEvent, now: number): void;
  /** Wakes the members' gates so their inbox rows pick up the call mark. */
  touch(channelId: string, now: number): void;
  /** Sends one member's gate the call's state (fire and forget). */
  push(ownerId: string, payload: HubCallPush): Promise<void>;
};

/** What a gate receives (internal `social.hubCall`). */
export type HubCallPush = {
  hubId: string;
  conversationId: string;
  personId: string;
  call: SocialCall | null;
  ring: SocialIncomingCall | null;
};

export type HubCallInput =
  | { op: "join"; identity: HubIdentity; channelId: string; deviceId: string; muted: boolean; ring: boolean }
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
    try {
      host.sql.exec("ALTER TABLE call_people ADD COLUMN screen_session_id TEXT");
    } catch {
      // Already there.
    }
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
  summary(channelId: string): { participants: number; startedAt: number } | null {
    const call = this.call(channelId);
    if (!call) return null;
    const n = this.one<{ n: number }>("SELECT COUNT(*) AS n FROM call_people WHERE channel_id = ?", channelId)?.n ?? 0;
    return n > 0 ? { participants: n, startedAt: call.started_at } : null;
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
    for (const row of this.all<PersonRow>("SELECT * FROM call_people WHERE seen_at <= ?", now - SOCIAL_CALL_LIMITS.staleMs)) {
      if (!changed.has(row.channel_id)) changed.set(row.channel_id, this.call(row.channel_id));
      this.run("DELETE FROM call_people WHERE channel_id = ? AND person_id = ?", row.channel_id, row.person_id);
    }
    for (const [channelId, before] of changed) await this.settle(channelId, now, before);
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
        this.run("DELETE FROM call_people WHERE channel_id = ?", id);
        this.run("UPDATE calls SET ringing = '[]' WHERE channel_id = ?", id);
      } else {
        this.run("DELETE FROM call_people WHERE channel_id = ? AND person_id = ?", id, personId);
        const ringing = parse<string[]>(before?.ringing ?? "[]", []).filter((ringId) => ringId !== personId);
        this.run("UPDATE calls SET ringing = ? WHERE channel_id = ?", JSON.stringify(ringing), id);
      }
      await this.settle(id, now, before);
    }
  }

  private async join(input: Extract<HubCallInput, { op: "join" }>) {
    const { identity, channelId } = input;
    if (!DEVICE_PATTERN.test(input.deviceId)) fail("BAD_REQUEST", "That device id isn't valid.");
    this.host.requireInChannel(identity.id, channelId);
    const others = this.people(channelId).filter((row) => row.person_id !== identity.id);
    if (others.length >= SOCIAL_CALL_LIMITS.participantsMax) {
      fail("CONFLICT", `This call is full (${SOCIAL_CALL_LIMITS.participantsMax} people).`);
    }
    const [sessionId, iceServers] = await Promise.all([this.newSession(), this.iceServers()]);
    const now = Date.now();
    const kind = this.host.kind();
    let before = this.call(channelId);
    let call = before;
    if (!call) {
      const ringing =
        input.ring && kind !== "community"
          ? this.host.audience(channelId).map((member) => member.personId).filter((id) => id !== identity.id)
          : [];
      this.run(
        "INSERT INTO calls (channel_id, call_id, started_at, started_by, ring_until, ringing, joined_ever) VALUES (?, ?, ?, ?, ?, ?, '[]')",
        channelId,
        `c_${crypto.randomUUID().replaceAll("-", "")}`,
        now,
        identity.id,
        ringing.length ? now + SOCIAL_CALL_LIMITS.ringMs : 0,
        JSON.stringify(ringing),
      );
      if (kind !== "community") this.host.appendSystem(channelId, { event: "call_started", actorId: identity.id }, now);
      call = this.call(channelId)!;
      before = null;
    }
    this.run(
      `INSERT INTO call_people (channel_id, person_id, device_id, session_id, joined_at, seen_at, muted, deafened, tracks)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}')
       ON CONFLICT (channel_id, person_id) DO UPDATE SET session_id = excluded.session_id, seen_at = excluded.seen_at,
         muted = excluded.muted, tracks = '{}', screen_session_id = NULL,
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
    const ever = new Set(parse<string[]>(call.joined_ever, []));
    ever.add(identity.id);
    this.run("UPDATE calls SET ringing = ?, joined_ever = ? WHERE channel_id = ?", JSON.stringify(ringing), JSON.stringify([...ever]), channelId);
    await this.settle(channelId, now, before ?? null);
    return { call: this.render(channelId)!, sessionId, iceServers };
  }

  private mine(personId: string, channelId: string, callId: string, deviceId: string): PersonRow {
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
        const sessions = new Map<string | null, PersonRow>();
        for (const row of this.people(input.channelId)) {
          sessions.set(row.session_id, row);
          if (row.screen_session_id) sessions.set(row.screen_session_id, row);
        }
        const tracks = list(signal.tracks);
        for (const track of tracks) {
          const owner = sessions.get(String(track.sessionId));
          if (!owner || owner.person_id === input.personId || !TRACK_PATTERN.test(String(track.trackName))) {
            fail("BAD_REQUEST", "That track isn't in this call.");
          }
          if (track.simulcast && !RID_PATTERN.test(String(track.simulcast.preferredRid))) fail("BAD_REQUEST", "That layer isn't valid.");
        }
        return this.result(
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
          if (!MID_PATTERN.test(String(track.mid)) || !TRACK_PATTERN.test(String(track.trackName)) || !RID_PATTERN.test(String(track.simulcast?.preferredRid))) {
            fail("BAD_REQUEST", "That layer change isn't valid.");
          }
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

  private async screen(input: Extract<HubCallInput, { op: "screen" }>): Promise<{ sessionId: string | null; iceServers: SocialIceServer[] }> {
    this.mine(input.personId, input.channelId, input.callId, input.deviceId);
    if (!input.open) {
      this.run("UPDATE call_people SET screen_session_id = NULL WHERE channel_id = ? AND person_id = ?", input.channelId, input.personId);
      await this.settle(input.channelId, Date.now(), this.call(input.channelId), false);
      return { sessionId: null, iceServers: [] };
    }
    const [sessionId, iceServers] = await Promise.all([this.newSession(), this.iceServers()]);
    this.run("UPDATE call_people SET screen_session_id = ?, seen_at = ? WHERE channel_id = ? AND person_id = ?", sessionId, Date.now(), input.channelId, input.personId);
    await this.settle(input.channelId, Date.now(), this.call(input.channelId), false);
    return { sessionId, iceServers };
  }

  private async update(input: Extract<HubCallInput, { op: "update" }>): Promise<{ inCall: boolean }> {
    const call = this.call(input.channelId);
    const row = this.row(input.channelId, input.personId);
    if (!call || call.call_id !== input.callId || !row || row.device_id !== input.deviceId) return { inCall: false };
    const now = Date.now();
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
    if (muted !== row.muted || deafened !== row.deafened) changed = true;
    this.run(
      "UPDATE call_people SET seen_at = ?, muted = ?, deafened = ?, tracks = ? WHERE channel_id = ? AND person_id = ?",
      now,
      muted,
      deafened,
      JSON.stringify(tracks),
      input.channelId,
      input.personId,
    );
    if (changed) await this.settle(input.channelId, now, call, false);
    return { inCall: true };
  }

  private async leave(input: Extract<HubCallInput, { op: "leave" }>): Promise<{ ok: true }> {
    const call = this.call(input.channelId);
    const row = this.row(input.channelId, input.personId);
    if (call && call.call_id === input.callId && row && row.device_id === input.deviceId) {
      this.run("DELETE FROM call_people WHERE channel_id = ? AND person_id = ?", input.channelId, input.personId);
      // The last person hung up (the caller before anyone answered included): stop ringing.
      if (this.people(input.channelId).length === 0) this.run("UPDATE calls SET ringing = '[]' WHERE channel_id = ?", input.channelId);
      await this.settle(input.channelId, Date.now(), call);
    }
    return { ok: true };
  }

  private async decline(input: Extract<HubCallInput, { op: "decline" }>): Promise<{ ok: true }> {
    const call = this.call(input.channelId);
    if (call && call.call_id === input.callId) {
      const ringing = parse<string[]>(call.ringing, []);
      if (ringing.includes(input.personId)) {
        this.run("UPDATE calls SET ringing = ? WHERE channel_id = ?", JSON.stringify(ringing.filter((id) => id !== input.personId)), input.channelId);
        await this.settle(input.channelId, Date.now(), call, false);
      }
    }
    return { ok: true };
  }

  /** After any change: end an empty call (with its system message), mark the inbox rows, and tell the gates. */
  private async settle(channelId: string, now: number, before: CallRow | null, membership = true): Promise<void> {
    const call = this.call(channelId);
    if (call && this.people(channelId).length === 0 && parse<string[]>(call.ringing, []).length === 0) {
      this.run("DELETE FROM calls WHERE channel_id = ?", channelId);
      if (this.host.kind() !== "community") {
        const answered = parse<string[]>(call.joined_ever, []).some((id) => id !== call.started_by);
        this.host.appendSystem(channelId, { event: "call_ended", durationMs: answered ? Math.max(1, now - call.started_at) : 0 }, now);
      } else this.host.touch(channelId, now);
    } else if (membership) this.host.touch(channelId, now);
    await this.fan(channelId, before);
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

  private async fan(channelId: string, before: CallRow | null): Promise<void> {
    const call = this.render(channelId);
    const row = this.call(channelId);
    const hubId = this.host.hubId();
    const conversationId = this.host.conversationId(channelId);
    const kind = this.host.kind();
    const inCall = new Set(call?.participants.map((p) => p.personId) ?? []);
    const ringing = new Set(call?.ringing ?? []);
    const wasIn = new Set<string>();
    if (before) for (const id of parse<string[]>(before.joined_ever, [])) wasIn.add(id);
    const from = row ? this.host.person(row.started_by) : null;
    const title = this.host.title(channelId);
    // A direct or group call goes to every member. A channel's call goes to who is in it, who has the
    // channel open and who was in it; everyone else sees the count on their inbox row through delivery.
    const targets = this.host
      .audience(channelId)
      .filter((member) => kind !== "community" || member.focused || inCall.has(member.personId) || wasIn.has(member.personId));
    await Promise.all(
      targets.map((member) => {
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
        return this.host.push(member.ownerId, { hubId, conversationId, personId: member.personId, call, ring }).catch(() => undefined);
      }),
    );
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
          path: path.replace(/[A-Za-z0-9]{32,}/gu, ":id"),
          status: response.status,
          error: json?.errorCode,
          description: json?.errorDescription,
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
          ...(typeof track.errorCode === "string" ? { error: String(track.errorDescription ?? track.errorCode) } : {}),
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