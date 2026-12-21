#!/usr/bin/env bun
// Times starting a cloud task and getting its report back: a fresh test owner
// asks Stella (cloud Claude Code by default) to start one task whose whole job
// is to answer a code word, then waits for that word to come back in the chat.
//
//   bun .agents/skills/verify-stella/scripts/latency-task.mjs [--runs 3]
//     [--engine anthropic --model sonnet] [--out results.jsonl] [--label x]
//     [--email agent-x@test.stella.local]   (one owner for every run: an owner's
//     spare agent container only exists once it has run a cloud task)
//     [--conversation <id>]   (every run in this conversation, as a user's one long chat)
//     [--prewarm-ms 15000]    (send the composer prewarm this long before the message, as typing does)
//
// Prints one JSON line per run, in ms from pressing send: accepted, the
// orchestrator's first reply (the acknowledgement), and report (the code word
// back in the chat). Pair with worker-logs agent_turn_timing for the task's
// container breakdown (look up the agent thread's turn).
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { adminApiSecret } from "../cli/dev-vars.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const builderUrl = (process.env.STELLA_BACKEND_URL ?? "https://stella-v2-cloud-builder-dev.fromyou.workers.dev").replace(/\/+$/, "");
const runs = Number(flag("--runs", "1"));
const engine = flag("--engine", "anthropic");
const execution = { engine, provider: flag("--provider", engine), model: flag("--model", "sonnet"), reasoningEffort: "default" };
const out = flag("--out");
const label = flag("--label", "");
const timeoutMs = Number(flag("--timeout-ms", "300000"));
const fixedEmail = flag("--email");
const fixedConversation = flag("--conversation");
const prewarmMs = Number(flag("--prewarm-ms", "0"));

const textOf = (value) => {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "text" && typeof node.text === "string") found.push(node.text);
    for (const child of Object.values(node)) walk(child);
  };
  walk(value);
  return found.join(" ");
};

for (let run = 0; run < runs; run += 1) {
  const email = fixedEmail ?? `agent-latency-task-${randomUUID().slice(0, 8)}@test.stella.local`;
  const session = await (
    await fetch(`${builderUrl}/api/admin/test-accounts/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminApiSecret()}`, "content-type": "application/json" },
      body: JSON.stringify({ email, plan: "pro", usageMode: "unlimited" }),
    })
  ).json();
  const jwt = (await (await fetch(`${builderUrl}/api/auth/token`, { headers: { authorization: `Bearer ${session.sessionToken}` } })).json()).token;
  const conversationId = fixedConversation ?? randomUUID();
  const word = `BLUEBIRD${Math.floor(Math.random() * 9000 + 1000)}`;
  const prompt = `Start one background task now with spawn_agent. Its whole brief: "Reply with exactly the word ${word} and nothing else." Don't answer it yourself. After starting it, reply with just: started`;
  const marks = {};
  let t0 = 0;
  const mark = (name) => {
    if (marks[name] === undefined) marks[name] = Math.round(performance.now() - t0);
  };
  let done;
  const finished = new Promise((resolve) => (done = resolve));
  const ws = new WebSocket(`${builderUrl.replace(/^http/u, "ws")}/conversations/${conversationId}/socket?protocol=1`, ["stella.v1", `stella.token.${jwt}`]);
  await new Promise((resolve, reject) => {
    ws.onmessage = (message) => {
      const frame = JSON.parse(String(message.data));
      if (frame.type === "ready" || frame.type === "pi.snapshot") resolve();
      if (!t0) return;
      const texts = [];
      if (frame.type === "record" && frame.kind === "message" && frame.role === "assistant") texts.push(textOf(frame));
      if (frame.type === "record" && frame.kind === "tool") mark("firstTool");
      if (frame.type === "pi.events") {
        for (const event of frame.events) {
          if (event.type === "tool_execution_start") mark("firstTool");
          if ((event.type === "message_end" || event.type === "entry_appended") && event.entry?.kind === "pi.assistant") {
            texts.push(textOf(event.entry.model ?? event.entry));
          }
        }
      }
      for (const text of texts) {
        if (!text) continue;
        mark("firstReply");
        if (text.includes(word)) {
          mark("report");
          done();
        }
      }
    };
    ws.onerror = () => reject(new Error("socket error"));
    setTimeout(() => reject(new Error("no socket snapshot in 20 s")), 20_000);
  });
  await fetch(`${builderUrl}/api/rpc/engines.setExecution`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ args: { execution } }),
  });
  if (prewarmMs > 0) {
    const prewarm = await fetch(`${builderUrl}/conversations/${conversationId}/prewarm`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ target: "cloud", execution }),
    });
    await prewarm.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, prewarmMs));
  }
  t0 = performance.now();
  const response = await fetch(`${builderUrl}/conversations/${conversationId}/turns`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol: 1, clientMsgId: randomUUID(), prompt, lane: "chat", execution }),
  });
  mark("accepted");
  const accepted = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`turn refused ${response.status} ${JSON.stringify(accepted)}`);
  await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  ws.close();
  const line = { at: new Date().toISOString(), label, backend: builderUrl, run, email, conversationId, turnId: accepted?.turnId, marks };
  console.log(JSON.stringify(line));
  if (out) appendFileSync(out, `${JSON.stringify(line)}\n`);
}
process.exit(0);
