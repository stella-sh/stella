import "@stella/node-shared/shared/http-proxy.js";
import * as Effect from "effect/Effect";
import { readFile, rm } from "node:fs/promises";
import {
  parseAttachedToolHostInput,
  runAttachedToolHost,
  writeAttachedToolDaemonIdentity,
} from "./attached-tool-host.js";
import { attachedToolPathsForDirectory } from "./attached-tool-protocol.js";

export const runAttachedToolHostCli = async (
  argv: readonly string[],
): Promise<void> => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => {
      console.error(`attached tool host received ${signal}`);
      process.exit(1);
    });
  }
  process.on("uncaughtException", (error) => {
    console.error(
      `attached tool host crashed: ${String(error?.stack ?? error)}`,
    );
    process.exit(1);
  });
  process.on("unhandledRejection", (error) => {
    console.error(
      `attached tool host rejected: ${String((error as { stack?: string })?.stack ?? error)}`,
    );
    process.exit(1);
  });
  const directoryFlag = argv.indexOf("--dir");
  const directory =
    directoryFlag >= 0 ? argv[directoryFlag + 1] : undefined;
  if (!directory) throw new Error("Attached tool host requires --dir.");
  const paths = attachedToolPathsForDirectory(directory);
  await writeAttachedToolDaemonIdentity(paths);
  const raw = await readFile(paths.hostInput, "utf8");
  await rm(paths.hostInput, { force: true });
  let report: unknown;
  try {
    report = await Effect.runPromise(
      runAttachedToolHost(
        parseAttachedToolHostInput(JSON.parse(raw) as unknown),
        paths,
      ),
    );
  } catch (error) {
    console.error(
      `attached tool host failed: ${String((error as { stack?: string })?.stack ?? error)}`,
    );
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
};
