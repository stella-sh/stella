#!/usr/bin/env bun
/**
 * Writes (or with --check, verifies) packages/node-shared/storage-formats/manifest.json: the storage formats this tree
 * writes and reads (see packages/node-shared/storage-formats/formats.ts). Document and task versions come from the
 * `defineDoc` / `defineDocFamily` / `defineTask` calls in pi-durable (the copy packages/agent resolves) and in Stella's
 * own packages, so a version bump anywhere shows up here and in `check:generated`.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const agentDir = path.join(root, "packages", "agent");
const manifestFile = path.join(root, "packages", "node-shared", "storage-formats", "manifest.json");

const resolveFromAgent = (specifier: string) => Bun.resolveSync(specifier, agentDir);

const walk = (dir: string, out: string[] = []): string[] => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const info = statSync(file);
    if (info.isDirectory()) {
      if (name !== "node_modules" && name !== "testing" && !name.startsWith(".")) walk(file, out);
    } else if (/\.(?:js|ts|tsx|mjs)$/u.test(name) && !/\.d\.ts$|\.test\.|\.spec\./u.test(name)) out.push(file);
  }
  return out;
};

type Found = Record<string, number>;

/** `defineDoc({ kind: "x", version: N … })`-style calls; a kind given as a constant is looked up in the same file. */
const scan = (files: string[]): { documents: Found; tasks: Found } => {
  const documents: Found = {};
  const tasks: Found = {};
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (!/define(?:Doc|DocFamily|Task)\b/u.test(text)) continue;
    const constant = (name: string) =>
      new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*["'\`]([^"'\`]+)["'\`]`, "u").exec(text)?.[1];
    for (const match of text.matchAll(/\bdefine(Doc|DocFamily|Task)\s*(?:<[\s\S]*?>)?\s*\(\s*\{/gu)) {
      const start = (match.index ?? 0) + match[0].length;
      let depth = 1;
      let end = start;
      for (; end < text.length && depth > 0; end++) {
        const char = text[end];
        if (char === "{") depth++;
        else if (char === "}") depth--;
      }
      const body = text.slice(start, end);
      const isTask = match[1] === "Task";
      const key = isTask ? "name" : "kind";
      const literal = new RegExp(`(?:^|[\\s,{])${key}:\\s*["'\`]([^"'\`]+)["'\`]`, "u").exec(body)?.[1];
      const named = literal ?? (() => {
        const id = new RegExp(`(?:^|[\\s,{])${key}:\\s*([A-Za-z_$][\\w$]*)`, "u").exec(body)?.[1];
        return id ? constant(id) : undefined;
      })();
      const version = /(?:^|[\s,{])version:\s*(\d+)/u.exec(body)?.[1];
      if (!named || !version) continue;
      const into = isTask ? tasks : documents;
      if (into[named] !== undefined && into[named] !== Number(version)) {
        throw new Error(`${named} is defined at versions ${into[named]} and ${version}`);
      }
      into[named] = Number(version);
    }
  }
  return { documents, tasks };
};

const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));

const build = async () => {
  const piDir = path.dirname(path.dirname(resolveFromAgent("@earendil-works/pi-durable")));
  const { CURRENT_SQLITE_SCHEMA_VERSION } = await import(resolveFromAgent("@earendil-works/pi-durable/storage/sqlite"));
  const { piWayBackStatements, piLiveWayBack, piToolWayBack } = await import(path.join(agentDir, "src", "storage", "pi-way-back.ts"));
  const { MEMORY_LAYOUT_VERSION } = await import(path.join(root, "packages", "node-shared", "memory", "memory-layout-2.ts"));
  const { SCHEMA_VERSION } = await import(path.join(root, "packages", "node-shared", "storage", "schema.ts"));
  const historyFormat = /\bconst FORMAT = (\d+);/u.exec(
    readFileSync(path.join(agentDir, "src", "storage", "history-index.ts"), "utf8"),
  )?.[1];
  if (!historyFormat) throw new Error("history-index.ts has no `const FORMAT = N;`");

  const pi = scan(walk(path.join(piDir, "dist")));
  const stella = scan([
    ...walk(path.join(agentDir, "src")),
    ...walk(path.join(root, "packages", "runtime")),
  ]);
  for (const kind of Object.keys(stella.documents)) if (pi.documents[kind] !== undefined) throw new Error(`${kind} is both Pi's and Stella's`);
  const schema = Number(CURRENT_SQLITE_SCHEMA_VERSION);
  const documents = { ...pi.documents, ...stella.documents };
  if (documents["pi.live"] === undefined) throw new Error("pi.live was not found in pi-durable's definitions");
  return {
    format: 1,
    stores: {
      // Read a release before it is written, so every version a computer may go back to reads it. The next one writes 1.
      "agent.images": { writes: 0, reads: 1, newer: "refuses" },
      "desktop.db": { writes: Number(SCHEMA_VERSION), reads: Number(SCHEMA_VERSION), newer: "tolerates" },
      "desktop.db.compact": { writes: 1, reads: 1, newer: "refuses" },
      "history.index": { writes: Number(historyFormat), reads: Number(historyFormat), newer: "rebuilds" },
      "memory.layout": { writes: Number(MEMORY_LAYOUT_VERSION), reads: Number(MEMORY_LAYOUT_VERSION), newer: "refuses" },
      "pi.sqlite": {
        writes: schema,
        reads: piWayBackStatements(schema + 1, schema) === undefined ? schema : schema + 1,
        newer: "refuses",
      },
    },
    documents: sorted(
      Object.fromEntries(
        Object.entries(documents).map(([kind, version]) => [
          kind,
          { writes: version, reads: kind === "pi.live" && piLiveWayBack(version) !== undefined ? version + 1 : version },
        ]),
      ),
    ),
    tasks: sorted(
      Object.fromEntries(Object.entries({ ...pi.tasks, ...stella.tasks }).map(([name, version]) => [
          name,
          { writes: version, reads: name === "pi.tool" && piToolWayBack(version) !== undefined ? version + 1 : version },
        ])),
    ),
  };
};

const text = `${JSON.stringify(await build(), null, 2)}\n`;
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(manifestFile, "utf8");
  } catch {}
  if (current !== text) {
    console.error(
      `${path.relative(root, manifestFile)} is out of date: a storage format version changed. Run \`bun scripts/storage-formats/manifest.ts\` and commit it (and see scripts/storage-formats/README.md: a format older releases can't read needs probation compat or a release that reads it first).`,
    );
    process.exit(1);
  }
  console.log("storage formats manifest is current");
} else {
  writeFileSync(manifestFile, text);
  console.log(`wrote ${path.relative(root, manifestFile)}`);
}