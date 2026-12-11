import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import "@stella/node-shared/shared/http-proxy.js";
import {
  expandRuntimeModelCatalogModels,
  type RuntimeModelCatalogSnapshot,
} from "@stella/contracts/model-catalog";

type CliMode = "chat" | "completion" | "list-models";

type CliOptions = {
  mode: CliMode;
  prompt: string;
  model: string | null;
  runModel: string | null;
  agentType: string | null;
  conversationId: string | null;
  stellaAppDir: string | null;
  stellaDataDirPath: string | null;
  workerEntryPath: string | null;
  authToken: string | null;
  backendUrl: string | null;
  desktopUserData: string | null;
  credentialsDataDir: string | null;
  timeoutMs: number;
  help: boolean;
};

const USAGE = `Usage: bun packages/runtime/headless/cli.ts [options]

Runs the Stella runtime kernel headlessly (no Electron, no desktop shell).

Options:
  -p, --prompt <text>       User prompt for the turn.
  --prompt-file <path>      Read the prompt from a file ("-" for stdin), for
                            prompts too long for a command line.
  --mode <mode>             chat (default) | completion | list-models
  --model <id>              Explicit model id, e.g. stella/light or
                            anthropic/claude-haiku-4-5. In completion mode
                            it pins the one-shot; in chat mode it overrides
                            the automation turn's model. Without it, chat
                            routes via the user's preferences.
  --run-model <ref>         Run this process's turns on <ref> through Stella's
                            own agent loop, whatever engine the preferences
                            pick: "stella" (Stella's default), "stella/<model>"
                            or "<provider>/<model>" on a saved API key. It
                            overlays the preferences for this process and its
                            worker only; preferences.json is never changed.
  --agent <agentType>       Agent type (chat: orchestrator by default;
                            completion default: general). In chat mode
                            another type (e.g. general) runs one agent on
                            the prompt until it finishes, with no
                            orchestrator turn around it.
  --conversation <id>       Conversation id (default: fresh headless-<ts>).
  --app-dir <path>          Stella app root (default: this repo checkout).
  --data-dir <path>         Stella data dir (default: ~/.stella).
  --worker-entry <path>     Worker entry (default: the source tree's
                            packages/runtime/worker/entry.ts).
  --auth-token <token>      Stella auth token (or env STELLA_AUTH_TOKEN).
  --backend-url <url>       Stella backend URL (default: the desktop app's .env).
  --desktop-user-data <dir> A desktop's Electron user-data dir: its sign-in
                            mints the auth token (unless --auth-token) and
                            its OS-encrypted storage unlocks saved model keys.
  --credentials-data-dir <dir>
                            The data dir whose saved logins (API keys, OAuth
                            keys, the ChatGPT account chosen in Stella) the
                            turns use, when --data-dir is a separate one. A
                            renewed login is saved back there.
  --timeout <seconds>       Max wall time for the turn (default: 600).
  -h, --help                Show this help.

Output: JSONL on stdout — { kind: "cli.start" | "run.event" |
"completion.result" | "models" | "cli.result", ... }.`;

const parseArgs = (argv: string[]): CliOptions => {
  const options: CliOptions = {
    mode: "chat",
    prompt: "",
    model: null,
    runModel: null,
    agentType: null,
    conversationId: null,
    stellaAppDir: null,
    stellaDataDirPath: null,
    workerEntryPath: null,
    authToken: null,
    backendUrl: null,
    desktopUserData: null,
    credentialsDataDir: null,
    timeoutMs: 600_000,
    help: false,
  };
  const next = (i: number): string => {
    const value = argv[i];
    if (value == null) throw new Error(`Missing value for ${argv[i - 1]}.`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-p":
      case "--prompt":
        options.prompt = next(++i);
        break;
      case "--prompt-file": {
        const file = next(++i);
        options.prompt = readFileSync(file === "-" ? 0 : path.resolve(file), "utf8");
        break;
      }
      case "--mode": {
        const mode = next(++i);
        if (
          mode !== "chat" &&
          mode !== "completion" &&
          mode !== "list-models"
        ) {
          throw new Error(`Unknown --mode: ${mode}`);
        }
        options.mode = mode;
        break;
      }
      case "--list-models":
        options.mode = "list-models";
        break;
      case "--model":
        options.model = next(++i);
        break;
      case "--run-model": {
        const ref = next(++i).trim();
        if (!ref) throw new Error("--run-model needs a model.");
        options.runModel = ref;
        break;
      }
      case "--agent":
        options.agentType = next(++i);
        break;
      case "--conversation":
        options.conversationId = next(++i);
        break;
      case "--app-dir":
        options.stellaAppDir = path.resolve(next(++i));
        break;
      case "--data-dir":
        options.stellaDataDirPath = path.resolve(next(++i));
        break;
      case "--worker-entry":
        options.workerEntryPath = path.resolve(next(++i));
        break;
      case "--auth-token":
        options.authToken = next(++i);
        break;
      case "--backend-url":
        options.backendUrl = next(++i);
        break;
      case "--desktop-user-data":
        options.desktopUserData = path.resolve(next(++i));
        break;
      case "--credentials-data-dir":
        options.credentialsDataDir = path.resolve(next(++i));
        break;
      case "--timeout": {
        const seconds = Number.parseFloat(next(++i));
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw new Error(`Invalid --timeout: ${argv[i]}`);
        }
        options.timeoutMs = Math.round(seconds * 1000);
        break;
      }
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        if (arg && !arg.startsWith("-") && !options.prompt) {
          options.prompt = arg;
          break;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
};

const emit = (payload: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

const log = (message: string): void => {
  process.stderr.write(`[headless] ${message}\n`);
};

const readDesktopUiBackendUrl = (stellaAppDir: string): string | null => {
  const envPath = path.join(stellaAppDir, "packages", "desktop-rune", ".env");
  try {
    for (const line of readFileSync(envPath, "utf-8").split("\n")) {
      const match = line.match(/^\s*VITE_STELLA_BACKEND_URL\s*=\s*(\S+)\s*$/);
      if (match) return match[1] ?? null;
    }
  } catch {
  }
  return null;
};

/**
 * Puts this process's turns on `ref` through Stella's own loop: the engine Stella's own models run on, and `ref` as
 * the conversation agents' model ("stella" clears it to Stella's default). It is a preferences overlay in this
 * process's environment, which the worker inherits, so preferences.json is never written.
 */
const overlayRunModel = async (stellaDataDir: string, ref: string): Promise<void> => {
  const { loadLocalPreferences, PREFERENCES_OVERLAY_ENV } = await import(
    "@stella/node-shared/preferences/local-preferences.js"
  );
  delete process.env[PREFERENCES_OVERLAY_ENV];
  const modelOverrides = { ...loadLocalPreferences(stellaDataDir).modelOverrides };
  for (const agentType of ["orchestrator", "general"]) {
    if (ref.toLowerCase() === "stella") delete modelOverrides[agentType];
    else modelOverrides[agentType] = ref;
  }
  process.env[PREFERENCES_OVERLAY_ENV] = JSON.stringify({ agentRuntimeEngine: "default", modelOverrides });
};

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stderr.write(`${USAGE}\n`);
    return;
  }

  const moduleDir = import.meta.dirname;
  const defaultAppDir = path.resolve(moduleDir, "..", "..", "..");
  const stellaAppDir = options.stellaAppDir ?? defaultAppDir;
  process.env.STELLA_APP_DIR = stellaAppDir;
  const resourcesPath = process.env.STELLA_APP_RESOURCES_PATH?.trim();
  if (resourcesPath && !resourcesPath.startsWith(stellaAppDir)) {
    delete process.env.STELLA_APP_RESOURCES_PATH;
  }

  const { resolveHeadlessHostPaths, createHeadlessHostHandlers } = await import(
    "./host.js"
  );
  const { StellaRuntimeHost } = await import("../host/index.js");

  const paths = resolveHeadlessHostPaths({
    stellaAppDir,
    ...(options.stellaDataDirPath
      ? { stellaDataDirPath: options.stellaDataDirPath }
      : {}),
  });
  process.env.STELLA_DATA_DIR = paths.stellaDataDirPath;
  if (options.runModel) {
    await overlayRunModel(paths.stellaDataDirPath, options.runModel);
    log(`run model:  ${options.runModel} (on Stella's own loop; saved preferences unchanged)`);
  }

  const sourceWorkerEntry = path.join(
    paths.stellaAppDir,
    "packages",
    "runtime",
    "worker",
    "entry.ts",
  );
  const workerEntryPath =
    options.workerEntryPath ??
    (existsSync(sourceWorkerEntry) ? sourceWorkerEntry : null);

  let authToken =
    options.authToken?.trim() || process.env.STELLA_AUTH_TOKEN?.trim() || null;
  let backendUrl =
    options.backendUrl ?? readDesktopUiBackendUrl(paths.stellaAppDir);
  if (options.desktopUserData) {
    const { useDesktopProtectedStorage, mintDesktopSessionToken } = await import(
      "./desktop-session.js"
    );
    useDesktopProtectedStorage(options.desktopUserData);
    if (!authToken) {
      const session = await mintDesktopSessionToken({
        userData: options.desktopUserData,
        serverId: process.env.STELLA_LAUNCHER_SERVER_ID?.trim() || null,
        backendUrl: options.backendUrl,
      });
      backendUrl = session.backendUrl ?? backendUrl;
      if (session.ok) authToken = session.authToken;
      else log(`desktop sign-in: ${session.reason}`);
    }
  }

  if (options.mode !== "list-models" && !options.prompt.trim()) {
    throw new Error("A prompt is required (use --prompt, --prompt-file or --help).");
  }

  const host = new StellaRuntimeHost({
    initializeParams: {
      clientName: "stella-headless-cli",
      clientVersion: "dev",
      isDev: false,
      platform: process.platform,
      stellaAppDir: paths.stellaAppDir,
      stellaDataDirPath: paths.stellaDataDirPath,
      stellaWorkspacePath: paths.stellaWorkspacePath,
    },
    hostHandlers: createHeadlessHostHandlers(paths, {
      authToken,
      ...(options.credentialsDataDir ? { credentialsDataDir: options.credentialsDataDir } : {}),
    }),
    workerMode: "child",
    disableLocalScheduler: true,
    ...(workerEntryPath ? { workerEntryPath } : {}),
  });

  let exitCode = 0;
  let stopping = false;
  const shutdown = async (code: number): Promise<never> => {
    stopping = true;
    exitCode = code;
    try {
      await host.stop();
    } catch {
    }
    process.exit(exitCode);
  };
  process.once("SIGINT", () => void shutdown(130));
  process.once("SIGTERM", () => void shutdown(143));

  log(`app dir:    ${paths.stellaAppDir}`);
  log(`data dir:   ${paths.stellaDataDirPath}`);
  log(`worker:     ${workerEntryPath ?? "(bundled default)"}`);
  log(`auth token: ${authToken ? "provided" : "none"}`);

  emit({
    kind: "cli.start",
    mode: options.mode,
    stellaAppDir: paths.stellaAppDir,
    stellaDataDirPath: paths.stellaDataDirPath,
    workerEntryPath,
    hasAuthToken: Boolean(authToken),
  });

  const timeout = setTimeout(() => {
    emit({ kind: "cli.result", ok: false, error: "timeout" });
    void shutdown(2);
  }, options.timeoutMs);
  timeout.unref?.();

  await host.configure({
    backendUrl,
    authToken,
    hasConnectedAccount: false,
    cloudSyncEnabled: false,
  });
  await host.start();
  await host.ensureWorkerStarted();
  const health = await host.health();
  log(`worker ready (pid=${health.workerPid})`);

  if (options.mode === "list-models") {
    const listed = (await host.listModels({})) as RuntimeModelCatalogSnapshot;
    const { modelsByProvider: _compact, ...snapshot } = listed;
    emit({
      kind: "models",
      snapshot: { ...snapshot, models: expandRuntimeModelCatalogModels(listed) },
    });
    emit({ kind: "cli.result", ok: true });
    clearTimeout(timeout);
    await shutdown(0);
  }

  if (options.mode === "completion") {
    const result = await host.runOneShotCompletion({
      agentType: options.agentType ?? "general",
      userText: options.prompt,
      ...(options.model ? { model: options.model } : {}),
    });
    emit({
      kind: "completion.result",
      text: (result as { text: string }).text,
    });
    emit({ kind: "cli.result", ok: true });
    clearTimeout(timeout);
    await shutdown(0);
  }

  const conversationId =
    options.conversationId ?? `headless-${Date.now().toString(36)}`;
  host.on("run-event", (event: Record<string, unknown>) => {
    if (stopping) return;
    emit({ kind: "run.event", event });
  });

  if (options.agentType && options.agentType !== "orchestrator") {
    // One agent, run to the end here: an orchestrator turn would hand the work to a background
    // agent and end, and this process stops when its turn ends.
    log(`agent run started (conversation=${conversationId} agent=${options.agentType})`);
    const run = await host.runBlockingLocalAgent({
      conversationId,
      description: options.prompt.split("\n", 1)[0]!.slice(0, 160),
      prompt: options.prompt,
      agentType: options.agentType,
      ...(options.model ? { requestedModel: options.model } : {}),
    });
    clearTimeout(timeout);
    // An agent that stopped to wait (on a background command or a reply) or went on elsewhere
    // hasn't finished, and this process ends now: that is not a result anyone can keep.
    const unfinished = run.status === "ok" && (Boolean(run.waitingFor) || run.moved === true);
    const ok = run.status === "ok" && !unfinished;
    emit({
      kind: "cli.result",
      ok,
      conversationId,
      status: unfinished ? "unfinished" : run.status,
      finalText: run.finalText ?? "",
      ...(run.error ? { error: run.error } : {}),
      ...(unfinished
        ? { error: run.moved ? "the agent went on on another computer" : `the agent stopped to wait for ${run.waitingFor}` }
        : {}),
    });
    await shutdown(ok ? 0 : 1);
  }

  const resultPromise = host.runAutomationTurn({
    conversationId,
    userPrompt: options.prompt,
    ...(options.model ? { modelOverride: options.model } : {}),
    ...(options.agentType ? { agentType: options.agentType } : {}),
  }) as Promise<{ status: string; finalText: string; error?: string }>;
  log(
    `automation turn started (conversation=${conversationId} model=${options.model ?? "default"})`,
  );
  const result = await resultPromise;
  clearTimeout(timeout);
  const ok = result.status === "ok";
  emit({
    kind: "cli.result",
    ok,
    conversationId,
    status: result.status,
    finalText: result.finalText,
    ...(result.error ? { error: result.error } : {}),
  });
  await shutdown(ok ? 0 : 1);
};

void main().catch((error) => {
  emit({
    kind: "cli.result",
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  });
  console.error("[headless] fatal:", error);
  process.exit(1);
});
