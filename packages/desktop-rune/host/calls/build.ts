// Builds the call page (page/main.ts) into one script. Run as a child (`bun build.ts` prints the
// bundle) so the host never loads browser code; `buildCallPage()` is the host's way to get it.

import { spawn } from "node:child_process";
import { join } from "node:path";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";

const SELF = join(import.meta.dir, "build.ts");

export const buildCallPage = () =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(bunExecutable(), [SELF], { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(new Error(`call page build failed (${code}): ${Buffer.concat(err).toString("utf8").slice(0, 2000)}`));
    });
  });

if (import.meta.main) {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "page/main.ts")], target: "browser", format: "iife", minify: true });
  if (!result.success) {
    process.stderr.write(result.logs.map(String).join("\n"));
    process.exit(1);
  }
  process.stdout.write(await result.outputs[0]!.text());
}