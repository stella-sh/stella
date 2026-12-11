import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isolateToolProcessLaunch } from "./process-isolation.js";
import type { ToolProcessIdentity } from "./types.js";
import { writeWorkspaceBytesNoFollow } from "./workspace-file-boundary.js";

// An entry of its own in the cloud executor's bundle (cloud-builder scripts/sandbox-code.mjs), beside this module's chunk.
const writerScript = (): string => fileURLToPath(new URL("./identity-file-write-cli.ts", import.meta.url));

/**
 * Writes a workspace file from a child running as `identity`, with the same no-follow walk: for a folder (the Drive
 * view) whose filesystem lets only the task's user write, which this process (root in the cloud) is not.
 */
export const writeWorkspaceFileAsIdentity = async (
  filePath: string,
  workspaceRoot: string,
  content: string,
  identity: ToolProcessIdentity,
): Promise<void> => {
  const launch = isolateToolProcessLaunch({
    command: process.execPath,
    commandArgs: [writerScript(), filePath, workspaceRoot],
    identity,
  });
  const child = spawn(launch.command, launch.args, {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", HOME: identity.home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = `${stdout}${chunk.toString()}`.slice(-8_000);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-4_000);
  });
  child.stdin.on("error", () => undefined);
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  child.stdin.end(Buffer.from(content, "utf8"));
  const code = await exited;
  const answer = (() => {
    try {
      return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { ok?: boolean; error?: string; code?: string };
    } catch {
      return null;
    }
  })();
  if (code === 0 && answer?.ok === true) return;
  const error = new Error(answer?.error ?? (stderr.trim() || `The file writer exited ${code ?? "unexpectedly"}.`));
  if (answer?.code) (error as NodeJS.ErrnoException).code = answer.code;
  throw error;
};

/** The child: the file's bytes on stdin, one JSON line out. */
export const runIdentityFileWriteCli = async (argv: readonly string[]): Promise<void> => {
  const [filePath, workspaceRoot] = argv.slice(2);
  try {
    if (!filePath || !workspaceRoot) throw new Error("The file writer needs a path and a workspace root.");
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    await writeWorkspaceBytesNoFollow(filePath, workspaceRoot, Buffer.concat(chunks));
    process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: failure?.message ?? String(error), ...(failure?.code ? { code: failure.code } : {}) })}\n`,
    );
    process.exitCode = 1;
  }
};
