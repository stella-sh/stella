import { Effect } from "effect";
import type { Env } from "./build-session/shared/env.js";
import type { SandboxUnsavedHold } from "./sandbox-container.js";
import { TURN_BROKER_DRIVE_PATHS } from "./turn-credential-broker.js";

const routes = new Set<string>(Object.values(TURN_BROKER_DRIVE_PATHS));
const MAX_FRAME_BYTES = 16 * 1024 * 1024; // An 8 MiB inline batch, base64 and its envelope.
const failed = () => new Error("The background Drive save did not finish.");

// One request at a time, with the executable's private stdin/stdout as the only return path.
// Require both the clean-journal acknowledgement and exit 0 (including across executor upgrades).
const relay = async (
  env: Env,
  child: ExecProcess,
  hold: SandboxUnsavedHold & { since: number },
  signal: AbortSignal,
): Promise<void> => {
  if (!child.stdin || !child.stdout) throw failed();
  const { serveTurnDriveRequest } = await import("./build-session/turn-broker.js");
  const turn = {
    ownerId: hold.ownerId,
    ownerGeneration: hold.ownerGeneration,
    conversationId: hold.conversationId,
    turnId: hold.turnId,
    kind: "agent" as const,
    backgroundSave: hold.since,
  };
  const writer = child.stdin.getWriter();
  const encoder = new TextEncoder();
  const send = (value: unknown) => writer.write(encoder.encode(`${JSON.stringify(value)}\n`));
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let saved = false;
  let line = "";
  let bytes = 0;
  try {
    await send({ turnId: turn.turnId });
    for await (const chunk of child.stdout) {
      bytes += chunk.byteLength;
      if (saved || bytes > MAX_FRAME_BYTES || signal.aborted) throw failed();
      line += decoder.decode(chunk, { stream: true });
      // The peer waits for our reply before sending another frame.
      if (chunk[chunk.byteLength - 1] !== 10) continue;
      const frame = JSON.parse(line) as { saved?: boolean; route?: string; body?: Record<string, unknown> };
      line = "";
      bytes = 0;
      if (frame.saved === true) {
        saved = true;
        continue;
      }
      const { route, body } = frame;
      if (!route || !routes.has(route) || !body || typeof body !== "object" || Array.isArray(body)) throw failed();
      if (route === TURN_BROKER_DRIVE_PATHS.files) {
        if (typeof body.batchKey !== "string" || !body.batchKey.startsWith("r:")) throw failed();
        // Stable across retries, but never replay the foreground write's receipt for a later edit.
        body.batchKey = `r:late-${body.batchKey.slice(2)}`;
      }
      const response = await serveTurnDriveRequest(env, turn, route, body);
      await send({ status: response.status, text: await response.text() });
    }
    if (!saved || bytes) throw failed();
  } finally {
    void writer.close().catch(() => undefined);
  }
};

export const saveBackgroundDrive = async (
  env: Env,
  container: Container,
  hold: SandboxUnsavedHold & { since: number },
  timeoutMs: number,
): Promise<void> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(hold.since) || hold.since <= 0) throw failed();
  const save = Effect.tryPromise({
    try: async (signal) => {
      const child = await container.exec(["/opt/stella/bin/stella-executor", "--background-drive-save"], {
        cwd: "/",
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        signal,
      });
      try {
        const [code] = await Promise.all([child.exitCode, relay(env, child, hold, signal)]);
        if (code !== 0) throw failed();
      } catch {
        child.kill(9);
        throw failed();
      }
    },
    catch: failed,
  });
  // Bound even a stalled broker call. Interruption aborts Container.exec; never surface pipe contents.
  await Effect.runPromise(Effect.timeout(save, timeoutMs)).catch(() => {
    throw failed();
  });
};
