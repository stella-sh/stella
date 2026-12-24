import { OtherAccountError } from "../../shared/work-accounts.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isBlockedPath } from "../command-safety.js";
import type { ToolContext } from "../types.js";
import { toolContextHome } from "../utils.js";

export type ViewFilePublisher = (paths: string[]) => Promise<Record<string, string>>;

// Never resolve a relative link from the Stella process directory, a network
// share, or a sandbox path against the desktop user's home.
function localTarget(value: string, context: ToolContext): string | null {
  let file = value.trim();
  if (!file || /^(?:\/\/|#|\?)/u.test(file)) return null;
  if (/^file:/iu.test(file)) {
    const url = new URL(file);
    if (url.hostname) throw new Error("Not a local file");
    file = fileURLToPath(url);
  } else {
    if (/^[a-z][a-z0-9+.-]*:/iu.test(file) && !/^[a-z]:[\\/]/iu.test(file)) return null;
    if (/\$\{|\{\{/u.test(file)) return null;
    if (/%[a-f0-9]{2}/iu.test(file)) {
      try { file = decodeURIComponent(file); } catch { /* A literal percent in a filename. */ }
    }
    if (file.startsWith("~/")) file = path.join(toolContextHome(context), file.slice(2));
    if (!path.isAbsolute(file)) {
      if (!/\.[a-z0-9]{1,16}$/iu.test(file) || /[<>|?*#]/u.test(file)) return null;
      const cwd = context.agentWorkingDirectory || context.workingDirectory;
      if (!cwd || !path.isAbsolute(cwd)) throw new Error("Missing working directory");
      file = path.resolve(cwd, file);
    }
  }
  if (context.executionHost !== "device" || context.toolWorkspaceRoot || context.toolProcessIdentity ||
      /^(?:[\\/]{2}|\\)/u.test(file) || /[\u0000-\u001f\u007f]/u.test(file) || isBlockedPath(path.resolve(file), context)) {
    throw new Error("Not an owner file");
  }
  return path.resolve(file);
}

// Private previews and validation must not authorize a read or upload. The
// owner-only media host is disabled there; use inert links until actual save.
const preview: ViewFilePublisher = async (paths) => Object.fromEntries(paths.map((file) =>
  [file, `stella://drive/.linked/${"0".repeat(64)}/${encodeURIComponent(path.basename(file))}`]));

export async function linkViewFiles(
  source: string, data: unknown, context: ToolContext, publish: ViewFilePublisher,
  authored?: (start: number, end: number) => boolean, validateOnly = false,
) {
  try {
    const { rewriteViewFileReferences } = await import("@stella/views/file-references");
    return await rewriteViewFileReferences(source, data, (value) => localTarget(value, context), validateOnly ? preview : publish, authored);
  } catch (error) {
    if (error instanceof OtherAccountError) return { error: error.message };
    return { error: "View not saved: a local file couldn't be linked. Check that you're signed in on the computer with the file and use a complete, accessible file path or a Stella Drive link." };
  }
}
