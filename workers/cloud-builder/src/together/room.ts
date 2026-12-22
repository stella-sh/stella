import { DurableObject } from "cloudflare:workers";
import {
  TOGETHER_CLOSE,
  TOGETHER_LIMITS,
  TOGETHER_PING,
  TOGETHER_PONG,
  togetherName,
  type TogetherClientMessage,
  type TogetherPerson,
  type TogetherServerMessage,
} from "@stella/contracts/backend/together";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { ownerGateStub } from "../rpc-release.js";

type Link = { slug: string; ownerId: string; ownerGeneration: string };
type Seat = TogetherPerson & { address: string };
type State = { seq: number; values: Record<string, unknown> };
type Written = { seq: number; conflicts?: { key: string; value: unknown }[] };
type Rate = { burst: number; perSecond: number };

const LINK_KEY = "link";
const TICKET_KEY = "ticket:";
const WRITES_KEY = "writes";
const TICKET_MS = 60_000;
const CHECK_MS = 60_000;
const MAX_MISUSES = 20;

class Allowance {
  private left: number;
  private at = Date.now();
  constructor(private readonly rate: Rate) {
    this.left = rate.burst;
  }
  take(cost: number): boolean {
    const now = Date.now();
    this.left = Math.min(this.rate.burst, this.left + ((now - this.at) / 1000) * this.rate.perSecond);
    this.at = now;
    if (this.left < cost) return false;
    this.left -= cost;
    return true;
  }
}

class Ended extends Error {}

/**
 * The people on one App's link. It holds no content of its own: every read and write goes to the owner's store under
 * this link's name, which answers only for that App and only while the link is on.
 */
export class AppRoom extends DurableObject<Cloudflare.Env> {
  #state: State | null = null;
  #work: Promise<unknown> = Promise.resolve();
  #people = new Map<string, Allowance>();
  #misuses = new Map<string, number>();
  #writes = new Allowance(TOGETHER_LIMITS.roomWrites);
  #bytes = new Allowance(TOGETHER_LIMITS.roomBytes);

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(TOGETHER_PING, TOGETHER_PONG));
  }

  async begin(link: Link): Promise<void> {
    await this.ctx.storage.put(LINK_KEY, link);
  }

  async end(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.#state = null;
    for (const socket of this.ctx.getWebSockets()) socket.close(TOGETHER_CLOSE.ended, "ended");
  }

  async reload(): Promise<void> {
    this.#broadcast({ t: "reload" });
  }

  async hostTicket(): Promise<string> {
    const ticket = crypto.randomUUID();
    await this.ctx.storage.put(`${TICKET_KEY}${ticket}`, Date.now() + TICKET_MS);
    return ticket;
  }

  async changed(): Promise<void> {
    if (this.ctx.getWebSockets("guest").length === 0) {
      this.#state = null;
      return;
    }
    await this.#inOrder(() => this.#refresh());
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    const refuse = (code: number, reason: string) => {
      server.accept();
      server.close(code, reason);
      return new Response(null, { status: 101, webSocket: client });
    };
    if (!(await this.ctx.storage.get<Link>(LINK_KEY))) return refuse(TOGETHER_CLOSE.ended, "ended");
    const url = new URL(request.url);
    const host = await this.#takeTicket(url.searchParams.get("host"));
    const address = request.headers.get("x-stella-client") ?? "unknown";
    const seats = this.#seats();
    if (!host) {
      const guests = seats.filter((seat) => !seat.host);
      if (guests.length >= TOGETHER_LIMITS.people || guests.filter((seat) => seat.address === address).length >= TOGETHER_LIMITS.socketsPerAddress) return refuse(TOGETHER_CLOSE.full, "full");
    }
    let state: State;
    try {
      state = host ? { seq: 0, values: {} } : await this.#inOrder(() => this.#load());
    } catch (error) {
      if (!(error instanceof Ended)) throw error;
      await this.end();
      return refuse(TOGETHER_CLOSE.ended, "ended");
    }
    const taken = new Set(this.#seats().filter((seat) => !seat.host).map((seat) => seat.n));
    let n = 1;
    while (taken.has(n)) n += 1;
    const seat: Seat = { id: crypto.randomUUID(), name: host ? null : togetherName(url.searchParams.get("name")), n: host ? 0 : n, host, address };
    this.ctx.acceptWebSocket(server, [host ? "host" : "guest"]);
    server.serializeAttachment(seat);
    this.#send(server, { t: "state", seq: state.seq, values: state.values, you: seat.id, people: this.#persons() });
    this.#people.set(seat.id, new Allowance(TOGETHER_LIMITS.personWrites));
    this.#tellPeople(server);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const seat = socket.deserializeAttachment() as Seat | null;
    if (!seat) return socket.close(TOGETHER_CLOSE.abuse, "unknown");
    const message = typeof raw === "string" && raw.length <= TOGETHER_LIMITS.messageBytes ? parse(raw) : null;
    if (!message) return this.#misused(socket, seat);
    if (!this.#allowanceOf(seat.id).take(1)) {
      if (message.t === "write") this.#send(socket, { t: "refused", id: message.id, message: "Too many changes at once.", retry: true });
      return this.#misused(socket, seat);
    }
    if (message.t === "name") {
      const name = togetherName(message.name);
      if (name === seat.name) return;
      socket.serializeAttachment({ ...seat, name });
      return this.#tellPeople();
    }
    if (seat.host) return this.#misused(socket, seat);
    const reply = await this.#inOrder(() => this.#write(message, (raw as string).length)).catch((error: unknown): TogetherServerMessage | null => {
      if (error instanceof Ended) return null;
      return { t: "refused", id: message.id, message: error instanceof Error ? error.message : "That change wasn't saved.", retry: true };
    });
    if (reply) this.#send(socket, reply);
    else await this.end();
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    this.#left(socket);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.#left(socket);
  }

  override async alarm(): Promise<void> {
    if (this.ctx.getWebSockets().length === 0) return;
    try {
      await this.#inOrder(() => this.#refresh());
      await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    } catch (error) {
      if (!(error instanceof Ended)) throw error;
      await this.end();
    }
  }

  async #write(message: Extract<TogetherClientMessage, { t: "write" }>, size: number): Promise<TogetherServerMessage> {
    const busy: TogetherServerMessage = { t: "refused", id: message.id, message: "Too many changes at once.", retry: true };
    if (!this.#writes.take(1) || !this.#bytes.take(size)) return busy;
    if (!(await this.#countToday())) return { ...busy, message: "This App reached today's limit for changes. It works again tomorrow." };
    const before = this.#state;
    const answer = await this.#owner<Written>("together.write", { clear: message.clear === true, changes: message.changes });
    if (!answer.ok) {
      const { code, message: text } = answer.error;
      return { t: "refused", id: message.id, message: text, retry: code !== "BAD_REQUEST" };
    }
    const { seq, conflicts } = answer.value;
    // Only a write that all landed is known to be the one that made this version.
    if (before && !message.clear && !conflicts && message.changes.length > 0 && seq === before.seq + 1) {
      this.#apply(seq, message.changes.map(({ key, value }) => ({ key, value: value ?? null })));
    } else if (!before || seq !== before.seq) await this.#refresh();
    return { t: "wrote", id: message.id, seq, ...(conflicts ? { conflicts } : {}) };
  }

  #apply(seq: number, changes: { key: string; value: unknown }[]): void {
    const values = { ...this.#state?.values };
    for (const { key, value } of changes) {
      if (value === null || value === undefined) delete values[key];
      else values[key] = value;
    }
    this.#state = { seq, values };
    this.#broadcast({ t: "changes", seq, changes }, "guest");
  }

  async #load(): Promise<State> {
    if (this.#state) return this.#state;
    const answer = await this.#owner<State>("together.read", {});
    if (!answer.ok) throw new Error(answer.error.message);
    return (this.#state = answer.value);
  }

  async #refresh(): Promise<void> {
    const before = this.#state;
    this.#state = null;
    const next = await this.#load();
    if (before && next.seq === before.seq) return;
    if (!before) return this.#broadcastState(next);
    const changes: { key: string; value: unknown }[] = [];
    for (const key of new Set([...Object.keys(before.values), ...Object.keys(next.values)])) {
      const value = next.values[key] ?? null;
      if (JSON.stringify(before.values[key] ?? null) !== JSON.stringify(value)) changes.push({ key, value });
    }
    this.#broadcast({ t: "changes", seq: next.seq, changes }, "guest");
  }

  #broadcastState(state: State): void {
    for (const socket of this.ctx.getWebSockets("guest")) {
      const seat = socket.deserializeAttachment() as Seat | null;
      if (seat) this.#send(socket, { t: "state", ...state, you: seat.id, people: this.#persons() });
    }
  }

  async #owner<T>(name: "together.read" | "together.write", args: Record<string, unknown>): Promise<RpcResponse<T>> {
    const link = await this.ctx.storage.get<Link>(LINK_KEY);
    if (!link) throw new Ended();
    const answer = (await ownerGateStub(this.env.OWNER_GATES, link.ownerId).ownerInternal({
      name,
      args: { ...args, slug: link.slug },
      ownerGeneration: link.ownerGeneration,
    })) as RpcResponse<T>;
    if (!answer.ok && (answer.error.code === "NOT_FOUND" || answer.error.code === "FORBIDDEN" || (answer.error.code === "CONFLICT" && !answer.error.retryable))) throw new Ended();
    return answer;
  }

  async #countToday(): Promise<boolean> {
    const day = Math.floor(Date.now() / 86_400_000);
    const kept = await this.ctx.storage.get<{ day: number; count: number }>(WRITES_KEY);
    const count = kept?.day === day ? kept.count + 1 : 1;
    if (count > TOGETHER_LIMITS.writesPerDay) return false;
    await this.ctx.storage.put(WRITES_KEY, { day, count }, { allowUnconfirmed: true });
    return true;
  }

  async #takeTicket(ticket: string | null): Promise<boolean> {
    if (!ticket || !/^[0-9a-f-]{36}$/u.test(ticket)) return false;
    const now = Date.now();
    const tickets = await this.ctx.storage.list<number>({ prefix: TICKET_KEY });
    const good = (tickets.get(`${TICKET_KEY}${ticket}`) ?? 0) > now;
    const spent = [...tickets].filter(([key, until]) => until <= now || key === `${TICKET_KEY}${ticket}`).map(([key]) => key);
    if (spent.length > 0) await this.ctx.storage.delete(spent.slice(0, 128));
    return good;
  }

  #inOrder<T>(run: () => Promise<T>): Promise<T> {
    const mine = this.#work.then(run);
    this.#work = mine.catch(() => undefined);
    return mine;
  }

  #allowanceOf(id: string): Allowance {
    let allowance = this.#people.get(id);
    if (!allowance) this.#people.set(id, (allowance = new Allowance(TOGETHER_LIMITS.personWrites)));
    return allowance;
  }

  #misused(socket: WebSocket, seat: Seat): void {
    const count = (this.#misuses.get(seat.id) ?? 0) + 1;
    this.#misuses.set(seat.id, count);
    if (count <= MAX_MISUSES) return;
    socket.close(TOGETHER_CLOSE.abuse, "too many");
    this.#left(socket);
  }

  #left(socket: WebSocket): void {
    const seat = socket.deserializeAttachment() as Seat | null;
    if (seat) {
      this.#people.delete(seat.id);
      this.#misuses.delete(seat.id);
    }
    this.#tellPeople(socket);
  }

  #seats(except?: WebSocket): Seat[] {
    return this.ctx.getWebSockets().flatMap((socket) => {
      const seat = socket === except || socket.readyState !== WebSocket.OPEN ? null : (socket.deserializeAttachment() as Seat | null);
      return seat ? [seat] : [];
    });
  }

  /** The owner is one person however many of their devices have the App open. */
  #persons(except?: WebSocket): TogetherPerson[] {
    const seats = this.#seats(except);
    const host = seats.find((seat) => seat.host && seat.name) ?? seats.find((seat) => seat.host);
    return [...(host ? [host] : []), ...seats.filter((seat) => !seat.host)].map(({ id, name, n, host }) => ({ id, name, n, host }));
  }

  #tellPeople(except?: WebSocket): void {
    this.#broadcast({ t: "people", people: this.#persons(except?.readyState === WebSocket.OPEN ? undefined : except) }, undefined, except);
  }

  #broadcast(message: TogetherServerMessage, tag?: "guest" | "host", except?: WebSocket): void {
    const text = JSON.stringify(message);
    for (const socket of tag ? this.ctx.getWebSockets(tag) : this.ctx.getWebSockets()) if (socket !== except) sendText(socket, text);
  }

  #send(socket: WebSocket, message: TogetherServerMessage): void {
    sendText(socket, JSON.stringify(message));
  }
}

const sendText = (socket: WebSocket, text: string): void => {
  try {
    socket.send(text);
  } catch {
    // The socket closed first; its close event tells the others.
  }
};

const parse = (raw: string): TogetherClientMessage | null => {
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!message || typeof message !== "object") return null;
  const { t, id, changes, clear, name } = message as Record<string, unknown>;
  if (t === "name") return typeof name === "string" ? { t, name } : null;
  if (t !== "write" || !Number.isSafeInteger(id) || !Array.isArray(changes)) return null;
  return { t, id: id as number, changes: changes as Extract<TogetherClientMessage, { t: "write" }>["changes"], ...(clear === true ? { clear } : {}) };
};