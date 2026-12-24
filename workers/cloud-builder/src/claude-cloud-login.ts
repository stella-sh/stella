import {
  CLOUD_CLAUDE_ACCOUNTS_ROOT,
  CLOUD_CLAUDE_LOGINS_ROOT,
  isCloudClaudeAccountKey,
} from "@stella/contracts/cloud-native-state";
import { claudePlanOfOrganizationType } from "@stella/contracts/claude-plan";
import { sandboxClient, type SandboxHandle } from "./sandbox-client.js";
import {
  isTestAccountOwner,
  TEST_CLAUDE_EMAIL,
  testClaudeCredentials,
} from "./test-claude.js";
import { worldSandboxId } from "./workspace.js";


export const claudeCloudAccountKey = async (email: string): Promise<string> => {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(email.trim().toLowerCase()),
    ),
  );
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

const LOGIN_ID = /^[0-9a-f]{32}$/u;

const SCRIPT = String.raw`set -u
umask 077
accounts=${CLOUD_CLAUDE_ACCOUNTS_ROOT}
logins=${CLOUD_CLAUDE_LOGINS_ROOT}
json() { jq -cn "$@"; }
fail() { json --arg error "$1" '{ok:false,error:$error}'; exit 0; }
cli_error() {
  # The CLI's own words: everything it printed except the sign-in link.
  { tr -d '\000\033\007' <"$1/out"; } 2>/dev/null \
    | grep -v 'https://' \
    | sed -e 's/^.*Paste code here if prompted > //' \
    | grep -v -e '^Opening browser' -e '^[[:space:]]*$' \
    | tail -n 3
}
action=$1
if [ "$action" != test-seed ]; then
  # Sign-in and sign-out run in the owner's world container, which keeps no
  # login: the owner's store holds each one. Copies an earlier version left
  # here go.
  rm -rf -- "$accounts" "$(dirname "$accounts")"/.claude-accounts-*
  mkdir -p "$logins" && chmod 700 "$logins"
fi
case "$action" in
start)
  id=$2
  email=$3
  find "$logins" -mindepth 1 -maxdepth 1 -mmin +20 -exec rm -rf -- {} + 2>/dev/null
  dir="$logins/$id"
  mkdir "$dir" "$dir/config" || fail "Couldn't start signing in. Try again."
  mkfifo "$dir/in" || fail "Couldn't start signing in. Try again."
  if [ -n "$email" ]; then set -- auth login --email "$email"; else set -- auth login; fi
  setsid bash -c '
    dir=$1; shift
    exec 3<>"$dir/in"
    env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_BASE_URL \
      CLAUDE_CONFIG_DIR="$dir/config" BROWSER=true NO_COLOR=1 \
      timeout 900 claude "$@" <&3 >"$dir/out" 2>&1
    echo $? >"$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"
  ' claude-login "$dir" "$@" </dev/null >/dev/null 2>&1 &
  echo $! >"$dir/pid"
  i=0
  while [ $i -lt 300 ]; do
    url=$({ tr -d '\000' <"$dir/out"; } 2>/dev/null | grep -o 'https://[^[:space:][:cntrl:]]*' | head -n 1)
    if [ -n "$url" ]; then json --arg url "$url" '{ok:true,authorizeUrl:$url}'; exit 0; fi
    [ -e "$dir/exit" ] && break
    sleep 0.1
    i=$((i + 1))
  done
  error=$(cli_error "$dir")
  pkill -KILL -s "$(cat "$dir/pid")" 2>/dev/null
  rm -rf -- "$dir"
  fail "${"$"}{error:-Claude Code did not start signing in. Try again.}"
  ;;
finish)
  id=$2
  dir="$logins/$id"
  [ -p "$dir/in" ] || fail "This sign-in expired. Start again."
  [ -e "$dir/exit" ] || printf '%s\n' "$CODE" >"$dir/in"
  i=0
  while [ ! -e "$dir/exit" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
  if [ ! -e "$dir/exit" ]; then
    pkill -KILL -s "$(cat "$dir/pid")" 2>/dev/null
    rm -rf -- "$dir"
    fail "Claude Code didn't finish signing in. Start again."
  fi
  if [ "$(cat "$dir/exit")" != 0 ]; then
    error=$(cli_error "$dir")
    rm -rf -- "$dir"
    fail "${"$"}{error:-Claude Code could not sign in. Start again.}"
  fi
  status=$(env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR="$dir/config" claude auth status --json 2>/dev/null)
  email=$(printf '%s' "$status" | jq -r '.email // empty' 2>/dev/null)
  plan=$(printf '%s' "$status" | jq -r '.subscriptionType // empty' 2>/dev/null)
  # The seat (Team, Enterprise) isn't in auth status: Claude Code keeps it with the account it read at sign-in.
  seat=$(jq -r '.oauthAccount.seatTier // empty' "$dir/config/.claude.json" 2>/dev/null)
  if [ -z "$email" ]; then rm -rf -- "$dir"; fail "Claude Code signed in but didn't say which account."; fi
  key=$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]' | sha256sum | cut -c1-64)
  credentials=$(cat -- "$dir/config/.credentials.json" 2>/dev/null)
  rm -rf -- "$dir"
  [ -n "$credentials" ] || fail "Claude Code signed in but left no login."
  json --arg email "$email" --arg plan "$plan" --arg key "$key" --arg credentials "$credentials" \
    --arg seat "$seat" \
    '{ok:true,email:$email,plan:$plan,key:$key,credentials:$credentials,seatTier:$seat,profiled:($seat != "" or $plan == "pro" or $plan == "max")}'
  ;;
cancel)
  dir="$logins/$2"
  [ -e "$dir/pid" ] && pkill -KILL -s "$(cat "$dir/pid")" 2>/dev/null
  rm -rf -- "$dir"
  json '{ok:true}'
  ;;
logout)
  # Claude Code's own sign-out, on the copy the owner's store just let go of.
  dir=$(mktemp -d "$logins/out-XXXXXXXX") || fail "Couldn't sign out."
  printf '%s' "$CREDENTIALS" >"$dir/.credentials.json" && chmod 600 "$dir/.credentials.json"
  env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR="$dir" timeout 30 claude auth logout >/dev/null 2>&1
  rm -rf -- "$dir"
  json '{ok:true}'
  ;;
test-seed)
  dir="$accounts/$2"
  mkdir -p "$dir" && chmod 700 "$dir"
  printf '%s' "$TEST_CREDENTIALS" >"$dir/.credentials.json.tmp" && chmod 600 "$dir/.credentials.json.tmp" \
    || { rm -f -- "$dir/.credentials.json.tmp"; fail "Couldn't set up the test Claude login."; }
  # The same login stays the same file, so a Claude process kept from the
  # last turn still holds the current one.
  if cmp -s -- "$dir/.credentials.json.tmp" "$dir/.credentials.json"; then
    rm -f -- "$dir/.credentials.json.tmp"
    json '{ok:true}'
    exit 0
  fi
  mv -f -- "$dir/.credentials.json.tmp" "$dir/.credentials.json" \
    || { rm -f -- "$dir/.credentials.json.tmp"; fail "Couldn't set up the test Claude login."; }
  json '{ok:true}'
  ;;
*)
  fail "Unknown action."
  ;;
esac
`;

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

type ScriptResult = { ok: true; [key: string]: unknown } | { ok: false; error: string };

export const claudeLoginContainer = async (env: Cloudflare.Env, ownerId: string): Promise<SandboxHandle> =>
  sandboxClient(
    (env as unknown as { Sandbox: DurableObjectNamespace<import("./sandbox-container.js").Sandbox> })
      .Sandbox,
    await worldSandboxId(ownerId),
    { size: "small", workload: "world", owner: ownerId },
  );

const runScript = async (
  env: Cloudflare.Env,
  ownerId: string,
  args: string[],
  options: {
    code?: string;
    extraEnv?: Record<string, string>;
    timeoutMs: number;
    container?: SandboxHandle;
  },
): Promise<ScriptResult> => {
  const sandbox = options.container ?? (await claudeLoginContainer(env, ownerId));
  const result = await sandbox.exec(
    ["bash", "-c", shellQuote(SCRIPT), "claude-login", ...args.map(shellQuote)].join(" "),
    {
      cwd: "/",
      timeout: options.timeoutMs,
      ...(options.code !== undefined || options.extraEnv
        ? {
            env: {
              ...options.extraEnv,
              ...(options.code !== undefined ? { CODE: options.code } : {}),
            },
          }
        : {}),
    },
  );
  const line = result.stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = JSON.parse(line) as ScriptResult;
    if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") return parsed;
  } catch {
  }
  console.error(
    JSON.stringify({
      level: "error",
      event: "claude_cloud_login_script_failed",
      action: args[0],
      exitCode: result.exitCode,
      stderr: result.stderr.slice(-500),
    }),
  );
  return { ok: false, error: "Your cloud couldn't run Claude Code's sign-in. Try again." };
};

export const testClaudeSeedFile = async (
  env: Cloudflare.Env,
  ownerId: string,
): Promise<{ dir: string; path: string; content: string } | null> => {
  if (!(await isTestAccountOwner(env, ownerId))) return null;
  const credentials = testClaudeCredentials(env);
  if (!credentials) return null;
  const dir = `${CLOUD_CLAUDE_ACCOUNTS_ROOT}/${await claudeCloudAccountKey(TEST_CLAUDE_EMAIL)}`;
  return { dir, path: `${dir}/.credentials.json`, content: credentials };
};

export const seedTestClaudeLogin = async (
  env: Cloudflare.Env,
  ownerId: string,
  container: SandboxHandle,
): Promise<boolean> => {
  if (!(await isTestAccountOwner(env, ownerId))) return false;
  const credentials = testClaudeCredentials(env);
  if (!credentials) return false;
  const result = await runScript(
    env,
    ownerId,
    ["test-seed", await claudeCloudAccountKey(TEST_CLAUDE_EMAIL)],
    { timeoutMs: 60_000, container, extraEnv: { TEST_CREDENTIALS: credentials } },
  );
  if (!result.ok) {
    console.error(
      JSON.stringify({ level: "error", event: "test_claude_seed_failed", message: result.error }),
    );
  }
  return result.ok;
};

export const newClaudeCloudLoginId = (): string =>
  crypto.randomUUID().replaceAll("-", "");

export const startClaudeCloudLogin = async (
  env: Cloudflare.Env,
  ownerId: string,
  loginId: string,
  email: string | undefined,
): Promise<{ ok: true; authorizeUrl: string } | { ok: false; error: string }> => {
  if (!LOGIN_ID.test(loginId)) return { ok: false, error: "Invalid sign-in." };
  const result = await runScript(env, ownerId, ["start", loginId, email ?? ""], {
    timeoutMs: 120_000,
  });
  if (!result.ok) return result;
  const url = typeof result.authorizeUrl === "string" ? result.authorizeUrl : "";
  if (!/^https:\/\/[^\s]+$/u.test(url)) {
    return { ok: false, error: "Claude Code didn't give a sign-in link. Try again." };
  }
  return { ok: true, authorizeUrl: url };
};

export const finishClaudeCloudLogin = async (
  env: Cloudflare.Env,
  ownerId: string,
  loginId: string,
  code: string,
): Promise<
  | { ok: true; email: string; plan?: string; key: string; credentials: string; profile?: ClaudeCloudProfile }
  | { ok: false; error: string }
> => {
  if (!LOGIN_ID.test(loginId)) return { ok: false, error: "This sign-in expired. Start again." };
  const result = await runScript(env, ownerId, ["finish", loginId], {
    code,
    timeoutMs: 120_000,
  });
  if (!result.ok) return result;
  const email = typeof result.email === "string" ? result.email.trim() : "";
  const key = typeof result.key === "string" ? result.key : "";
  if (!email || !isCloudClaudeAccountKey(key)) {
    return { ok: false, error: "Claude Code signed in but didn't say which account." };
  }
  const credentials = typeof result.credentials === "string" ? result.credentials : "";
  if (!credentials) return { ok: false, error: "Claude Code signed in but left no login." };
  const plan = typeof result.plan === "string" && result.plan ? result.plan : undefined;
  const profile: ClaudeCloudProfile | undefined =
    result.profiled === true ? { ...(plan ? { plan } : {}), seatTier: seatTierOf(result.seatTier) } : undefined;
  return { ok: true, email, key, credentials, ...(plan ? { plan } : {}), ...(profile ? { profile } : {}) };
};

/** A login's plan and seat tier (`null`: no seat, as on Pro and Max), as Anthropic's account profile gives them. */
export type ClaudeCloudProfile = { plan?: string; seatTier: string | null };

const seatTierOf = (value: unknown): string | null =>
  typeof value === "string" && /^[a-z0-9_]{1,64}$/u.test(value) ? value : null;

const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

/**
 * Reads the login's plan and seat tier from Anthropic's account profile, the same request Claude Code makes for them
 * (`organization.organization_type`, `organization.seat_tier`), with the login's access token.
 */
export const fetchClaudeCloudProfile = async (
  accessToken: string,
  timeoutMs = 4_000,
): Promise<{ ok: true; profile: ClaudeCloudProfile } | { ok: false; status: number | null }> => {
  try {
    const response = await fetch(CLAUDE_PROFILE_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "Cache-Control": "no-cache" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, status: response.status };
    const body = (await response.json()) as { organization?: { organization_type?: unknown; seat_tier?: unknown } } | null;
    const organization = body?.organization;
    if (!organization || typeof organization !== "object") return { ok: false, status: response.status };
    const plan = claudePlanOfOrganizationType(organization.organization_type);
    if (!plan || ((plan === "team" || plan === "enterprise") && !("seat_tier" in organization))) return { ok: false, status: response.status };
    return { ok: true, profile: { plan, seatTier: seatTierOf(organization.seat_tier) } };
  } catch {
    return { ok: false, status: null };
  }
};

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/**
 * How much of the login's fullest plan window is used, in percent: the same request Claude Code makes for `/usage`,
 * which runs no model. Counts the five-hour window and every weekly one, also those for a single model.
 */
export const fetchClaudeCloudUsage = async (
  accessToken: string,
  timeoutMs = 4_000,
): Promise<{ ok: true; mostUsed: number } | { ok: false; status: number | null }> => {
  try {
    const response = await fetch(CLAUDE_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, status: response.status };
    const body = (await response.json()) as Record<string, unknown> | null;
    const usedOf = (window: unknown, field: string): number[] => {
      const used = (window as Record<string, unknown> | null | undefined)?.[field];
      return typeof used === "number" && Number.isFinite(used) ? [used] : [];
    };
    const limits = Array.isArray(body?.limits) ? (body.limits as Array<{ kind?: unknown } | null>) : [];
    const week = [
      ...usedOf(body?.seven_day, "utilization"),
      ...limits.flatMap((limit) => (limit?.kind === "weekly_all" ? usedOf(limit, "percent") : [])),
    ];
    if (week.length === 0) return { ok: false, status: response.status };
    return {
      ok: true,
      mostUsed: Math.max(
        ...week,
        ...["five_hour", "seven_day_opus", "seven_day_sonnet"].flatMap((name) => usedOf(body?.[name], "utilization")),
        ...limits.flatMap((limit) => (String(limit?.kind).startsWith("weekly") ? usedOf(limit, "percent") : [])),
      ),
    };
  } catch {
    return { ok: false, status: null };
  }
};
export const cancelClaudeCloudLogin = async (
  env: Cloudflare.Env,
  ownerId: string,
  loginId: string,
): Promise<void> => {
  if (!LOGIN_ID.test(loginId)) return;
  await runScript(env, ownerId, ["cancel", loginId], { timeoutMs: 30_000 });
};

export const signOutClaudeCloudAccount = async (
  env: Cloudflare.Env,
  ownerId: string,
  credentials: string,
): Promise<void> => {
  await runScript(env, ownerId, ["logout"], { timeoutMs: 60_000, extraEnv: { CREDENTIALS: credentials } });
};
