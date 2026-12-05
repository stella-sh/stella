#!/usr/bin/env bun
// Times what a signed-in phone or web user waits for on a cloud conversation:
// opening the chat (socket + snapshot), pressing send until the server accepts
// it, until the first sign of a reply (the run starting), and until the whole
// reply lands. Runs against the dev backend as a test owner.
//
//   bun .agents/skills/verify-stella/scripts/latency-bench.mjs [--runs 5] [--turns 3]
//     [--engine stella|anthropic --model <id>] [--prompt "..."] [--out results.jsonl] [--label x]
//     [--via dispatch [--email <account a desktop test copy is signed in to>]]
//
// Each run makes a new conversation (cold) and sends --turns messages in it
// (later turns are warm). Prints one JSON line per turn with the marks in ms
// from the moment send was pressed; --out appends them to a file.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { adminApiSecret } from "../cli/dev-vars.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const builderUrl = (process.env.STELLA_BACKEND_URL ?? "https://stella-v2-cloud-builder-dev.fromyou.workers.dev").replace(/\/+$/, "");
const runs = Number(flag("--runs", "3"));
const turns = Number(flag("--turns", "3"));
const engine = flag("--engine");
const execution = engine ? { engine, provider: flag("--provider", engine), model: flag("--model", ""), reasoningEffort: flag("--effort", "default") } : undefined;
const prompts = [
  flag("--prompt", "Reply with just the word: ready"),
  "Reply with just the word: again",
  "Reply with just the word: done",
];
const out = flag("--out");
const via = flag("--via", "turns");
// With --via dispatch, a send whose account has a computer online may be offered to it, as a web or phone
// send to the desktop is: the marks then follow the offer (offering, computer_claimed/accepted/running, completed).
const label = flag("--label", "");
const email = flag("--email", `agent-latency-${randomUUID().slice(0, 8)}@test.stella.local`);

const session = await (
  await fetch(`${builderUrl}/api/admin/test-accounts/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminApiSecret()}`, "content-type": "application/json" },
    body: JSON.stringify({ email, plan: "pro", usageMode: "unlimited" }),
  })
).json();
let jwt = session.token;
const refresh = async () => {
  const r = await fetch(`${builderUrl}/api/auth/token`, { headers: { authorization: `Bearer ${session.sessionToken}` } });
  jwt = (await r.json()).token;
};

const openSocket = (conversationId) =>
  new Promise((resolve, reject) => {
    const t0 = performance.now();
    const ws = new WebSocket(`${builderUrl.replace(/^http/, "ws")}/conversations/${conversationId}/socket?protocol=1`, ["stella.v1", `stella.token.${jwt}`]);
    const listeners = new Set();
    const state = { ws, listeners, openMs: 0, snapshotMs: 0 };
    ws.onopen = () => (state.openMs = performance.now() - t0);
    ws.onerror = (e) => reject(new Error(`socket error ${e?.message ?? ""}`));
    ws.onmessage = (m) => {
      const frame = JSON.parse(String(m.data));
      const at = performance.now();
      if (frame.type === "ready" && !state.readyMs) {
        state.readyMs = at - t0;
        if (frame.headSeq < 0) resolve(state);
      }
      if (frame.type === "pi.snapshot" && !state.snapshotMs) {
        state.snapshotMs = at - t0;
        resolve(state);
      }
      for (const l of listeners) l(frame, at);
    };
    setTimeout(() => reject(new Error("no snapshot in 20 s")), 20_000);
  });

const sendTurn = async (socket, conversationId, prompt) => {
  const marks = {};
  const clientMsgId = randomUUID();
  let done;
  const finished = new Promise((r) => (done = r));
  let t0 = 0;
  const mark = (name, at) => {
    if (marks[name] === undefined) marks[name] = Math.round(at - t0);
  };
  let turnId;
  const listener = (frame, at) => {
    if (frame.type === "record" && (!turnId || frame.turnId === turnId)) {
      if (frame.kind === "message" && frame.role === "user") mark("userEcho", at);
      if (frame.kind === "turn" && frame.phase === "started") mark("runStart", at);
      if (frame.kind === "tool") mark("firstTool", at);
      if (frame.kind === "message" && frame.role === "assistant") mark("reply", at);
      if (frame.kind === "turn" && ["completed", "failed", "canceled"].includes(frame.phase)) {
        mark("runEnd", at);
        marks.outcome ??= frame.phase;
        done();
      }
    }
    if (frame.type === "pi.events") {
      for (const event of frame.events) {
        const entry = event.entry;
        if ((event.type === "entry_appended" || event.type === "message_end") && entry?.kind === "pi.user") mark("userEcho", at);
        if (event.type === "run_start") mark("runStart", at);
        if (event.type === "message_start" && event.message?.role === "assistant") mark("assistantStart", at);
        if (event.type === "engine_status") mark(`status_${event.state}`, at);
        if (event.type === "tool_execution_start") mark("firstTool", at);
        if ((event.type === "message_end" || event.type === "entry_appended") && entry?.kind === "pi.assistant") {
          const text = JSON.stringify(entry.model ?? "");
          if (/"type":"text"/.test(text) && !/"stopReason":"toolUse"/.test(text)) mark("reply", at);
        }
        if (event.type === "run_end") {
          mark("runEnd", at);
          if (marks.reply !== undefined) done();
        }
      }
    }
  };
  socket.listeners.add(listener);
  t0 = performance.now();
  let body;
  if (via === "dispatch") {
    const response = await fetch(`${builderUrl}/owners/me/dispatches`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({
        protocol: 1, idempotencyKey: clientMsgId, kind: "chat", ingress: "browser", subject: "cloud",
        conversationId, requiredCapabilities: ["chat"], targetMode: "automatic",
        payload: { schemaVersion: 1, prompt, conversationId, clientMsgId, ...(execution ? { execution } : {}) },
      }),
    });
    mark("accepted", performance.now());
    const submitted = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`dispatch refused ${response.status} ${JSON.stringify(submitted)}`);
    const dispatchId = submitted.dispatch.dispatchId;
    if (submitted.dispatch.cloudTurnId) {
      turnId = submitted.dispatch.cloudTurnId;
      mark("dispatchStarted", performance.now());
    }
    for (let poll = 0; poll < 240 && !turnId; poll += 1) {
      const status = (await (await fetch(`${builderUrl}/owners/me/dispatches/${encodeURIComponent(dispatchId)}`, { headers: { authorization: `Bearer ${jwt}` } })).json().catch(() => null))?.dispatch;
      if (status?.cloudTurnId) { turnId = status.cloudTurnId; mark("dispatchStarted", performance.now()); break; }
      if (status?.state && status.state !== "cloud_running") mark(status.state, performance.now());
      if (status?.state === "completed") { turnId = "computer"; break; }
      if (["completed", "failed", "canceled", "blocked"].includes(status?.state)) throw new Error(`dispatch ended ${status.state}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    body = { turnId };
    if (turnId === "computer") return { turnId, marks };
  } else {
    const response = await fetch(`${builderUrl}/conversations/${conversationId}/turns`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ protocol: 1, clientMsgId, prompt, lane: "chat", ...(execution ? { execution } : {}) }),
    });
    mark("accepted", performance.now());
    body = await response.json().catch(() => null);
    turnId = body?.turnId;
    if (!response.ok) throw new Error(`turn refused ${response.status} ${JSON.stringify(body)}`);
  }
  await Promise.race([finished, new Promise((r) => setTimeout(r, 240_000))]);
  socket.listeners.delete(listener);
  return { turnId: body.turnId, marks };
};

for (let run = 0; run < runs; run += 1) {
  await refresh();
  const conversationId = randomUUID();
  const socket = await openSocket(conversationId);
  for (let turn = 0; turn < turns; turn += 1) {
    const result = await sendTurn(socket, conversationId, prompts[turn % prompts.length]);
    const line = {
      at: new Date().toISOString(),
      label,
      backend: builderUrl,
      engine: engine ?? "default",
      run,
      turn,
      conversationId,
      ...(turn === 0 ? { socketOpenMs: Math.round(socket.openMs), readyMs: Math.round(socket.readyMs) } : {}),
      ...result,
    };
    console.log(JSON.stringify(line));
    if (out) appendFileSync(out, `${JSON.stringify(line)}\n`);
    await new Promise((r) => setTimeout(r, 1500));
  }
  socket.ws.close();
}
process.exit(0);
