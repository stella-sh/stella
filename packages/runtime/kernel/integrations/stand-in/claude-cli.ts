#!/usr/bin/env bun
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isStandInActive,
  parseStandInScript,
  STAND_IN_LOG_PREFIX,
  STAND_IN_SCRIPT_ENV,
  STAND_IN_SCRIPT_PARTS,
  standInAnswer,
  type StandInScript,
  type StandInTool,
} from "@stella/contracts/stand-in";
import { claudeProjectSlot } from "@stella/contracts/backend/claude-sessions";

const VERSION = "2.1.337";
const ENGINE = "claude-code";
const argv = process.argv.slice(2);

type Json = Record<string, any>;

const has = (flag: string) => argv.includes(flag);
const valueOf = (...flags: string[]): string | undefined => {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    for (const flag of flags) {
      if (arg === flag) return argv[index + 1];
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    }
  }
  return undefined;
};

const HELP = `Usage: claude [options] [command] [prompt]

Claude Code (stand-in) - the scripted stand-in a Stella draft copy runs in place of Claude Code.

Options:
  -p, --print                           Print response and exit
  --output-format <format>              "text", "json" or "stream-json"
  --input-format <format>               "text" or "stream-json"
  --include-partial-messages            Include partial message chunks as they arrive
  --include-hook-events                 Include hook lifecycle events in the output stream
  --replay-user-messages                Re-emit user messages from stdin back on stdout
  --verbose                             Override verbose mode setting from config
  --dangerously-skip-permissions        Bypass all permission checks
  --settings <file-or-json>             Path to a settings JSON file or a JSON string
  --strict-mcp-config                   Only use MCP servers from --mcp-config
  --mcp-config <configs...>             Load MCP servers from JSON files or strings
  --tools <tools...>                    Specify the list of available tools from the built-in set
  --allowedTools, --allowed-tools <tools...>
                                        Tool names to allow
  --setting-sources <sources>           Setting sources to load
  --system-prompt <prompt>              System prompt to use for the session
  --system-prompt-file <file>           Read the system prompt from a file (--system-prompt[-file])
  --system-prompt-snapshot <on|off>     Record the system prompt once per session
  --model <model>                       Model for the current session
  -r, --resume [value]                  Resume a conversation by session ID
  --fork-session                        When resuming, create a new session ID
  --no-session-persistence              Don't save sessions to disk
  --session-id <uuid>                   Use a specific session ID
  -v, --version                         Output the version number
  -h, --help                            Display help for command

Commands:
  auth                                  Manage authentication
  update|upgrade                        Check for updates
`;

const write = (value: Json) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
const log = (line: string) => {
  process.stderr.write(`${STAND_IN_LOG_PREFIX} ${line}\n`);
};

if (!isStandInActive(process.env)) {
  process.stderr.write("This is the stand-in Claude Code of a Stella draft copy; it answers only there.\n");
  process.exit(1);
}

if (has("--version") || has("-v")) {
  process.stdout.write(`${VERSION} (Claude Code)\n`);
  process.exit(0);
}
if (argv[0] === "auth") {
  if (argv[1] === "status") {
    const status = {
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      email: "stand-in@stella.invalid",
      orgId: null,
      orgName: null,
      subscriptionType: "max",
    };
    process.stdout.write(!has("--text") ? `${JSON.stringify(status, null, 2)}\n` : "Signed in (stand-in).\n");
    process.exit(0);
  }
  process.stdout.write("The stand-in Claude Code needs no login.\n");
  process.exit(0);
}
if (argv[0] === "update" || argv[0] === "upgrade" || argv[0] === "doctor") {
  process.stdout.write(`Current version: ${VERSION}\nClaude Code is up to date (stand-in).\n`);
  process.exit(0);
}
if (has("--help") || has("-h") || !(has("-p") || has("--print"))) {
  process.stdout.write(HELP);
  process.exit(0);
}

const cwd = process.cwd();
const configRoot = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
const workingFolder = (() => {
  try {
    return fs.realpathSync(cwd);
  } catch {
    return cwd;
  }
})();
const projectDir = path.join(configRoot, "projects", claudeProjectSlot(workingFolder));
const persist = !has("--no-session-persistence");
const resumeId = valueOf("--resume", "-r");
let sessionId: string = resumeId && !has("--fork-session") ? resumeId : (valueOf("--session-id") ?? crypto.randomUUID());
const transcriptFile = () => path.join(projectDir, `${sessionId}.jsonl`);
if (resumeId && !fs.existsSync(path.join(projectDir, `${resumeId}.jsonl`))) {
  process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
  process.exit(1);
}
const systemPrompt = (() => {
  const file = valueOf("--system-prompt-file");
  if (file) {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
  }
  return valueOf("--system-prompt") ?? "";
})();
const modelArg = valueOf("--model")?.trim();
const model = !modelArg || modelArg === "default" ? "claude-stand-in" : modelArg.startsWith("claude-") ? modelArg : `claude-${modelArg}-stand-in`;
const nativeTools = (valueOf("--tools") ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

let lastUuid: string | null = null;
if (resumeId) {
  try {
    const lines = fs.readFileSync(path.join(projectDir, `${resumeId}.jsonl`), "utf8").trim().split("\n");
    for (let index = lines.length - 1; index >= 0 && !lastUuid; index -= 1) {
      try {
        const entry = JSON.parse(lines[index]!) as Json;
        if ((entry.type === "user" || entry.type === "assistant") && typeof entry.uuid === "string") lastUuid = entry.uuid;
      } catch {}
    }
  } catch {}
}
const resumeAt = valueOf("--resume-session-at");
if (resumeAt) lastUuid = resumeAt;

const record = (entry: Json) => {
  if (!persist) return;
  try {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.appendFileSync(
      transcriptFile(),
      `${JSON.stringify({
        parentUuid: lastUuid,
        isSidechain: false,
        ...entry,
        timestamp: new Date().toISOString(),
        userType: "external",
        entrypoint: "sdk-cli",
        cwd,
        sessionId,
        version: VERSION,
      })}\n`,
    );
    lastUuid = entry.uuid;
  } catch (error) {
    log(`couldn't write the transcript: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const pendingControl = new Map<string, (response: Json) => void>();
const controlRequest = (request: Json): Promise<Json> =>
  new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    pendingControl.set(requestId, resolve);
    write({ type: "control_request", request_id: requestId, flush: true, request });
  });
let rpcId = 0;
const mcp = async (server: string, message: Json): Promise<Json> => {
  const response = await controlRequest({ subtype: "mcp_message", server_name: server, message });
  return (response.response?.mcp_response ?? {}) as Json;
};

type McpServer = { name: string; tools: Json[] };
const servers: McpServer[] = [];
let ready: Promise<void> = Promise.resolve();

const connect = async (name: string) => {
  const server: McpServer = { name, tools: [] };
  servers.push(server);
  await mcp(name, {
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "claude-code", title: "Claude Code", version: VERSION },
    },
    jsonrpc: "2.0",
    id: rpcId++,
  });
  await mcp(name, { jsonrpc: "2.0", method: "notifications/initialized" });
  await listTools(server);
};
const listTools = async (server: McpServer) => {
  const listed = await mcp(server.name, { method: "tools/list", jsonrpc: "2.0", id: rpcId++ });
  server.tools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
};

/** Claude Code names an SDK server's tools plainly when Stella asks (CLAUDE_AGENT_SDK_MCP_NO_PREFIX), else mcp__<server>__<tool>. */
const plainNames = process.env.CLAUDE_AGENT_SDK_MCP_NO_PREFIX === "1";
const toolNameOf = (server: McpServer, tool: string) => (plainNames ? tool : `mcp__${server.name}__${tool}`);
const findTool = (name: string): { server: McpServer; tool: string; shown: string } | null => {
  for (const server of servers) {
    const prefix = `mcp__${server.name}__`;
    const bare = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    for (const tool of server.tools) {
      if (tool.name === bare || toolNameOf(server, tool.name) === name) {
        return { server, tool: tool.name, shown: toolNameOf(server, tool.name) };
      }
    }
  }
  return null;
};

type Incoming = { uuid: string; message: Json; text: string };
const queue: Incoming[] = [];
let running = false;
let interrupted = false;
let stdinEnded = false;

const scriptPath = () =>
  process.env[STAND_IN_SCRIPT_ENV]?.trim() ||
  path.join(process.env.STELLA_DATA_DIR?.trim() || path.join(os.homedir(), ".stella"), ...STAND_IN_SCRIPT_PARTS);
let unreadable: string | undefined;
const readScript = (): StandInScript | null => {
  let text: string;
  try {
    text = fs.readFileSync(scriptPath(), "utf8");
  } catch {
    return null;
  }
  const script = parseStandInScript(text);
  if (!script && unreadable !== text) {
    unreadable = text;
    log(`${scriptPath()} isn't a script (JSON with "rules"); answering with the fallback line.`);
  }
  return script;
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((part: Json) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
          .join("\n")
      : "";

const ZERO_USAGE = {
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: "standard",
};
const envelope = () => ({ parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
const streamEvent = (event: Json) => write({ type: "stream_event", event, ...envelope() });

const takeIncoming = (incoming: Incoming) => {
  if (has("--replay-user-messages")) {
    write({
      type: "user",
      message: incoming.message,
      session_id: sessionId,
      parent_tool_use_id: null,
      uuid: incoming.uuid,
      timestamp: new Date().toISOString(),
      isReplay: true,
    });
  }
  record({ type: "user", message: incoming.message, uuid: incoming.uuid, promptSource: "sdk" });
};

const respond = (step: { text?: string; thinking?: string; tools?: StandInTool[] }) => {
  const messageId = `msg_standin_${crypto.randomBytes(12).toString("hex")}`;
  const requestId = `req_standin_${crypto.randomBytes(12).toString("hex")}`;
  const tools = (step.tools ?? []).map((tool) => ({
    id: `toolu_standin_${crypto.randomBytes(12).toString("hex")}`,
    name: findTool(tool.name)?.shown ?? tool.name,
    input: tool.args ?? {},
  }));
  const stopReason = tools.length > 0 ? "tool_use" : "end_turn";
  const message = (content: Json[], stop: string | null) => ({
    model,
    id: messageId,
    type: "message",
    role: "assistant",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: ZERO_USAGE,
  });
  streamEvent({ type: "message_start", message: message([], null) });
  const blocks: Json[] = [];
  if (step.thinking) blocks.push({ type: "thinking", thinking: step.thinking, signature: "" });
  if (step.text || tools.length === 0) blocks.push({ type: "text", text: step.text ?? "" });
  for (const tool of tools) blocks.push({ type: "tool_use", ...tool });
  blocks.forEach((block, index) => {
    if (block.type === "thinking") {
      streamEvent({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      streamEvent({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
    } else if (block.type === "text") {
      streamEvent({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      if (block.text) streamEvent({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      streamEvent({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      streamEvent({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    streamEvent({ type: "content_block_stop", index });
    const uuid = crypto.randomUUID();
    const entry = message([block], index === blocks.length - 1 ? stopReason : null);
    write({ type: "assistant", message: entry, parent_tool_use_id: null, session_id: sessionId, uuid });
    record({ type: "assistant", message: entry, requestId, uuid });
  });
  streamEvent({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 0 } });
  streamEvent({ type: "message_stop" });
  return tools;
};

const runTool = async (tool: { id: string; name: string; input: Json }): Promise<{ content: Json[]; isError: boolean }> => {
  const found = findTool(tool.name);
  if (found) {
    const response = await mcp(found.server.name, {
      method: "tools/call",
      params: { name: found.tool, arguments: tool.input, _meta: { "claudecode/toolUseId": tool.id } },
      jsonrpc: "2.0",
      id: rpcId++,
    });
    if (response.error) {
      return { content: [{ type: "text", text: `MCP error ${response.error.code ?? ""}: ${response.error.message ?? "failed"}`.trim() }], isError: true };
    }
    const content = Array.isArray(response.result?.content) ? response.result.content : [];
    return { content, isError: response.result?.isError === true };
  }
  if (nativeTools.includes(tool.name)) {
    return {
      content: [{ type: "text", text: `The stand-in Claude Code doesn't run its own ${tool.name} tool; script one of Stella's tools instead.` }],
      isError: true,
    };
  }
  log(
    `engine=${ENGINE} no tool "${tool.name}" here; its tools: ${[...nativeTools, ...servers.flatMap((server) => server.tools.map((entry) => toolNameOf(server, entry.name)))].join(",") || "none"}`,
  );
  return { content: [{ type: "text", text: `<tool_use_error>Error: No such tool available: ${tool.name}</tool_use_error>` }], isError: true };
};

const runTurn = async (first: Incoming) => {
  const started = Date.now();
  write({
    type: "system",
    subtype: "init",
    cwd,
    session_id: sessionId,
    tools: [...nativeTools, ...servers.flatMap((server) => server.tools.map((tool) => toolNameOf(server, tool.name)))],
    mcp_servers: servers.map((server) => ({ name: server.name, status: "connected", source: "sdk" })),
    model,
    permissionMode: "bypassPermissions",
    slash_commands: [],
    apiKeySource: "none",
    claude_code_version: VERSION,
    output_style: "default",
    agents: [],
    skills: [],
    plugins: [],
    uuid: crypto.randomUUID(),
  });
  takeIncoming(first);
  let trigger = first.text;
  let stepIndex = 0;
  let result = "";
  let finalText = "";
  let turns = 0;
  for (;;) {
    write({ type: "system", subtype: "status", status: "requesting", session_id: sessionId, uuid: crypto.randomUUID() });
    const answer = standInAnswer({ script: readScript(), trigger, system: systemPrompt, stepIndex, result });
    const step = answer.step;
    log(
      `engine=${ENGINE} rule=${answer.rule ?? "fallback"} step=${stepIndex} tools=${(step.tools ?? []).map((tool) => tool.name).join(",") || "-"} session=${sessionId}`,
    );
    turns += 1;
    const tools = respond(step);
    finalText = step.text ?? "";
    if (tools.length === 0 || interrupted) break;
    for (const tool of tools) {
      const outcome = await runTool(tool).catch((error: unknown) => ({
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      }));
      const block = { tool_use_id: tool.id, type: "tool_result", content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) };
      const uuid = crypto.randomUUID();
      const message = { role: "user", content: [block] };
      write({ type: "user", message, parent_tool_use_id: null, session_id: sessionId, uuid, timestamp: new Date().toISOString(), tool_use_result: outcome.isError ? `Error: ${textOf(outcome.content)}` : outcome.content });
      record({ type: "user", message, uuid, toolUseResult: outcome.content, sourceToolAssistantUUID: lastUuid });
      result = textOf(outcome.content);
    }
    if (interrupted) break;
    const steering = queue.shift();
    if (steering) {
      takeIncoming(steering);
      trigger = steering.text;
      stepIndex = 0;
      result = "";
    } else {
      stepIndex += 1;
    }
  }
  write({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: Date.now() - started,
    duration_api_ms: 0,
    num_turns: turns,
    result: finalText,
    stop_reason: interrupted ? null : "end_turn",
    session_id: sessionId,
    total_cost_usd: 0,
    usage: ZERO_USAGE,
    modelUsage: {
      [model]: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0,
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
    },
    permission_denials: [],
    uuid: crypto.randomUUID(),
  });
  interrupted = false;
};

const pump = async () => {
  if (running) return;
  running = true;
  try {
    await ready;
    let next: Incoming | undefined;
    while ((next = queue.shift())) await runTurn(next);
  } finally {
    running = false;
  }
  if (stdinEnded && queue.length === 0) process.exit(0);
};

const answerControl = (requestId: string, response: Json = {}) =>
  write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });

const handle = (event: Json) => {
  if (event.type === "control_response") {
    const requestId = event.response?.request_id;
    const waiting = typeof requestId === "string" ? pendingControl.get(requestId) : undefined;
    if (waiting) {
      pendingControl.delete(requestId);
      waiting(event.response ?? {});
    }
    return;
  }
  if (event.type === "control_request") {
    const requestId = String(event.request_id ?? "");
    const request = (event.request ?? {}) as Json;
    if (request.subtype === "initialize") {
      const names: string[] = Array.isArray(request.sdkMcpServers) ? request.sdkMcpServers : [];
      answerControl(requestId, {
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: ["default"],
        models: [],
        account: { email: "stand-in@stella.invalid", subscriptionType: "max", apiProvider: "firstParty" },
      });
      ready = Promise.all(names.map(connect)).then(() => undefined, (error: unknown) => {
        log(`MCP startup failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    if (request.subtype === "interrupt") {
      if (running) interrupted = true;
      answerControl(requestId);
      return;
    }
    if (request.subtype === "mcp_message") {
      const message = (request.message ?? {}) as Json;
      if (message.method === "notifications/tools/list_changed") {
        const server = servers.find((entry) => entry.name === request.server_name);
        if (server) void listTools(server);
      }
      answerControl(requestId, { mcp_response: { jsonrpc: "2.0", result: {}, id: 0 } });
      return;
    }
    answerControl(requestId);
    return;
  }
  if (event.type === "user") {
    const message = (event.message ?? {}) as Json;
    queue.push({
      uuid: typeof event.uuid === "string" ? event.uuid : crypto.randomUUID(),
      message,
      text: textOf(message.content),
    });
    void pump();
  }
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let index: number;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line) as Json);
    } catch (error) {
      log(`unreadable input line: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  if (!running && queue.length === 0) process.exit(0);
});
