import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { activeChatGptEmail } from "@stella/node-shared/storage/chatgpt-profiles.js";
import { renderClip } from "../shared/audio.js";

type Ref = { ref: string; callId?: string };
type Input = { type?: string; role?: string; call_id?: string; output?: unknown; content?: unknown };

// SIWC rejects input_audio. Ask the local Codex CLI for its own ChatGPT session;
// never forward the Stella sign-in to Codex or read/copy Codex's credential files.
async function codexSession(signal: AbortSignal, refreshToken: boolean) {
  const binary = Bun.which("codex") ?? join(homedir(), ".bun", "bin", "codex");
  const child = spawn(binary, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], timeout: 20_000, signal });
  child.stdin.on("error", () => {});
  const done = once(child, "close");
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let bearer = "";
  createInterface({ input: child.stdout }).on("line", (line) => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    if (reply.id === 1 && reply.result) {
      send({ method: "initialized" });
      send({ id: 2, method: "getAuthStatus", params: { includeToken: true, refreshToken } });
    } else if (reply.id === 2 || reply.error) {
      if (reply.result?.authMethod === "chatgpt") bearer = reply.result.authToken;
      child.stdin.end();
    }
  });
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "stella", version: "1" } } });
  await done;
  const claims = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString());
  const profile = claims["https://api.openai.com/profile"];
  const account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (!account || profile?.email_verified !== true) throw new Error("No verified Codex account.");
  return { bearer, account, email: String(profile.email).trim().toLowerCase() };
}

const signIn = "Install the Codex CLI and sign in with the same ChatGPT account as Stella on this computer.";

export async function audioResponse(request: Request, refs: readonly Ref[], dataDir: string): Promise<Response> {
  const body = await request.json() as { input: Input[]; model: string; [key: string]: unknown };
  const fallback = (reason: string) => {
    request.signal.throwIfAborted();
    body.input.push({ role: "developer", content: `Audio not attached: ${reason} Tell the user why; don't infer what it sounds like.` });
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return fetch(request.url, { method: "POST", signal: request.signal, headers, body: JSON.stringify(body) });
  };
  const access = request.headers.get("authorization")?.replace(/^Bearer /i, "");
  const email = access && activeChatGptEmail(dataDir, access);
  if (!email) return fallback(signIn);
  const session = await codexSession(request.signal, false).catch(() => null);
  if (!session || session.email !== email) return fallback(signIn);
  // Encrypted reasoning isn't portable between Responses and Codex.
  const input = body.input.filter((item) => item.type !== "reasoning");
  let remaining = 180;
  let attached = false;
  let failure: string | undefined;
  for (const { callId, ref } of refs.slice(0, 8)) {
    const at = input.findLastIndex((item) => callId ? item.call_id === callId && item.output !== undefined : item.role === "user");
    if (at < 0) continue;
    const item = input[at]!;
    const key = callId ? "output" : "content";
    const old = item[key];
    const blocks = Array.isArray(old) ? [...old] : [{ type: "input_text", text: String(old ?? "") }];
    try {
      const clip = await renderClip(ref, remaining, request.signal);
      remaining -= clip.seconds;
      blocks.push({ type: "input_text", text: clip.note }, clip.block);
      attached = true;
    } catch (error) {
      request.signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : "Unreadable audio.";
      blocks.push({ type: "input_text", text: reason });
      failure ??= reason;
    }
    input[at] = { ...item, [key]: blocks };
  }
  if (!attached) return fallback(failure ?? "Read a local audio file again.");
  if (refs.length > 8) input.push({ role: "developer", content: "Only the first eight clips were processed. Read the others separately." });
  const codex = { ...body, input, instructions: "Follow the developer instructions.", store: false, stream: true };
  for (const key of ["include", "max_output_tokens", "temperature", "prompt_cache_retention", "prompt_cache_options"]) Reflect.deleteProperty(codex, key);
  const encoded = JSON.stringify(codex);
  const post = (bearer: string) => fetch("https://chatgpt.com/backend-api/codex/responses", {
    method: "POST", redirect: "error", signal: request.signal, body: encoded,
    headers: {
      "content-type": "application/json", accept: "text/event-stream",
      authorization: `Bearer ${bearer}`, "chatgpt-account-id": session.account,
    },
  }).catch(() => null);
  let response = await post(session.bearer);
  if (response?.status === 401) {
    await response.body?.cancel();
    const next = await codexSession(request.signal, true).catch(() => null);
    if (!next || next.email !== email || next.account !== session.account) return fallback(signIn);
    response = await post(next.bearer);
  }
  if (response?.ok) return response;
  await response?.body?.cancel();
  return fallback(!response ? "Could not reach Codex. Check the connection." : response.status === 401 ? signIn : `Codex returned HTTP ${response.status}.`);
}
