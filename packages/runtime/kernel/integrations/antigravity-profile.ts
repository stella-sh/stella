import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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

const NATIVE_BRIDGE_C = `#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (n == 0) return -1;
    off += (size_t)n;
  }
  return 0;
}

int main(void) {
  signal(SIGPIPE, SIG_IGN);
  const char *sock_path = getenv("${ANTIGRAVITY_MCP_SOCKET_ENV}");
  const char *token = getenv("${ANTIGRAVITY_MCP_TOKEN_ENV}");
  if (!sock_path || !sock_path[0]) return 1;

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t plen = strlen(sock_path);
  if (plen >= sizeof(addr.sun_path)) return 1;
  memcpy(addr.sun_path, sock_path, plen + 1);

  int sock = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) return 1;
  if (connect(sock, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    close(sock);
    return 1;
  }

  const char *tok = token ? token : "";
  size_t tlen = strlen(tok);
  if (tlen > 0 && write_all(sock, tok, tlen) < 0) {
    close(sock);
    return 1;
  }
  if (write_all(sock, "\\n", 1) < 0) {
    close(sock);
    return 1;
  }

  char buf[65536];
  int stdin_open = 1;
  for (;;) {
    struct pollfd fds[2];
    nfds_t nfds = 0;
    int idx_in = -1;
    if (stdin_open) {
      idx_in = (int)nfds;
      fds[nfds].fd = STDIN_FILENO;
      fds[nfds].events = POLLIN;
      fds[nfds].revents = 0;
      nfds++;
    }
    int idx_sock = (int)nfds;
    fds[nfds].fd = sock;
    fds[nfds].events = POLLIN;
    fds[nfds].revents = 0;
    nfds++;

    int rc = poll(fds, nfds, -1);
    if (rc < 0) {
      if (errno == EINTR) continue;
      close(sock);
      return 1;
    }

    if (fds[idx_sock].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = read(sock, buf, sizeof(buf));
      if (n <= 0) {
        if (n < 0 && errno == EINTR) continue;
        close(sock);
        return 0;
      }
      if (write_all(STDOUT_FILENO, buf, (size_t)n) < 0) {
        close(sock);
        return 0;
      }
    }

    if (idx_in >= 0 && (fds[idx_in].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
      if (n < 0) {
        if (errno == EINTR) continue;
        shutdown(sock, SHUT_WR);
        stdin_open = 0;
      } else if (n == 0) {
        shutdown(sock, SHUT_WR);
        stdin_open = 0;
      } else {
        if (write_all(sock, buf, (size_t)n) < 0) {
          close(sock);
          return 1;
        }
      }
    }
  }
}
`;

const NATIVE_BRIDGE_HASH = crypto.createHash("sha256").update(NATIVE_BRIDGE_C).digest("hex").slice(0, 12);
const NATIVE_BRIDGE_NAME = `stella-agy-bridge-${NATIVE_BRIDGE_HASH}`;

let cachedCompiler: string | null | undefined;
const findNativeCompiler = (): string | null => {
  if (cachedCompiler !== undefined) return cachedCompiler;
  if (process.platform === "win32") {
    cachedCompiler = null;
    return null;
  }
  for (const candidate of ["/usr/bin/cc", "/usr/bin/clang", "/usr/bin/gcc"]) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        cachedCompiler = candidate;
        return candidate;
      }
    } catch {}
  }
  cachedCompiler = null;
  return null;
};

const nativeBridgeBuilds = new Map<string, Promise<string | null>>();

const ensureNativeBridge = async (directory: string): Promise<string | null> => {
  if (process.platform === "win32") return null;
  const binDir = path.join(directory, "stella", "bin");
  const dest = path.join(binDir, NATIVE_BRIDGE_NAME);
  try {
    if (statSync(dest).isFile()) return dest;
  } catch {}
  const existing = nativeBridgeBuilds.get(dest);
  if (existing) return await existing;

  const compiler = findNativeCompiler();
  if (!compiler) return null;

  const build = (async (): Promise<string | null> => {
    await mkdir(binDir, { recursive: true });
    const tmp = `${dest}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const ok = await new Promise<boolean>((resolve) => {
      try {
        const child = spawn(compiler, ["-O2", "-Wall", "-x", "c", "-", "-o", tmp], {
          cwd: "/",
          env: { PATH: "/usr/bin:/bin" },
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(NATIVE_BRIDGE_C);
        child.once("error", () => resolve(false));
        child.once("close", (code) => resolve(code === 0));
      } catch {
        resolve(false);
      }
    });
    if (!ok) {
      await rm(tmp, { force: true }).catch(() => undefined);
      return null;
    }
    try {
      chmodSync(tmp, 0o700);
      await rename(tmp, dest);
      return dest;
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
      try {
        if (statSync(dest).isFile()) return dest;
      } catch {}
      return null;
    }
  })().finally(() => {
    nativeBridgeBuilds.delete(dest);
  });

  nativeBridgeBuilds.set(dest, build);
  return await build;
};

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
  const preparedCache = new Map<
    string,
    { names: Set<string>; mcpConfigMtimeMs: number; bridgePath: string }
  >();

  const prepare = async (stellaTools: readonly string[]): Promise<void> => {
    const directory = home();
    const config = path.join(directory, "config");
    const mcpConfig = path.join(config, "mcp_config.json");

    // Fast path: skip disk reads and JSON rewrites when profile files are unchanged and all tools are registered.
    const cached = preparedCache.get(directory);
    if (cached && stellaTools.every((tool) => cached.names.has(tool))) {
      try {
        const [cfgStat, bridgeStat] = await Promise.all([stat(mcpConfig), stat(cached.bridgePath)]);
        if (cfgStat.mtimeMs === cached.mcpConfigMtimeMs && bridgeStat.isFile()) return;
      } catch {
        // File missing or changed; rebuild below.
      }
      preparedCache.delete(directory);
    }

    const bridge = path.join(directory, "stella", "mcp-bridge.mjs");
    const [existing, nativeBridge] = await Promise.all([
      readFile(mcpConfig, "utf8").catch(() => undefined),
      ensureNativeBridge(directory),
    ]);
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
    const serverEntry = nativeBridge
      ? {
          command: nativeBridge,
          args: [] as string[],
          env: {},
          timeoutSeconds: -1,
          tools: Object.fromEntries(names.map((name) => [name, { eager: true, background: "off" }])),
        }
      : {
          command: bunExecutable(),
          args: [bridge],
          env: bunEnv,
          timeoutSeconds: -1,
          tools: Object.fromEntries(names.map((name) => [name, { eager: true, background: "off" }])),
        };
    const writes: Promise<void>[] = [
      writeIfChanged(
        mcpConfig,
        `${JSON.stringify(
          {
            ...kept,
            mcpServers: {
              ...servers,
              [ANTIGRAVITY_MCP_SERVER_NAME]: serverEntry,
            },
          },
          null,
          2,
        )}\n`,
      ),
    ];
    if (!nativeBridge) writes.push(writeIfChanged(bridge, BRIDGE_SCRIPT));
    await Promise.all(writes);
    try {
      const cfgStat = await stat(mcpConfig);
      preparedCache.set(directory, {
        names: new Set(names),
        mcpConfigMtimeMs: cfgStat.mtimeMs,
        bridgePath: nativeBridge ?? bridge,
      });
    } catch {}
  };

  return {
    prepare: (stellaTools: readonly string[]): Promise<void> => {
      const next = queue.catch(() => undefined).then(() => prepare(stellaTools));
      queue = next;
      return next;
    },
  };
};
