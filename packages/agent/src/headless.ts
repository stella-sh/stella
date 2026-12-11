import { generateKeyPairSync, createPrivateKey, randomBytes, sign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { signHybridDeviceInput } from "@stella/contracts/gateway/dpop";
import { hybridPublicKey } from "@stella/contracts/pq-hybrid";
import type { DeviceSigner } from "@stella/node-shared/home/device";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { AssistantEntry, type Conversation, type Harness, type SubmissionRecord } from "@earendil-works/pi-durable";
import { watchConversationEvents } from "./stella/conversation-events.ts";
import { openStellaHarness, orchestratorAgent, stellaModelRef } from "./harness.ts";
import { desktopAgentsHost, desktopEnvironments } from "./host/desktop-agents.ts";
import { desktopContextSources } from "./host/desktop-sources.ts";
import { desktopGatewayAccess, resolveStellaModels } from "./host/desktop-gateway.ts";
import { effectiveContextModels } from "./provider/effective-context.ts";
import { stellaProvider } from "./provider/stella.ts";
import { openBunSqliteStorage } from "./storage/bun-sqlite.ts";

const DEV_BACKEND = "https://stella-v2-cloud-builder-dev.fromyou.workers.dev";
const cloudflareAccessHeaders = (): Record<string, string> => {
  const id = process.env.STELLA_CF_ACCESS_CLIENT_ID?.trim();
  const secret = process.env.STELLA_CF_ACCESS_CLIENT_SECRET?.trim();
  return id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {};
};
const context = BACKGROUND_CONTEXT;

const { values } = parseArgs({
  options: {
    "data-dir": { type: "string" },
    conversation: { type: "string", default: "headless" },
    backend: { type: "string" },
    "auth-token": { type: "string" },
    "test-account": { type: "string" },
    prompt: { type: "string" },
    "start-agent": { type: "string" },
    "request-id": { type: "string" },
    resume: { type: "boolean", default: false },
    workspace: { type: "string" },
    timeout: { type: "string", default: "600" },
  },
});

const out = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);

const dataDir = values["data-dir"];
if (!dataDir) throw new Error("--data-dir is required (use an isolated directory).");
if (!values.prompt && !values.resume) throw new Error("Pass --prompt <text> or --resume.");
const backendUrl = (values.backend ?? process.env.STELLA_BACKEND_URL ?? DEV_BACKEND).replace(/\/+$/, "");

async function authToken(): Promise<string> {
  const given = values["auth-token"] ?? process.env.STELLA_AUTH_TOKEN;
  if (given) return given;
  const email = values["test-account"];
  if (!email) throw new Error("Pass --auth-token, STELLA_AUTH_TOKEN, or --test-account <email@test.stella.local>.");
  const admin = process.env.STELLA_ADMIN_API_SECRET;
  if (!admin) throw new Error("STELLA_ADMIN_API_SECRET is needed for --test-account.");
  const response = await fetch(`${backendUrl}/api/admin/test-accounts/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", ...cloudflareAccessHeaders() },
    body: JSON.stringify({ email, plan: "pro", usageMode: "unlimited" }),
  });
  if (!response.ok) throw new Error(`Test account: ${response.status} ${await response.text()}`);
  const { token } = (await response.json()) as { token: string };
  await fetch(`${backendUrl}/api/rpc/owner.identity`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ args: {} }),
  });
  return token;
}

async function deviceSigner(): Promise<DeviceSigner> {
  const file = path.join(dataDir!, "headless-device.json");
  let stored: { pkcs8?: string; mldsa44Seed?: string } = {};
  try {
    stored = JSON.parse(await readFile(file, "utf8")) as typeof stored;
  } catch {}
  if (!stored.pkcs8 || !stored.mldsa44Seed) {
    stored = {
      pkcs8:
        stored.pkcs8 ??
        generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      mldsa44Seed: stored.mldsa44Seed ?? randomBytes(32).toString("base64"),
    };
    await writeFile(file, JSON.stringify(stored), { mode: 0o600 });
  }
  const privateKey = createPrivateKey({ key: Buffer.from(stored.pkcs8!, "base64"), format: "der", type: "pkcs8" });
  const jwk = privateKey.export({ format: "jwk" }) as { x: string; d: string };
  const alg = "ed25519+mldsa44" as const;
  const secretKey = new Uint8Array([...Buffer.from(jwk.d, "base64url"), ...Buffer.from(stored.mldsa44Seed!, "base64")]);
  const publicKey = hybridPublicKey(alg, secretKey);
  return {
    alg: "ed25519",
    rawPublicKey: new Uint8Array(Buffer.from(jwk.x, "base64url")),
    sign: async (input: string) => sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url"),
    hybrid: { alg, publicKey, sign: async (input: string) => signHybridDeviceInput({ alg, secretKey, publicKey, input }) },
  };
}

const assistantText = async (harness: Harness, conversation: Conversation, answer: number) => {
  const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, answer as never), context);
  const message = entry?.model?.[0];
  if (message?.role !== "assistant") return "";
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

async function main() {
  await mkdir(dataDir!, { recursive: true });
  const token = await authToken();
  const signer = await deviceSigner();
  const catalog = (await (await fetch(`${backendUrl}/api/stella/models`)).json()) as { gateway?: { origin?: string } };
  const gatewayOrigin = catalog.gateway?.origin;
  if (!gatewayOrigin) throw new Error("The backend's model catalog names no gateway origin.");
  const access = desktopGatewayAccess({ gatewayOrigin, getAuthToken: () => token, getDeviceSigner: () => signer });
  const specs = await resolveStellaModels(access, gatewayOrigin, "stella/default", ["orchestrator", "general"]);
  const models = effectiveContextModels(createModels());
  models.setProvider(stellaProvider({ access, models: specs }));

  const database = path.join(dataDir!, "agent", `${values.conversation}.sqlite`);
  const workspace = path.resolve(values.workspace ?? path.join(dataDir!, "workspace"));
  await mkdir(workspace, { recursive: true });
  const storage = await openBunSqliteStorage(database);
  const environments = desktopEnvironments(workspace);
  const { harness, startAgent } = await openStellaHarness(
    {
      storage,
      models,
      sources: desktopContextSources({
        stellaHome: dataDir!,
        backendUrl,
        destination: { kind: "device", deviceId: "headless", label: "This computer (headless)" },
      }),
      agents: desktopAgentsHost({ deviceId: "headless", dataDir: dataDir! }),
      env: environments.env,
    },
    context,
  );
  const root = await harness.root(context, { agent: orchestratorAgent(stellaModelRef("orchestrator")) });
  out({ kind: "start", pid: process.pid, database, conversationId: root.id });

  const events = await watchConversationEvents(harness, root, context);
  events.start(async (batch) => {
    for (const event of batch) {
      if (event.type === "message_end") {
        const message = event.entry.model?.[0];
        out({ kind: "entry", entryId: event.entry.id, entryKind: event.entry.kind, role: message?.role });
      } else if (event.type === "run_start" || event.type === "run_end") {
        out({ kind: event.type });
      } else if (event.type === "auto_retry_start") {
        out({ kind: event.type, attempt: event.attempt, error: event.errorMessage });
      } else if (event.type === "task_failed") {
        out({ kind: event.type, taskKind: event.kind, message: event.message });
      }
    }
  });

  harness.resume();

  const waiting: SubmissionRecord[] = [];
  if (values["start-agent"] && values.prompt) {
    const started = await startAgent(
      { key: values["request-id"] ?? crypto.randomUUID(), description: values["start-agent"], prompt: values.prompt },
      context,
    );
    out({ kind: "agent-started", ...started });
  } else if (values.prompt) {
    const requestId = values["request-id"] ?? crypto.randomUUID();
    const submission = await root.submit({ type: "input", content: values.prompt, requestId }, context);
    out({ kind: "submitted", submissionId: submission.id, requestId });
    waiting.push(await submission.status(context));
  } else {
    const inspection = await harness.inspect(context);
    waiting.push(...inspection.submissions.filter((record) => record.conversationId === root.id));
    out({ kind: "resumed", pending: waiting.map((record) => ({ id: record.id, requestId: record.requestId, status: record.status })), liveTasks: inspection.tasks.length });
  }

  const deadline = AbortSignal.timeout(Number(values.timeout) * 1000);
  for (const record of waiting) {
    const submission = await harness.submission(record.id, context);
    if (!submission) continue;
    const settled = await Promise.race([
      submission.wait(context),
      new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(new Error("timed out")))),
    ]);
    out(
      settled.status === "done" && settled.type === "input"
        ? { kind: "answer", submissionId: record.id, requestId: record.requestId, text: await assistantText(harness, root, settled.answer) }
        : { kind: "unanswered", submissionId: record.id, requestId: record.requestId, reason: settled.status === "unanswered" ? settled.reason : undefined },
    );
  }
  for (;;) {
    await root.waitForIdle(context);
    const live = (await harness.inspect(context)).tasks;
    if (live.length === 0) break;
    if (deadline.aborted) throw new Error("timed out waiting for background work");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const view = await root.context(context);
  out({
    kind: "transcript",
    entries: view.entries.map((entry) => {
      const message = entry.model?.[0];
      const text =
        message?.role === "assistant" || message?.role === "user" || message?.role === "toolResult"
          ? (typeof message.content === "string" ? message.content : message.content.map((part) => ("text" in part ? part.text : part.type === "toolCall" ? `[call ${part.name}]` : "")).join(""))
          : undefined;
      return { id: entry.id, kind: entry.kind, ...(text ? { text: text.slice(0, 400) } : {}) };
    }),
  });
  await events.stop();
  await harness.close(context);
  await environments.cleanup(context);
}

await main();
