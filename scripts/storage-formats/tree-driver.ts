/**
 * Old-reader check driver. scripts/storage-formats/old-reader-check.ts copies this file into a tree (the candidate's,
 * or a previous release's) as packages/agent/src/.format-driver.ts and runs it with that tree's own Bun modules, so
 * every store is written and read by that tree's real code. It must only use what every checked release has (the
 * modules headless.ts imports, Pi's faux provider). One JSON line on stdout: {ok, ...} or {ok:false, error}.
 *
 *   turn --data-dir D --conversation C --prompt P --answer A [--fail-first] [--holds S …]   (S: what the chat must still say before the turn)
 *   erase --data-dir D --conversation C --expect S   (candidate only: its Erase memory clean-up, which must leave no S)
 *   memory-write --data-dir D          (candidate only: the signed-out move to memory layout 2)
 *   memory-read --data-dir D --expect S (the tree's own standing-rules reader must carry S)
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "data-dir": { type: "string" },
    conversation: { type: "string", default: "check" },
    prompt: { type: "string", default: "hello" },
    answer: { type: "string", default: "ok" },
    "fail-first": { type: "boolean", default: false },
    expect: { type: "string" },
    holds: { type: "string", multiple: true, default: [] },
    timeout: { type: "string", default: "90" },
  },
});

const out = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const dataDir = values["data-dir"];
if (!dataDir) throw new Error("--data-dir is required");

const turn = async () => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const faux = await import("@earendil-works/pi-ai/providers/faux");
  const { AssistantEntry } = await import("@earendil-works/pi-durable");
  const { openStellaHarness, orchestratorAgent, stellaHarnessSettings } = await import("./harness.ts");
  const { desktopAgentsHost, desktopEnvironments } = await import("./host/desktop-agents.ts");
  const { desktopContextSources } = await import("./host/desktop-sources.ts");
  const { openBunSqliteStorage } = await import("./storage/bun-sqlite.ts");
  const context = BACKGROUND_CONTEXT;
  const provider = faux.fauxProvider({ provider: "format-check", models: [{ id: "format-check-model" }] });
  const responses = [] as unknown[];
  if (values["fail-first"]) {
    responses.push(faux.fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error: try again (format check)" }));
  }
  responses.push(faux.fauxAssistantMessage(values.answer!));
  provider.setResponses(responses as never);
  const models = createModels();
  models.setProvider(provider.provider);
  const model = provider.getModel();
  const database = path.join(dataDir, "agent", `${values.conversation}.sqlite`);
  const workspace = path.join(dataDir, "workspace");
  const storage = await openBunSqliteStorage(database);
  const environments = desktopEnvironments(workspace);
  const { harness } = await openStellaHarness(
    {
      storage,
      models,
      settings: stellaHarnessSettings({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 300, maxAgentDelayMs: 2_000 } }),
      sources: desktopContextSources({
        stellaHome: dataDir,
        backendUrl: "http://127.0.0.1:9",
        destination: { kind: "device", deviceId: "format-check", label: "This computer (format check)" },
      }),
      agents: desktopAgentsHost({ deviceId: "format-check", dataDir }),
      env: environments.env,
    } as never,
    context,
  );
  const root = await harness.root(context, { agent: orchestratorAgent({ provider: model.provider, modelId: model.id } as never) });
  harness.resume();
  const before = await root.context(context);
  for (const text of values.holds!) if (!JSON.stringify(before.messages).includes(text)) throw new Error(`the chat no longer says "${text}"`);
  const submission = await root.submit({ type: "input", content: values.prompt!, requestId: crypto.randomUUID() }, context);
  const deadline = AbortSignal.timeout(Number(values.timeout) * 1000);
  const settled = await Promise.race([
    submission.wait(context),
    new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(new Error("timed out waiting for the answer")))),
  ]);
  let text = "";
  if (settled.status === "done" && settled.type === "input") {
    const entry = await root.commit((tx: any) => tx.entry(AssistantEntry, settled.answer as never), context);
    const message = (entry as any)?.model?.[0];
    if (message?.role === "assistant") text = message.content.map((part: any) => (part.type === "text" ? part.text : "")).join("");
  }
  await root.waitForIdle(context);
  const view = await root.context(context);
  await harness.close?.(context);
  const ok = text === values.answer;
  out({
    ok,
    answer: text,
    status: settled.status,
    ...(settled.status === "unanswered" ? { reason: (settled as any).reason } : {}),
    messagesBefore: before.messages?.length ?? null,
    messagesAfter: view.messages?.length ?? null,
    calls: provider.state.callCount,
  });
  process.exit(ok ? 0 : 1);
};

/** The clean-up the app runs on a closed chat, through the worker's own program. */
const erase = async () => {
  const { startErase } = await import("./storage/erase-process.ts");
  const file = path.join(dataDir, "agent", `${values.conversation}.sqlite`);
  const command = { command: process.execPath, args: [path.resolve(import.meta.dirname, "../../runtime/worker/entry.ts"), "--erase-rows"], env: process.env };
  const at = Date.now();
  const job = startErase(command, { file, scope: { erased: { epoch: 1, at, here: at } as never }, copy: false });
  const found = await job.look();
  let rounds = 1;
  for (let round = await job.round(); round !== "done"; round = await job.round()) {
    if (round === "stale" || ++rounds > 100) throw new Error(`the clean-up didn't finish (${round}, ${rounds} rounds)`);
  }
  job.stop();
  const left = (await Promise.all(["", "-wal"].map((end) => readFile(`${file}${end}`).catch(() => Buffer.alloc(0))))).some((bytes) => bytes.includes(values.expect!));
  const ok = found.rows > 0 && !left;
  out({ ok, ...found, rounds, ...(ok ? {} : { error: left ? `"${values.expect}" is still in the chat's file` : "the clean-up found nothing" }) });
  process.exit(ok ? 0 : 1);
};

const memoryWrite = async () => {
  const { migrateLocalMemoryLayout } = await import("../../desktop-rune/main/services/memory-sync/memory-layout-local.ts");
  out({ ok: true, outcome: await migrateLocalMemoryLayout(dataDir) });
};

const memoryRead = async () => {
  const rulesModule: any = await import("./stella/standing-rules.ts");
  const read = (file: string) => readFile(path.join(dataDir, "memories", file), "utf8").catch(() => undefined);
  const rules = await read("rules.md");
  const main = await read("main.md");
  let section: string | undefined;
  try {
    section = rulesModule.standingRulesSection({ main, rules });
  } catch {}
  if (typeof section !== "string" || !section.includes(values.expect ?? "")) {
    try {
      section = rulesModule.standingRulesSection(rules);
    } catch {}
  }
  const ok = typeof section === "string" && section.includes(values.expect ?? "");
  out({ ok, rulesFile: rules !== undefined, ...(ok ? {} : { error: `this tree's standing rules don't carry "${values.expect}"` }) });
  process.exit(ok ? 0 : 1);
};

try {
  const mode = positionals[0];
  if (mode === "turn") await turn();
  else if (mode === "erase") await erase();
  else if (mode === "memory-write") await memoryWrite();
  else if (mode === "memory-read") await memoryRead();
  else throw new Error(`unknown mode ${mode}`);
} catch (error) {
  out({ ok: false, error: error instanceof Error ? `${error.message}${error.cause ? ` (cause: ${String((error.cause as Error)?.message ?? error.cause)})` : ""}` : String(error) });
  process.exit(1);
}