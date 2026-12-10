import { spawn } from "node:child_process";
import { join } from "node:path";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";

const ENTRY = join(import.meta.dir, "page/main.ts");

/** The call page's script, built in a child process (Bun.build would otherwise run on the host's thread). */
export const buildCallPage = () =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(bunExecutable(), [import.meta.path], { stdio: ["ignore", "pipe", "pipe"] });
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

export const callPageHtml = (script: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Stella call</title></head><body><script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;

if (import.meta.main) {
  const result = await Bun.build({ entrypoints: [ENTRY], target: "browser", format: "iife", minify: true });
  if (!result.success) {
    process.stderr.write(result.logs.map(String).join("\n"));
    process.exit(1);
  }
  process.stdout.write(await result.outputs[0]!.text());
}