import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isOpenCodeModelId, type OpenCodeStatus } from "@stella/contracts/opencode-cli";

const run = promisify(execFile);
const absent: OpenCodeStatus = { installed: false, signedIn: false, models: [] };

export const openCodeCliEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
});

const readCli = async (executable: string, args: string[]) => {
  const { stdout } = await run(executable, args, {
    cwd: homedir(), env: openCodeCliEnv(), timeout: 12_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
  });
  return stdout.trim();
};

export const findOpenCodeCli = async (): Promise<string | undefined> => {
  const paths = [
    (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter),
    join(homedir(), ".opencode", "bin"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ];
  const seen = new Set<string>();
  for (const path of paths) {
    if (!path) continue;
    const executable = Bun.which("opencode", { PATH: path });
    if (!executable || seen.has(executable)) continue;
    seen.add(executable);
    if (await compatible(executable)) return executable;
  }
  return undefined;
};

const compatible = async (executable: string): Promise<boolean> => {
  const version = await readCli(executable, ["--version"]).catch(() => "");
  const match = /^(?:opencode )?v?(\d+)\.(\d+)\.(\d+)/iu.exec(version);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 2 || (major === 2 && (minor > 5 || (minor === 5 && patch >= 1)));
};

const discover = async (): Promise<OpenCodeStatus> => {
  const executable = await findOpenCodeCli();
  if (!executable) return absent;
  // Use OpenCode's own plugin-aware listing, not its cold API snapshot or the user's background server.
  const output = await readCli(executable, ["models", "--standalone"]).catch(() => "");
  const ids = [...new Set(output.split(/\r?\n/u).filter(isOpenCodeModelId))];
  const models = ids.map((id) => ({ id, name: id.slice(id.indexOf("/") + 1) }));
  let signedIn = false;
  if (models.length) {
    try {
      const auth: unknown = JSON.parse(await readCli(executable, ["auth", "list", "--standalone", "--format", "json"]));
      signedIn = Array.isArray(auth) && auth.some((entry) =>
        // OpenCode uses the first connection even when other saved sign-ins exist.
        Array.isArray(entry?.connections) && entry.connections[0] && entry.connections[0].status?.status !== "needs_auth" &&
        models.some(({ id }) => id.startsWith(`${entry.id}/`) || (entry.id === "opencode" && id.startsWith("opencode-go/"))),
      );
    } catch {
      // An anonymous Zen catalog does not imply a connected account.
    }
  }
  return { installed: true, signedIn, models };
};

let cached: OpenCodeStatus = absent;
let refreshAt = 0;
let pending: Promise<OpenCodeStatus> | undefined;
let notifyPresence: (() => void) | undefined;

export const openCodeStatus = (refresh = false): Promise<OpenCodeStatus> => {
  if (!refresh && Date.now() < refreshAt) return Promise.resolve(cached);
  return pending ??= discover().catch(() => absent).then((next) => {
    const changed = JSON.stringify(cached) !== JSON.stringify(next);
    cached = next;
    refreshAt = Date.now() + (next.models.length ? 300_000 : 30_000);
    pending = undefined;
    if (changed) notifyPresence?.();
    return next;
  });
};

export const openCodePresence = (changed: () => void): OpenCodeStatus => {
  notifyPresence = changed;
  if (Date.now() >= refreshAt) void openCodeStatus();
  return cached;
};
