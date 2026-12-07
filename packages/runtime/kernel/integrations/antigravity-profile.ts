import crypto from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { bunExecutable } from "../shared/bun-executable.js";

export const ANTIGRAVITY_MCP_SERVER_NAME = "stella";
export const ANTIGRAVITY_MCP_SOCKET_ENV = "STELLA_AGY_MCP_SOCKET";
export const ANTIGRAVITY_MCP_TOKEN_ENV = "STELLA_AGY_MCP_TOKEN";

const BRIDGE_SCRIPT = `import net from "node:net";
const socket = net.createConnection(process.env.${ANTIGRAVITY_MCP_SOCKET_ENV} ?? "", () => {
  socket.write(process.env.${ANTIGRAVITY_MCP_TOKEN_ENV} + "\\n");
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(1));
process.stdin.on("end", () => socket.end());
`;

const writeIfChanged = async (target: string, contents: string): Promise<void> => {
  if ((await readFile(target, "utf8").catch(() => undefined)) === contents) return;
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
};

const knownToolNames = (config: string | undefined): string[] => {
  try {
    const tools = (JSON.parse(config ?? "") as { mcpServers?: Record<string, { tools?: Record<string, unknown> }> })
      .mcpServers?.[ANTIGRAVITY_MCP_SERVER_NAME]?.tools;
    return Object.keys(tools ?? {});
  } catch {
    return [];
  }
};

/**
 * Earlier Stella versions ran the CLI as a custom agent of their own (`config/agents/stella-*.md`, which dropped
 * Antigravity's own system prompt and kept only a few of its tools) and blocked the rest of its tools with a
 * PreToolUse hook. The CLI reads both from the profile whatever agent runs, so they are taken out of profiles that
 * still have them.
 */
const removeOwnAgentAndHook = async (directory: string): Promise<void> => {
  const config = path.join(directory, "config");
  const agents = path.join(config, "agents");
  const names = await readdir(agents).catch(() => [] as string[]);
  await Promise.all(names.filter((name) => /^stella-[0-9a-f]{8}\.md$/u.test(name)).map((name) => rm(path.join(agents, name), { force: true })));
  if (names.length > 0 && (await readdir(agents).catch(() => [""])).length === 0) await rm(agents, { recursive: true, force: true });
  const hooksFile = path.join(config, "hooks.json");
  const hooks = await readFile(hooksFile, "utf8").catch(() => undefined);
  if (hooks !== undefined) {
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(hooks) as Record<string, unknown>;
    } catch {}
    if (parsed && typeof parsed === "object" && ANTIGRAVITY_MCP_SERVER_NAME in parsed) {
      delete parsed[ANTIGRAVITY_MCP_SERVER_NAME];
      if (Object.keys(parsed).length === 0) await rm(hooksFile, { force: true });
      else await writeIfChanged(hooksFile, `${JSON.stringify(parsed, null, 2)}\n`);
    }
  }
  await rm(path.join(directory, "stella", "pre-tool-hook.mjs"), { force: true });
};

/**
 * Stella's profile for the CLI holds only what adds Stella's own tools: an MCP server in `config/mcp_config.json`
 * (Antigravity's own config for MCP servers) that reaches Stella through a socket. Antigravity's agent, system prompt
 * and tools stay as Google ships them.
 */
export const createAntigravityProfile = (home: () => string) => {
  let queue: Promise<unknown> = Promise.resolve();
  const cleaned = new Set<string>();

  const prepare = async (stellaTools: readonly string[]): Promise<void> => {
    const directory = home();
    const config = path.join(directory, "config");
    const bridge = path.join(directory, "stella", "mcp-bridge.mjs");
    const mcpConfig = path.join(config, "mcp_config.json");
    const existing = await readFile(mcpConfig, "utf8").catch(() => undefined);
    const names = [...new Set([...knownToolNames(existing), ...stellaTools])].sort();
    // Other MCP servers someone added to this profile stay; only Stella's own entry is written.
    let kept: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(existing ?? "{}") as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) kept = parsed as typeof kept;
    } catch {
      console.warn("[antigravity-cli] the profile's mcp_config.json wasn't valid JSON; writing Stella's server alone");
    }
    const servers = kept.mcpServers && typeof kept.mcpServers === "object" && !Array.isArray(kept.mcpServers) ? kept.mcpServers : {};
    const bunEnv = process.versions.bun ? {} : { ELECTRON_RUN_AS_NODE: "1" };
    if (!cleaned.has(directory)) {
      await removeOwnAgentAndHook(directory);
      cleaned.add(directory);
    }
    await Promise.all([
      writeIfChanged(bridge, BRIDGE_SCRIPT),
      writeIfChanged(
        mcpConfig,
        `${JSON.stringify(
          {
            ...kept,
            mcpServers: {
              ...servers,
              [ANTIGRAVITY_MCP_SERVER_NAME]: {
                command: bunExecutable(),
                args: [bridge],
                env: bunEnv,
                timeoutSeconds: -1,
                tools: Object.fromEntries(names.map((name) => [name, { eager: true, background: "off" }])),
              },
            },
          },
          null,
          2,
        )}\n`,
      ),
    ]);
  };

  return {
    prepare: (stellaTools: readonly string[]): Promise<void> => {
      const next = queue.catch(() => undefined).then(() => prepare(stellaTools));
      queue = next;
      return next;
    },
  };
};
