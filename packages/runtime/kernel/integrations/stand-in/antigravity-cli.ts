import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  isStandInActive,
  parseStandInScript,
  standInAnswer,
  STAND_IN_LOG_PREFIX,
  STAND_IN_SCRIPT_ENV,
  STAND_IN_SCRIPT_PARTS,
  type StandInScript,
  type StandInTool,
} from "@stella/contracts/stand-in";
import { STAND_IN_AGY_VERSION } from "./antigravity-cli-launch.js";
import { APP_INSTRUCTIONS_PATTERN } from "../antigravity-instructions.js";

const CONTEXT_SIZE = 1_048_576;
const CONTINUED = "\n[This message continues in the next one.]";
const MODELS = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"] as const;
const TIERS = ["high", "xhigh", "medium", "low"] as const;
const TIER_NAMES: Record<(typeof TIERS)[number], string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh" };
const modelName = (model: string) =>
  model
    .split("-")
    .map((part) => (/^\d/.test(part) ? part : part[0]!.toUpperCase() + part.slice(1)))
    .join(" ");
const ALL_MODELS = MODELS.flatMap((model) => TIERS.map((tier) => ({ modelId: `${model}-${tier}`, name: `${modelName(model)} (${TIER_NAMES[tier]})` })));
const availableModels = () => {
  const listed = readScript()?.antigravity?.models;
  return listed ? ALL_MODELS.filter((model) => listed.includes(baseModel(model.modelId))) : ALL_MODELS;
};
const exhausted = (modelId: string) => readScript()?.antigravity?.exhausted?.includes(baseModel(modelId)) === true;
const QUOTA_EXHAUSTED = "You have exhausted your quota on this model. Your quota will reset after 2h0m0s.";
const MCP_DISCOVER_WAIT_MS = 2_000;
const HOOK_TIMEOUT_MS = 20_000;

type Json = Record<string, any>;

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const log = (line: string) => process.stderr.write(`${line}\n`);

if (!isStandInActive(process.env)) {
  log("This is the stand-in Antigravity CLI of a Stella draft copy; it runs only there.");
  process.exit(1);
}
if (args.includes("--version") || args[0] === "version") {
  process.stdout.write(`${STAND_IN_AGY_VERSION} (Stella stand-in)\n`);
  process.exit(0);
}
if (args[0] === "update") {
  process.stdout.write(`Already up to date (${STAND_IN_AGY_VERSION}, Stella stand-in).\n`);
  process.exit(0);
}
if (args[0] !== "acp") {
  log(`The stand-in Antigravity CLI runs only as \`agy acp\`, not \`agy ${args.join(" ")}\`.`);
  process.exit(2);
}
if (args.includes("--login")) {
  process.stdout.write("Logged in as the stand-in (no Google account).\n");
  process.exit(0);
}

const geminiDir = path.resolve(flag("--gemini-dir") ?? process.env.GEMINI_HOME ?? process.cwd());
const agentName = flag("--agent");
/** The tools agy 1.5.25's own agent declares (seen in a real conversation's first step). */
const DEFAULT_AGENT_TOOLS = [
  "read_file",
  "run_command",
  "manage_task",
  "update_steps",
  "send_message",
  "schedule",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "write_file",
  "edit_file",
  "search_web",
  "run_workflow",
  "swarm_manage",
  "swarm_post_message",
  "swarm_read_board",
  "swarm_wait",
  "ask_question",
];
/** The app's instructions open a user message (not the system prompt); the model reads them from its history. */
const STELLA_INSTRUCTIONS = APP_INSTRUCTIONS_PATTERN;
const skipPermissions = args.includes("--dangerously-skip-permissions");

const scriptPath = (): string => {
  const given = process.env[STAND_IN_SCRIPT_ENV]?.trim();
  if (given) return given;
  const dataDir = process.env.STELLA_DATA_DIR?.trim();
  return path.join(dataDir || path.resolve(geminiDir, "..", ".."), ...STAND_IN_SCRIPT_PARTS);
};

const readScript = (): StandInScript | null => {
  try {
    return parseStandInScript(readFileSync(scriptPath(), "utf8"));
  } catch {
    return null;
  }
};

const readJson = (file: string): Json | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Json;
  } catch {
    return undefined;
  }
};

const profileTools = (): string[] => {
  if (!agentName) return DEFAULT_AGENT_TOOLS;
  let text = "";
  try {
    text = readFileSync(path.join(geminiDir, "config", "agents", `${agentName}.md`), "utf8");
  } catch {
    return [];
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1] ?? "";
  const lines = front.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^tools:/u.test(line));
  if (start < 0) return [];
  const inline = /^tools:\s*\[(.*)\]\s*$/u.exec(lines[start]!);
  if (inline) return inline[1]!.split(",").map((tool) => tool.trim()).filter(Boolean);
  const tools: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const item = /^\s+-\s+(.+?)\s*$/u.exec(line);
    if (!item) break;
    tools.push(item[1]!);
  }
  return tools;
};

const send = (message: Json) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const reply = (id: unknown, result: unknown) => send({ id, result });
const replyError = (id: unknown, code: number, message: string) => send({ id, error: { code, message } });
const update = (sessionId: string, value: Json) => send({ method: "session/update", params: { sessionId, update: value } });

let nextClientRequest = 0;
const clientWaits = new Map<string, (message: Json) => void>();
const askClient = (method: string, params: unknown, signal: AbortSignal): Promise<Json> =>
  new Promise((resolve, reject) => {
    // agy numbers its own requests as strings.
    const id = String(++nextClientRequest);
    const onAbort = () => {
      clientWaits.delete(id);
      reject(new Error("cancelled"));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    clientWaits.set(id, (message) => {
      signal.removeEventListener("abort", onAbort);
      resolve(message);
    });
    send({ id, method, params });
  });

type McpTool = { server: string; name: string };

type McpServer = {
  name: string;
  child: ChildProcess;
  request(method: string, params: unknown, signal?: AbortSignal): Promise<Json>;
  notify(method: string, params: unknown): void;
};

let mcpRoot = process.cwd();
let mcpStart: Promise<{ servers: Map<string, McpServer>; tools: McpTool[] }> | undefined;

const startMcpServer = (name: string, config: Json): McpServer => {
  const child = spawn(String(config.command), Array.isArray(config.args) ? config.args.map(String) : [], {
    cwd: mcpRoot,
    env: { ...process.env, ...(config.env && typeof config.env === "object" ? config.env : {}) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let next = 0;
  const pending = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
  const write = (message: Json) => {
    if (child.stdin?.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  let buffer = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (data: string) => {
    buffer += data;
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: Json;
      try {
        message = JSON.parse(line) as Json;
      } catch {
        continue;
      }
      if (message.id !== undefined && message.method) {
        if (message.method === "roots/list") write({ id: message.id, result: { roots: [{ uri: `file://${mcpRoot}`, name: path.basename(mcpRoot) }] } });
        else if (message.method === "ping") write({ id: message.id, result: {} });
        else write({ id: message.id, error: { code: -32601, message: "Method not found" } });
      } else if (message.id !== undefined) {
        const waiting = pending.get(Number(message.id));
        if (!waiting) continue;
        pending.delete(Number(message.id));
        if (message.error) waiting.reject(Object.assign(new Error(String(message.error.message ?? "MCP error")), { code: message.error.code }));
        else waiting.resolve((message.result ?? {}) as Json);
      }
    }
  });
  child.stderr?.on("data", () => undefined);
  const gone = (detail: string) => {
    for (const waiting of pending.values()) waiting.reject(new Error(`MCP server "${name}" stopped (${detail}).`));
    pending.clear();
  };
  child.on("exit", (code, signal) => gone(String(signal ?? code)));
  child.on("error", (error) => gone(error.message));
  child.stdin?.on("error", () => undefined);
  return {
    name,
    child,
    request: (method, params, signal) =>
      new Promise((resolve, reject) => {
        const id = ++next;
        pending.set(id, { resolve, reject });
        if (signal) {
          const onAbort = () => {
            if (!pending.delete(id)) return;
            write({ method: "notifications/cancelled", params: { requestId: id, reason: "cancelled" } });
            reject(new Error("cancelled"));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        write({ id, method, params });
      }),
    notify: (method, params) => write({ method, params }),
  };
};

const mcp = () => {
  mcpStart ??= (async () => {
    const servers = new Map<string, McpServer>();
    const tools: McpTool[] = [];
    const configured = (readJson(path.join(geminiDir, "config", "mcp_config.json"))?.mcpServers ?? {}) as Record<string, Json>;
    for (const [name, config] of Object.entries(configured)) {
      if (!config || typeof config.command !== "string") continue;
      const server = startMcpServer(name, config);
      servers.set(name, server);
      try {
        await Promise.race([
          server.request("server/discover", {
            _meta: {
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} }, roots: { listChanged: true } },
              "io.modelcontextprotocol/clientInfo": { name: "antigravity-client", version: "v1.0.0" },
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            },
          }),
          new Promise((resolve) => setTimeout(resolve, MCP_DISCOVER_WAIT_MS)),
        ]).catch(() => undefined);
        await server.request("initialize", {
          clientInfo: { name: "antigravity-client", version: "v1.0.0" },
          protocolVersion: "2025-11-25",
          capabilities: { elicitation: { form: {}, url: {} }, roots: { listChanged: true } },
        });
        server.notify("notifications/initialized", {});
        let cursor: string | undefined;
        do {
          const listed = await server.request("tools/list", cursor ? { cursor } : {});
          for (const tool of Array.isArray(listed.tools) ? listed.tools : []) {
            if (typeof tool?.name === "string") tools.push({ server: name, name: tool.name });
          }
          cursor = typeof listed.nextCursor === "string" && listed.nextCursor ? listed.nextCursor : undefined;
        } while (cursor);
        server.notify("notifications/roots/list_changed", {});
      } catch (error) {
        log(`[stand-in agy] MCP server "${name}" didn't start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { servers, tools };
  })();
  return mcpStart;
};

const preToolUse = async (name: string, input: Record<string, unknown>): Promise<{ matched: boolean; denied?: string }> => {
  let matched = false;
  const config = readJson(path.join(geminiDir, "config", "hooks.json")) ?? {};
  for (const group of Object.values(config)) {
    for (const entry of Array.isArray((group as Json)?.PreToolUse) ? ((group as Json).PreToolUse as Json[]) : []) {
      let matches = false;
      try {
        matches = new RegExp(`^(?:${String(entry.matcher ?? ".*")})$`, "u").test(name);
      } catch {}
      if (!matches) continue;
      matched = true;
      for (const hook of Array.isArray(entry.hooks) ? (entry.hooks as Json[]) : []) {
        if (hook.type !== "command" || typeof hook.command !== "string") continue;
        const output = await new Promise<string>((resolve) => {
          const child = spawn(hook.command, { shell: true, cwd: mcpRoot, env: process.env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
          let out = "";
          const timer = setTimeout(() => child.kill(), Number(hook.timeout ?? 20) * 1_000 || HOOK_TIMEOUT_MS);
          child.stdout?.setEncoding("utf8");
          child.stdout?.on("data", (data: string) => (out += data));
          child.on("close", () => {
            clearTimeout(timer);
            resolve(out);
          });
          child.on("error", () => resolve(""));
          child.stdin?.on("error", () => undefined);
          child.stdin?.end(JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name, args: input } }));
        });
        try {
          const decision = JSON.parse(output) as Json;
          if (decision.decision === "deny") return { matched, denied: String(decision.reason ?? `${name} was denied by a hook.`) };
        } catch {}
      }
    }
  }
  return { matched };
};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const conversationsDir = path.join(path.resolve(geminiDir, flag("--app-data-dir") ?? "antigravity-acp"), "conversations");
const conversationFile = (id: string) => path.join(conversationsDir, `${id}.db`);

type Statement = { run(...values: unknown[]): unknown; get(...values: unknown[]): unknown };
type Database = { exec(sql: string): unknown; prepare(sql: string): Statement; close(): unknown };
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (file: string, options?: Record<string, boolean>) => Database;
};

type Store = { save(model: string, used: number, cwd: string): void; note(kind: string, text: string): void; close(): void };

const openStore = (id: string, create: boolean): { store: Store; instructions: string; row?: { model?: string; used?: number; cwd?: string } } | null => {
  const file = conversationFile(id);
  if (!create && !existsSync(file)) return null;
  mkdirSync(conversationsDir, { recursive: true, mode: 0o700 });
  const db = new Database(file, { create: true, readwrite: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("CREATE TABLE IF NOT EXISTS conversation (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, used INTEGER, created_at TEXT, updated_at TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL)");
  const row = db.prepare("SELECT cwd, model, used FROM conversation WHERE id = ?").get(id) as { cwd?: string; model?: string; used?: number } | null;
  if (!row) {
    if (!create) {
      db.close();
      return null;
    }
    const now = new Date().toISOString();
    db.prepare("INSERT INTO conversation (id, cwd, model, used, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(id, process.cwd(), availableModels()[0]?.modelId ?? "", now, now);
  }
  const save = db.prepare("UPDATE conversation SET model = ?, used = ?, cwd = ?, updated_at = ? WHERE id = ?");
  const note = db.prepare("INSERT INTO steps (kind, text, at) VALUES (?, ?, ?)");
  let open = true;
  const given = db.prepare("SELECT text FROM steps WHERE kind = 'user' AND text LIKE '%<app_instructions>%' ORDER BY idx DESC LIMIT 1").get() as { text?: string } | null;
  return {
    instructions: STELLA_INSTRUCTIONS.exec(given?.text ?? "")?.[1] ?? "",
    store: {
      save: (model, used, cwd) => {
        if (open) save.run(model, used, cwd, new Date().toISOString(), id);
      },
      note: (kind, text) => {
        if (open) note.run(kind, text, new Date().toISOString());
      },
      close: () => {
        if (!open) return;
        open = false;
        db.close();
      },
    },
    ...(row ? { row } : {}),
  };
};

type Inbound = { id: unknown; text: string };
type Session = {
  id: string;
  cwd: string;
  systemPrompt: string;
  instructions: string;
  model: string;
  inbox: Inbound[];
  running: boolean;
  abort: AbortController;
  used: number;
  calls: number;
  store: Store;
};

const sessions = new Map<string, Session>();

const systemPromptOf = (params: Json): string => {
  const append = params?._meta?.antigravity?.systemPrompt?.append;
  return typeof append === "string" ? append : "";
};

const openSession = (id: string, params: Json, create: boolean): Session | null => {
  const existing = sessions.get(id);
  let session: Session;
  if (existing) {
    existing.cwd = typeof params?.cwd === "string" ? params.cwd : existing.cwd;
    existing.systemPrompt = systemPromptOf(params);
    session = existing;
  } else {
    if (!SESSION_ID.test(id)) return null;
    const kept = openStore(id, create);
    if (!kept) return null;
    session = {
      id,
      cwd: typeof params?.cwd === "string" ? params.cwd : (kept.row?.cwd ?? process.cwd()),
      systemPrompt: systemPromptOf(params),
      instructions: kept.instructions,
      model: availableModels().some((model) => model.modelId === kept.row?.model) ? kept.row!.model! : (availableModels()[0]?.modelId ?? ""),
      inbox: [],
      running: false,
      abort: new AbortController(),
      used: kept.row?.used ?? 0,
      calls: 0,
      store: kept.store,
    };
    sessions.set(id, session);
  }
  session.store.save(session.model, session.used, session.cwd);
  mcpRoot = session.cwd;
  void mcp();
  return session;
};

const whole = (inbox: Inbound[]): boolean => inbox.length > 0 && !inbox.at(-1)!.text.endsWith(CONTINUED);
const TIER_NAMES_BY_ID: Record<string, string> = { "g1-ultra-tier": "Google AI Ultra", "g1-pro-tier": "Google AI Pro", "g1-plus-tier": "Google AI Plus" };
const sessionResult = (session: Session) => {
  const tier = readScript()?.antigravity?.tier;
  return {
    sessionId: session.id,
    models: { availableModels: availableModels(), currentModelId: session.model },
    ...(tier ? { _meta: { antigravity: { tier: { id: tier, name: TIER_NAMES_BY_ID[tier] ?? tier, upgradeUri: "" } } } } : {}),
  };
};

const baseModel = (id: string) => id.replace(/-(?:minimal|low|medium|high|xhigh)$/u, "");

const configOptions = (session: Session) => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: baseModel(session.model),
    options: [...new Set(availableModels().map((model) => baseModel(model.modelId)))].map((model) => ({ value: model, name: modelName(model) })),
  },
];

const textOf = (prompt: unknown): string =>
  (Array.isArray(prompt) ? prompt : [])
    .map((part: Json) => (part?.type === "text" && typeof part.text === "string" ? part.text : part?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");

const stream = (session: Session, kind: "agent_message_chunk" | "agent_thought_chunk", text: string) => {
  for (const piece of text.match(/[\s\S]{1,48}(?:\s|$)|[\s\S]{1,48}/gu) ?? []) {
    update(session.id, { sessionUpdate: kind, content: { type: "text", text: piece } });
  }
  session.used += Math.ceil(text.length / 4);
};

const THINKING_BEAT_MS = 1_000;

// A long think, as a slow model gives: a thought chunk a second, so the engine sees it working, until `ms` or a stop.
const thinkFor = async (session: Session, ms: number, signal: AbortSignal) => {
  const until = Date.now() + ms;
  while (!signal.aborted && Date.now() < until) {
    update(session.id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking. " } });
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(THINKING_BEAT_MS, Math.max(0, until - Date.now())));
      signal.addEventListener("abort", done, { once: true });
    });
  }
};

type Called = { text: string; isError: boolean };

const callTool = async (session: Session, tool: StandInTool, known: McpTool[], native: string[], signal: AbortSignal): Promise<Called> => {
  const requested = tool.name;
  const listed =
    known.find((entry) => entry.name === requested) ?? known.find((entry) => `mcp_${entry.server}_${entry.name}` === requested);
  const wire = listed ? `mcp_${listed.server}_${listed.name}` : requested;
  const toolArgs = tool.args ?? {};
  const shown = { ...toolArgs, toolSummary: `Stand-in call to ${listed?.name ?? requested}` };
  const toolCallId = `call_${BigInt(`0x${crypto.randomBytes(8).toString("hex")}`).toString()}`;
  const call = { toolCallId, name: wire, args: shown, kind: "other", title: `Run ${wire}`, rawInput: shown };
  const finished = (text: string, isError: boolean): Called => {
    update(session.id, {
      sessionUpdate: "tool_call_update",
      ...call,
      status: isError ? "failed" : "completed",
      rawOutput: text,
      content: [{ type: "content", content: { type: "text", text } }],
    });
    session.used += Math.ceil(text.length / 4);
    return { text, isError };
  };
  update(session.id, { sessionUpdate: "tool_call", ...call, status: "in_progress" });
  if (!listed) {
    const hooked = await preToolUse(requested, toolArgs);
    if (hooked.denied) return finished(hooked.denied, true);
    if (!native.includes(requested) && !hooked.matched) return finished(`Tool ${requested} not found.`, true);
    return finished(`The stand-in doesn't run Antigravity's own tool ${requested}; script one of Stella's tools instead.`, true);
  }
  update(session.id, { sessionUpdate: "tool_call_update", ...call, status: "pending" });
  if (!skipPermissions) {
    const answer = await askClient(
      "session/request_permission",
      {
        sessionId: session.id,
        toolCall: { sessionUpdate: "tool_call", ...call, status: "pending" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
      signal,
    ).catch(() => undefined);
    const outcome = answer?.result?.outcome;
    if (outcome?.outcome !== "selected" || outcome.optionId !== "allow") {
      return finished(`The user denied permission to run ${wire}.`, true);
    }
  }
  update(session.id, { sessionUpdate: "tool_call_update", ...call, status: "in_progress" });
  const { servers } = await mcp();
  const server = servers.get(listed.server)!;
  try {
    const result = await server.request(
      "tools/call",
      {
        _meta: {
          "antigravity.google/artifacts_dir": path.join(geminiDir, "antigravity-acp", "brain", session.id),
          "antigravity.google/conversation_id": session.id,
          "antigravity.google/root_conversation_id": session.id,
          progressToken: `${crypto.randomUUID()}:${++session.calls}`,
        },
        name: listed.name,
        arguments: toolArgs,
      },
      signal,
    );
    const text = (Array.isArray(result.content) ? result.content : [])
      .map((part: Json) => (part?.type === "text" ? String(part.text ?? "") : part?.type === "image" ? "[image]" : ""))
      .filter(Boolean)
      .join("\n");
    return finished(text, result.isError === true);
  } catch (error) {
    return finished(error instanceof Error ? error.message : String(error), true);
  }
};

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 };

const run = async (session: Session) => {
  session.running = true;
  const signal = session.abort.signal;
  let open: unknown[] = [];
  try {
    update(session.id, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    update(session.id, { sessionUpdate: "usage_update", used: session.used, size: CONTEXT_SIZE });
    trigger: while (whole(session.inbox) && !signal.aborted) {
      const taken = session.inbox.splice(0);
      for (const id of open) reply(id, { stopReason: "end_turn", usage: ZERO_USAGE });
      open = taken.map((message) => message.id);
      for (const id of open.slice(0, -1)) reply(id, { stopReason: "end_turn", usage: ZERO_USAGE });
      open = open.slice(-1);
      const received = taken.map((message) => (message.text.endsWith(CONTINUED) ? message.text.slice(0, -CONTINUED.length) : `${message.text}\n`)).join("").trimEnd();
      session.used += Math.ceil(received.length / 4);
      session.store.note("user", received);
      const given = STELLA_INSTRUCTIONS.exec(received);
      if (given) session.instructions = given[1]!;
      const trigger = given ? received.replace(given[0], "") : received;
      const system = [session.systemPrompt, session.instructions].filter(Boolean).join("\n\n");
      let result = "";
      for (let step = 0; !signal.aborted; step += 1) {
        const answer = standInAnswer({ script: readScript(), trigger, system, stepIndex: step, result });
        const tools = answer.step.tools ?? [];
        log(
          `${STAND_IN_LOG_PREFIX} engine=antigravity model=${session.model} rule=${answer.rule ?? "fallback"} step=${step} tools=${tools.map((tool) => tool.name).join(",") || "-"} session=${session.id}`,
        );
        if (answer.step.delayMs) await thinkFor(session, answer.step.delayMs, signal);
        if (signal.aborted) break trigger;
        if (answer.step.failure) {
          // agy 1.5.25 ends a failed turn (its model call, network or executor gave up) with its own warning line
          // and an end_turn that carries no usage.
          update(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n⚠ ${answer.step.failure}\n` } });
          session.store.note("agent", `⚠ ${answer.step.failure}`);
          for (const id of open) reply(id, { stopReason: "end_turn" });
          open = [];
          break trigger;
        }
        if (answer.step.thinking) stream(session, "agent_thought_chunk", answer.step.thinking);
        if (answer.step.text) stream(session, "agent_message_chunk", answer.step.text);
        if (answer.step.text || tools.length) session.store.note("agent", [answer.step.text ?? "", ...tools.map((tool) => `[${tool.name}]`)].filter(Boolean).join("\n"));
        update(session.id, { sessionUpdate: "usage_update", used: session.used, size: CONTEXT_SIZE });
        if (tools.length === 0) break;
        const { tools: known } = await mcp();
        const native = profileTools();
        const results = await Promise.all(tools.map((tool) => callTool(session, tool, known, native, signal)));
        result = results.at(-1)?.text ?? "";
        update(session.id, { sessionUpdate: "usage_update", used: session.used, size: CONTEXT_SIZE });
        if (whole(session.inbox)) continue trigger;
      }
    }
  } catch (error) {
    log(`[stand-in agy] turn failed: ${error instanceof Error ? error.stack : String(error)}`);
  } finally {
    const stopReason = signal.aborted ? "cancelled" : "end_turn";
    for (const id of open) reply(id, { stopReason, usage: ZERO_USAGE });
    if (signal.aborted) for (const message of session.inbox.splice(0)) reply(message.id, { stopReason: "cancelled", usage: ZERO_USAGE });
    if (signal.aborted) session.abort = new AbortController();
    session.store.save(session.model, session.used, session.cwd);
    session.running = false;
  }
};

const handle = (message: Json) => {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          load_session: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} },
          session_capabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} },
          auth: { logout: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
        agentInfo: { name: "Antigravity ACP Server (Stella stand-in)", version: STAND_IN_AGY_VERSION },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" }],
      });
    case "authenticate":
    case "logout":
      return reply(id, {});
    case "session/list": {
      const kept = (() => {
        try {
          return readdirSync(conversationsDir).flatMap((name) => (name.endsWith(".db") ? [name.slice(0, -3)] : []));
        } catch {
          return [];
        }
      })();
      const ids = [...new Set([...sessions.keys(), ...kept])];
      return reply(id, { sessions: ids.map((sessionId) => ({ sessionId, cwd: sessions.get(sessionId)?.cwd ?? process.cwd() })) });
    }
    case "session/new":
      return reply(id, sessionResult(openSession(crypto.randomUUID(), params ?? {}, true)!));
    case "session/resume":
    case "session/load": {
      if (typeof params?.sessionId !== "string" || !params.sessionId) return replyError(id, -32602, "sessionId is required");
      const session = openSession(params.sessionId, params, false);
      if (!session) return replyError(id, -32602, `Session not found: ${params.sessionId}`);
      return reply(id, sessionResult(session));
    }
    case "session/set_model": {
      const session = sessions.get(params?.sessionId);
      if (!session) return replyError(id, -32602, "Unknown session");
      if (!availableModels().some((model) => model.modelId === params.modelId)) return replyError(id, -32602, `Unknown model ID: ${params.modelId}`);
      session.model = params.modelId;
      session.store.save(session.model, session.used, session.cwd);
      return reply(id, {});
    }
    case "session/set_config_option":
    case "session/set_mode":
      return reply(id, {});
    case "session/close": {
      const session = sessions.get(params?.sessionId);
      session?.abort.abort();
      sessions.delete(params?.sessionId);
      session?.store.close();
      return reply(id, {});
    }
    case "session/cancel":
      sessions.get(params?.sessionId)?.abort.abort();
      return;
    case "session/prompt": {
      const session = sessions.get(params?.sessionId);
      if (!session) return replyError(id, -32602, "Unknown session");
      session.inbox.push({ id, text: textOf(params.prompt) });
      if (!session.running && whole(session.inbox) && exhausted(session.model)) {
        log(`${STAND_IN_LOG_PREFIX} engine=antigravity quota-exhausted model=${session.model} session=${session.id}`);
        for (const message of session.inbox.splice(0)) {
          session.store.note("user", message.text);
          replyError(message.id, -32603, QUOTA_EXHAUSTED);
        }
        return;
      }
      if (!session.running && whole(session.inbox)) void run(session);
      return;
    }
    default:
      if (id !== undefined) replyError(id, -32601, `Method not found: ${String(method)}`);
  }
};

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => {
  input += data;
  for (let newline = input.indexOf("\n"); newline >= 0; newline = input.indexOf("\n")) {
    const line = input.slice(0, newline).trim();
    input = input.slice(newline + 1);
    if (!line) continue;
    let message: Json;
    try {
      message = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    if (message.method) handle(message);
    else if (message.id !== undefined) {
      const waiting = clientWaits.get(String(message.id));
      clientWaits.delete(String(message.id));
      waiting?.(message);
    }
  }
});
process.stdin.on("end", () => {
  for (const session of sessions.values()) {
    session.abort.abort();
    session.store.close();
  }
  void mcpStart?.then(({ servers }) => {
    for (const server of servers.values()) server.child.stdin?.end();
  });
  setTimeout(() => process.exit(0), 200);
});