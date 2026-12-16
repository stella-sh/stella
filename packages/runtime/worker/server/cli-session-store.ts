import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ClaudeCodeSessionRecord, ClaudeCodeSessionStore } from "@stella/agent/engine/claude-code";

export const cliSessionStore = (dataDir: string, engine: string): ClaudeCodeSessionStore => {
  const directory = path.join(dataDir, "agent", engine);
  const file = (piSessionId: string) => path.join(directory, `${piSessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  const writes = new Map<string, Promise<void>>();
  const save = async (target: string, contents: string) => {
    await mkdir(directory, { recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, contents);
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  };
  return {
    read: async (piSessionId) => {
      try {
        const parsed = JSON.parse(await readFile(file(piSessionId), "utf8")) as Partial<ClaudeCodeSessionRecord>;
        const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
        const undelivered = strings(parsed.undelivered);
        return {
          ...(typeof parsed.cliSessionId === "string" ? { cliSessionId: parsed.cliSessionId } : {}),
          ...(parsed.open === true ? { open: true as const } : {}),
          seen: strings(parsed.seen),
          ...(undelivered.length > 0 ? { undelivered } : {}),
          ...(typeof parsed.context === "string" ? { context: parsed.context } : {}),
          ...(typeof parsed.boundary === "string" ? { boundary: parsed.boundary } : {}),
        };
      } catch {
        return undefined;
      }
    },
    write: (piSessionId, record) => {
      const target = file(piSessionId);
      const contents = JSON.stringify(record);
      const next = (writes.get(target) ?? Promise.resolve()).catch(() => undefined).then(() => save(target, contents));
      writes.set(target, next);
      void next
        .catch(() => undefined)
        .finally(() => {
          if (writes.get(target) === next) writes.delete(target);
        });
      return next;
    },
  };
};
