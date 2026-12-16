import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { ClaudeCodeEngine, ClaudeCodeTurnSpec } from "@stella/agent/engine/claude-code";
import { isOpenCodeModelId } from "@stella/contracts/opencode-cli";
import { abortScope } from "../../kernel/event-sources.js";
import { forkTimeoutFiber } from "../../kernel/cli/effect-runtime.js";
import { findOpenCodeCli, openCodeCliEnv } from "../../kernel/integrations/opencode-cli-status.js";
import { cliSessionStore } from "./cli-session-store.js";
import type { OpenSession } from "./sessions.js";

// OpenCode 2.x: one private server lease per turn. The user's OpenCode owns provider
// sign-in, model requests and session history. Never import a key or use its shared daemon.
const problem = (error: unknown) => {
  // OpenCode reports a paused/lapsed Go plan as a 403 too. Reauth won't fix it.
  const text = JSON.stringify(error) ?? "";
  if (text.includes("provider.go-access")) {
    return new Error("OpenCode Go isn't active for this workspace. Check your plan in OpenCode or choose another model.");
  }
  if (/provider\.[a-z-]+-limit|usage.limit|rate.limit|too many requests|\b429\b|quota|out of credits|insufficient.balance/i.test(text)) {
    return new Error("[opencode-cli/usage-limit] Your OpenCode model has reached its usage limit. Wait for it to reset or choose another model.");
  }
  if (/\b40[13]\b|provider\.auth|needs_auth|sign.in|log.in|authenticat|unauthorized|credential|access.denied|api.key|token.expired/i.test(text)) {
    return new Error("[opencode-cli/login-required] Sign in to this provider with opencode auth login on this computer, then try again.");
  }
  if (/provider\.no-route|model.*(?:unavailable|not.found|unknown)|unknown.model/i.test(text)) {
    return new Error("OpenCode can't use this model. Refresh your OpenCode models or connect its provider with opencode auth login.");
  }
  // Provider responses can contain headers, credentials or a copy of the prompt.
  return new Error("OpenCode couldn't finish this request. Check the selected model in OpenCode and try again.");
};

// Match the same streaming protocol the other CLI engines feed into Stella's durable
// tool rounds. A real tools/call (not an optimistic streamed name) owns the call id.
const openCodeStream = (spec: ClaudeCodeTurnSpec) => {
  let text = "";
  let index = -1;
  let active: "text" | "thinking" | undefined;
  const emit = (event: Record<string, unknown>) => spec.onEvent({ type: "stream_event", event });
  const start = () => {
    if (index < 0) emit({ type: "message_start", message: { model: spec.model } });
    index++;
  };
  const close = () => {
    if (active) emit({ type: "content_block_stop", index });
    active = undefined;
  };
  const end = (stop_reason: string, usage?: Record<string, number>) => {
    close();
    if (index < 0 && usage) start();
    if (index < 0) return;
    emit({ type: "message_delta", delta: { stop_reason }, usage });
    emit({ type: "message_stop" });
    index = -1;
  };
  return {
    chunk(kind: "text" | "thinking", delta: string) {
      if (active !== kind) {
        close();
        start();
        active = kind;
        emit({ type: "content_block_start", index, content_block: { type: kind, [kind]: "" } });
      }
      if (kind === "text") text += delta;
      emit({ type: "content_block_delta", index, delta: { type: `${kind}_delta`, [kind]: delta } });
    },
    call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      const id = `oc_${randomUUID()}`;
      close();
      start();
      text = "";
      emit({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } });
      emit({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(args) } });
      emit({ type: "content_block_stop", index });
      end("tool_use");
      return spec.executeTool(id, name, args, signal);
    },
    end,
    result: () => text,
  };
};

const toolBridge = (spec: ClaudeCodeTurnSpec, stream: ReturnType<typeof openCodeStream>) => {
  const token = randomUUID();
  const tools = spec.tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }));
  let ready = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}` || request.headers.has("origin")) return new Response(null, { status: 403 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await request.json() as {
        id?: string | number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stella", version: "1" } });
      if (method === "ping") return ok({});
      if (method === "tools/list") {
        ready = true;
        return ok({ tools });
      }
      if (method === "tools/call" && params?.name && tools.some((tool) => tool.name === params.name) && !spec.signal.aborted) {
        const result = await stream.call(params.name, params.arguments ?? {}, AbortSignal.any([request.signal, spec.signal]));
        return ok(result);
      }
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown Stella method or tool" } });
    },
    error: () => new Response(null, { status: 400 }),
  });
  return {
    config: {
      type: "remote", protocol: "legacy", codemode: false, oauth: false,
      url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: `Bearer ${token}` },
    },
    ready: () => ready,
    close: () => server.stop(true),
  };
};

const startServer = async (executable: string, cwd: string, config: unknown, signal: AbortSignal, end: () => void) => {
  const password = randomUUID();
  const proc = spawn(executable, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: { ...openCodeCliEnv(), OPENCODE_PASSWORD: password, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  });
  proc.once("exit", end);
  proc.once("error", end);
  proc.stdin.on("error", end);
  const close = () => {
    proc.stdin.end(); // --stdio exits on EOF, including if the worker itself dies
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      const cancel = forkTimeoutFiber(3000, () => proc.kill("SIGKILL"));
      proc.once("exit", cancel);
    }
  };
  try {
    const lines = createInterface({ input: proc.stdout });
    const startup = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const url = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("OpenCode didn't start. Install the current OpenCode 2 CLI on this computer."));
      if (startup.aborted) return fail();
      startup.addEventListener("abort", fail, { once: true });
      lines.once("line", (line) => {
        startup.removeEventListener("abort", fail);
        try {
          const { url } = JSON.parse(line);
          if (/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) resolve(url);
          else fail();
        } catch { fail(); }
      });
    });
    const request = async (route: string, body?: unknown, cancel = signal) => {
      const response = await fetch(`${url}/api/${route}`, {
        method: body === undefined ? "GET" : "POST", redirect: "error",
        headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: cancel,
      });
      if (!response.ok && !(response.status === 404 && body === undefined && route.startsWith("session/"))) throw problem(await response.text());
      return response;
    };
    return { request, close };
  } catch (error) {
    close();
    throw error;
  }
};

async function* events(response: Response) {
  if (!response.ok || !response.body) throw new Error("OpenCode 2 is required for streaming.");
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trimEnd();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) yield JSON.parse(line.slice(5));
    }
  }
  throw new Error("The OpenCode stream ended before the reply finished.");
}

const runTurn = async (dataDir: string, spec: ClaudeCodeTurnSpec, signal: AbortSignal, end: () => void) => {
  if (!isOpenCodeModelId(spec.model)) throw new Error("Choose a supported OpenCode model in Models.");
  const executable = await findOpenCodeCli();
  if (!executable) throw new Error("[opencode-cli/not-installed] Install OpenCode 2 on this computer, then try again.");
  const directory = path.join(dataDir, "agent", "opencode-cli");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(path.join(directory, "turn-"));
  const stream = openCodeStream(spec);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let bridge: ReturnType<typeof toolBridge> | undefined;
  let sessionID: string | undefined;
  let running = false;
  try {
    const systemFile = path.join(temporary, "system.md").replaceAll("\\", "/");
    const system = [
      spec.systemPrompt,
      "Stella tools are named stella_<name> here. Use stella_code for code cells. Inside code cells use tools.<name> as written.",
      `Your full Stella model ID is opencode-cli/${spec.model}. For tasks and helpers on this same model omit the model argument; never shorten the ID or guess a different provider.`,
    ].join("\n\n");
    await writeFile(systemFile, system, { mode: 0o600 });
    bridge = toolBridge(spec, stream);
    const permissions = [
      { action: "*", resource: "*", effect: "deny" },
      ...spec.tools.map((tool) => ({ action: `stella_${tool.name}`, resource: "*", effect: "allow" })),
    ];
    const agent = "stella";
    const config = {
      agents: { [agent]: { mode: "primary", system: `{file:${systemFile}}`, permissions } },
      mcp: { servers: { stella: bridge.config } },
    };
    server = await startServer(executable, directory, config, signal, end);
    const { request } = server;
    const split = spec.model.indexOf("/");
    const model = { providerID: spec.model.slice(0, split), id: spec.model.slice(split + 1) };
    let prompt = spec.prompt;
    let images = spec.images;
    if (spec.resumeSessionId && /^ses_[\w-]+$/u.test(spec.resumeSessionId)) {
      const prior = await request(`session/${spec.resumeSessionId}`);
      if (prior.ok && (await prior.json() as { data?: { agent?: string } }).data?.agent === agent) {
        sessionID = spec.resumeSessionId;
        await request(`session/${sessionID}/model`, { model });
      } else {
        prompt = spec.resumeFallbackPrompt;
        images = spec.resumeFallbackImages ?? [];
      }
    }
    if (!sessionID) {
      const created = await request("session", { agent, model, title: "Stella", location: { directory }, permissions });
      const { data } = await created.json() as { data: { id: string; agent: string; model: typeof model } };
      if (data?.agent !== agent || data.model?.id !== model.id || data.model.providerID !== model.providerID) {
        throw new Error("OpenCode did not select the requested model. Refresh your OpenCode models, then try again.");
      }
      if (!/^ses_[\w-]+$/u.test(data?.id)) throw new Error("OpenCode didn't return a session.");
      sessionID = data.id;
    }
    spec.onSessionId(sessionID);
    for await (const event of events(await request("event"))) {
      if (event.type === "server.connected" && !running) {
        running = true;
        await request(`session/${sessionID}/prompt`, {
          text: prompt,
          files: images.map(({ mimeType, data }) => ({ uri: `data:${mimeType};base64,${data}` })),
        });
        spec.onPromptAccepted?.();
        continue;
      }
      const data = event.data;
      if (data?.sessionID !== sessionID) continue;
      switch (event.type) {
        case "session.step.started":
          if (spec.tools.length && !bridge.ready()) throw new Error("OpenCode could not connect to Stella’s tools. Check your OpenCode settings and try again.");
          break;
        case "session.text.delta": stream.chunk("text", data.delta); break;
        case "session.reasoning.delta": stream.chunk("thinking", data.delta); break;
        case "session.step.ended": {
          const tokens = data.tokens;
          stream.end(data.finish === "length" ? "max_tokens" : "end_turn", tokens && {
            input_tokens: tokens.input, output_tokens: tokens.output,
            cache_read_input_tokens: tokens.cache?.read, cache_creation_input_tokens: tokens.cache?.write,
          });
          break;
        }
        case "session.retry.scheduled": {
          const error = problem(data.error);
          if (error.message.startsWith("[opencode-cli/") || data.attempt > 2) throw error;
          break;
        }
        case "permission.asked": throw new Error("OpenCode tried to run a tool outside this Stella task.");
        case "session.execution.failed": throw problem(data.error);
        case "session.execution.interrupted": throw new Error("OpenCode stopped.");
        case "session.execution.succeeded": {
          running = false;
          stream.end("end_turn");
          const text = stream.result();
          if (!text && !spec.quiet) throw new Error("OpenCode ended without a reply.");
          return { text, sessionId: sessionID };
        }
      }
    }
    throw new Error("OpenCode ended without a reply.");
  } finally {
    void bridge?.close();
    if (running && sessionID && server) await server.request(`session/${sessionID}/interrupt`, {}, AbortSignal.timeout(2000)).catch(() => {});
    server?.close();
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
};

const engines = new WeakMap<OpenSession, Promise<ClaudeCodeEngine>>();
export const openCodeCliEngineFor = (session: OpenSession): Promise<ClaudeCodeEngine> => {
  let engine = engines.get(session);
  if (!engine) {
    const data = session.config.get().stellaDataDirPath;
    engine = import("@stella/agent/engine/claude-code").then(({ createClaudeCodeEngine, OPENCODE_CLI_FLAVOR }) =>
      createClaudeCodeEngine({
        flavor: OPENCODE_CLI_FLAVOR,
        transport: { runTurn: (spec) => abortScope(spec.signal, (signal, end) => runTurn(data, spec, signal, end)) },
        sessions: cliSessionStore(data, "opencode-cli"),
      }),
    );
    engines.set(session, engine);
  }
  return engine;
};