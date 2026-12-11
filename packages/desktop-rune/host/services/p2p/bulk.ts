// `stella/bulk/1` on this device: a file of a paired computer read as raw bytes over connections of
// their own (crate stella-p2p, src/bulk.rs), instead of 512 KiB base64 chunks through `request`.
// The computer still decides what this device may read: `file.open` (the same checks as
// `file.read`) answers with a ticket for exactly that file, at that version. A copy then lands in a
// file straight from the engine (`bulk.fetch`); a stream (a Drive URL's response) comes in order
// over its own loopback socket to the engine, never through JSON or the UI.
//
// Anything short of that (a computer or engine from before it, a relayed link, a ticket refused)
// answers null here, and the caller keeps its chunked reads; a stream that breaks off part way
// resumes on the chunked reads from the byte it reached. None of that happens quietly: each
// reason is logged once (`bulkMissed`), and again only after bulk worked in between.

import { connect } from "node:net";
import { peerTag, type P2pComputer } from "@stella/contracts/p2p";
import { engineTransport, fastCredentials } from "./link";

export type BulkTicket = { ticket: string; size: number; mimeType?: string; version?: string };
export type BulkTarget = { path: string } | { drive: string; version: string };

const FRAME_MAX = 64 * 1024;

export type BulkUse = "Drive read" | "copy";
/** Why a read didn't go over bulk: `code` is the kind (what a log is deduplicated on), `detail` the specifics. */
export type BulkMiss = { code: string; detail: string };

export const isBulkMiss = (value: unknown): value is BulkMiss =>
  typeof value === "object" && value !== null && "code" in value && "detail" in value;

/** The kinds of reason logged per computer and use, until a read goes whole over bulk again. */
const missed = new Map<string, Set<string>>();

/**
 * Logs, once per kind of reason, that `use` from `computerId` goes by chunked reads instead of
 * `stella/bulk/1`: called where the chunked reads take over, never for an attempt that bulk then
 * made good some other way.
 */
export const bulkMissed = (computerId: string, use: BulkUse, miss: BulkMiss) => {
  const key = `${computerId}\0${use}`;
  let codes = missed.get(key);
  if (codes?.has(miss.code)) return;
  if (!codes) {
    codes = new Set();
    missed.set(key, codes);
    if (missed.size > 128) missed.delete(missed.keys().next().value!);
  }
  codes.add(miss.code);
  console.warn(`[p2p] ${use}s from computer ${peerTag(computerId)} fall back to chunked reads, not stella/bulk/1: ${miss.detail}`);
};

/** A read of `use` from `computerId` went whole over bulk: a later fallback logs its reason again. */
export const bulkCarried = (computerId: string, use: BulkUse) => {
  if (missed.delete(`${computerId}\0${use}`)) console.warn(`[p2p] ${use}s from computer ${peerTag(computerId)} are back on stella/bulk/1`);
};

/**
 * Why bulk can't carry reads from `computer` over its link right now; null when it can. Bulk only
 * carries direct links: over a relay the relay is the bottleneck, and chunked reads stay.
 */
export const bulkLinkReason = (computer: P2pComputer | undefined): BulkMiss | null => {
  if (!computer) return { code: "unpaired", detail: "that computer isn't paired" };
  if (computer.link.state !== "online") return { code: "offline", detail: `the link is ${computer.link.state}` };
  if (computer.update) return { code: "update", detail: "one side needs an update first" };
  if (computer.link.path?.kind !== "direct") return { code: "relayed", detail: `the link is ${computer.link.path?.kind ?? "not direct"} (bulk is direct-only)` };
  return null;
};

/** Computers that refused `file.open` (from before it), and when: asked again only after a while. */
const refused = new Map<string, number>();
const REFUSED_FOR_MS = 60_000;

/** A ticket for `target` on `computerId`, or why either side can't read it this way. */
export const openBulk = async (computerId: string, target: BulkTarget): Promise<BulkTicket | BulkMiss> => {
  const at = refused.get(computerId);
  if (at !== undefined && Date.now() - at < REFUSED_FOR_MS) {
    return { code: "old-peer", detail: "that computer's Stella predates stella/bulk/1 (no file.open)" };
  }
  try {
    const ticket = await engineTransport.command<BulkTicket>("request", {
      id: computerId,
      body: { m: "file.open", ...target },
      timeoutMs: 15_000,
    });
    if (!ticket || typeof ticket.ticket !== "string" || !/^[0-9a-f]{32}$/.test(ticket.ticket) || !Number.isSafeInteger(ticket.size) || ticket.size < 0) {
      return { code: "bad-ticket", detail: "the computer answered file.open without a usable ticket" };
    }
    // A Drive read is pinned to one version: a ticket for any other is no use.
    if ("drive" in target && ticket.version !== target.version) {
      return { code: "version", detail: "the file changed version on the computer" };
    }
    return ticket;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A computer from before `file.open` answers the method as unknown; a refused file is just that file.
    if (/unknown|isn't a request|not supported|newer/i.test(message)) {
      refused.set(computerId, Date.now());
      if (refused.size > 64) refused.delete(refused.keys().next().value!);
      return { code: "old-peer", detail: `that computer's Stella predates stella/bulk/1 (${message})` };
    }
    return { code: "open-failed", detail: `file.open failed (${message})` };
  }
};

/** The ticket's whole file into `dest` (created by the engine, owner-only). Throws when it didn't arrive whole. */
export const bulkToFile = async (computerId: string, ticket: BulkTicket, dest: string): Promise<void> => {
  const done = await engineTransport.command<{ bytes: number; size: number }>("bulk.fetch", {
    id: computerId,
    ticket: ticket.ticket,
    size: ticket.size,
    dest,
  });
  if (done.size !== ticket.size || done.bytes !== ticket.size) throw new Error("That file changed on the computer while it was being read.");
};

export type BulkReadStream = { chunks: AsyncIterable<Uint8Array>; received: () => number; close: () => void };

/**
 * `[start, end]` of the ticket's file, in order: chunks as they arrive, or why the engine won't
 * read it this way (before any byte). Throws part way when the read broke off (logged: the chunked
 * reads take over there): `received()` says how many bytes came whole before that.
 */
export const bulkStream = async (computerId: string, ticket: BulkTicket, start: number, end: number): Promise<BulkReadStream | BulkMiss> => {
  const creds = fastCredentials();
  if ("reason" in creds) return { code: "no-socket", detail: creds.reason };
  const length = end + 1 - start;
  const socket = connect({ host: "127.0.0.1", port: creds.port });
  socket.setNoDelay(true);
  const auth = Buffer.from(JSON.stringify({ token: creds.token, bulk: { id: computerId, ticket: ticket.ticket, offset: start, length } }));
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(auth.length, 0);
  socket.write(Buffer.concat([head, auth]));
  const iterator = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  // The engine's answer: one length-prefixed JSON frame.
  let pending: Buffer = Buffer.alloc(0);
  try {
    while (pending.length < 4 || pending.length < 4 + pending.readUInt32BE(0)) {
      if (pending.length >= 4 && pending.readUInt32BE(0) > FRAME_MAX) throw new Error("bad frame");
      const next = await iterator.next();
      if (next.done) throw new Error("closed before answering");
      pending = pending.length ? Buffer.concat([pending, next.value]) : next.value;
    }
  } catch (error) {
    socket.destroy();
    return { code: "socket-failed", detail: `the engine's bulk socket failed (${error instanceof Error ? error.message : String(error)})` };
  }
  const frameLen = pending.readUInt32BE(0);
  let answer: { ok?: boolean; size?: number; length?: number; error?: string };
  try {
    answer = JSON.parse(pending.subarray(4, 4 + frameLen).toString("utf8")) as typeof answer;
  } catch {
    socket.destroy();
    return { code: "socket-garbage", detail: "the engine's bulk socket answered garbage" };
  }
  if (!answer.ok || answer.size !== ticket.size || answer.length !== length) {
    socket.destroy();
    return answer.ok
      ? { code: "size", detail: `the engine offered ${answer.length}/${answer.size} bytes for ${length}/${ticket.size}` }
      : { code: "refused", detail: `the engine refused it (${answer.error ?? "no reason given"})` };
  }
  let got = 0;
  let closed = false;
  const first = pending.subarray(4 + frameLen);
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      if (first.length) {
        const take = first.subarray(0, length - got);
        got += take.length;
        yield take;
      }
      while (got < length) {
        const next = await iterator.next();
        if (next.done) break;
        const take = next.value.subarray(0, length - got);
        got += take.length;
        yield take;
      }
      if (got < length) throw new Error("That file stopped coming before its end.");
      bulkCarried(computerId, "Drive read");
    } catch (error) {
      if (!closed) {
        bulkMissed(computerId, "Drive read", {
          code: "broke-off",
          detail: `a stream broke off at byte ${got} of ${length} (${error instanceof Error ? error.message : String(error)}); the rest comes in chunks`,
        });
      }
      throw error;
    } finally {
      socket.destroy();
    }
  }
  return {
    chunks: chunks(),
    received: () => got,
    close: () => {
      closed = true;
      socket.destroy();
    },
  };
};