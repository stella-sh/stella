const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_WEB_BASE = "https://github.com";
const USER_AGENT = "stella-cloud";
// GitHub rejects App JWTs that expire more than 10 minutes out.
const APP_JWT_TTL_SECONDS = 540;
// Backdating iat absorbs clock drift ("issued in the future").
const APP_JWT_BACKDATE_SECONDS = 60;
const USER_INSTALLATION_PAGES = 3;

export const INSTALLATION_ID_PATTERN = /^[0-9]{1,20}$/;

export const installationIndex = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("The DB binding is missing.");
  return env.DB;
};

type GithubSecret =
  | "GITHUB_APP_ID"
  | "GITHUB_APP_PRIVATE_KEY"
  | "GITHUB_APP_SLUG"
  | "GITHUB_APP_CLIENT_ID"
  | "GITHUB_APP_CLIENT_SECRET"
  | "GITHUB_WEBHOOK_SECRET";

export type GithubAppKind = "projects" | "slack";

export const githubSecret = (
  env: Cloudflare.Env,
  name: GithubSecret,
  app: GithubAppKind = "projects",
): string | undefined =>
  (env as unknown as Partial<Record<string, string>>)[app === "slack" ? `SLACK_${name}` : name]?.trim() ||
  undefined;

export class GithubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubError";
  }
}

export class GithubInstallationGoneError extends GithubError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GithubInstallationGoneError";
  }
}

const NOT_CONFIGURED = "GitHub projects aren't configured on this deployment yet.";

export const githubAppConfigured = (env: Cloudflare.Env, app: GithubAppKind = "projects"): boolean =>
  Boolean(
    githubSecret(env, "GITHUB_APP_ID", app) &&
      githubSecret(env, "GITHUB_APP_PRIVATE_KEY", app) &&
      githubSecret(env, "GITHUB_APP_SLUG", app) &&
      githubSecret(env, "GITHUB_APP_CLIENT_ID", app) &&
      githubSecret(env, "GITHUB_APP_CLIENT_SECRET", app),
  );

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const pemBody = (pem: string, label: string): Uint8Array | null => {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`).exec(pem);
  if (!match) return null;
  try {
    return Uint8Array.from(atob(match[1]!.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
};

const derLength = (length: number): number[] => {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let remaining = length; remaining > 0; remaining >>= 8) bytes.unshift(remaining & 0xff);
  return [0x80 | bytes.length, ...bytes];
};

const derTagged = (tag: number, body: Uint8Array): Uint8Array => {
  const header = [tag, ...derLength(body.length)];
  const out = new Uint8Array(header.length + body.length);
  out.set(header, 0);
  out.set(body, header.length);
  return out;
};

const RSA_ALGORITHM_IDENTIFIER = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

/**
 * GitHub issues App keys as PKCS#1 ("BEGIN RSA PRIVATE KEY"), which WebCrypto
 * cannot import; wrap the same DER in a PKCS#8 envelope.
 */
const pkcs8Der = (pem: string): Uint8Array => {
  const pkcs8 = pemBody(pem, "PRIVATE KEY");
  if (pkcs8) return pkcs8;
  const pkcs1 = pemBody(pem, "RSA PRIVATE KEY");
  if (!pkcs1) throw new GithubError("The GitHub app private key on this deployment couldn't be loaded.");
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const key = derTagged(0x04, pkcs1);
  const body = new Uint8Array(version.length + RSA_ALGORITHM_IDENTIFIER.length + key.length);
  body.set(version, 0);
  body.set(RSA_ALGORITHM_IDENTIFIER, version.length);
  body.set(key, version.length + RSA_ALGORITHM_IDENTIFIER.length);
  return derTagged(0x30, body);
};

const appJwt = async (env: Cloudflare.Env, app: GithubAppKind = "projects"): Promise<string> => {
  const appId = githubSecret(env, "GITHUB_APP_ID", app);
  const rawKey = githubSecret(env, "GITHUB_APP_PRIVATE_KEY", app);
  if (!appId || !rawKey) throw new GithubError(NOT_CONFIGURED);
  const pem = rawKey.includes("\\n") ? rawKey.replaceAll("\\n", "\n") : rawKey;
  let key: CryptoKey;
  try {
    const der = pkcs8Der(pem);
    const owned = new Uint8Array(der.byteLength);
    owned.set(der);
    key = await crypto.subtle.importKey(
      "pkcs8",
      owned,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new GithubError("The GitHub app private key on this deployment couldn't be loaded.");
  }
  const now = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = base64Url(
    encoder.encode(
      JSON.stringify({ iss: appId, iat: now - APP_JWT_BACKDATE_SECONDS, exp: now + APP_JWT_TTL_SECONDS }),
    ),
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`;
};

const headers = (authorization: string): Record<string, string> => ({
  authorization,
  accept: "application/vnd.github+json",
  "content-type": "application/json",
  "user-agent": USER_AGENT,
  "x-github-api-version": "2022-11-28",
});

export const githubHeaders = (authorization: string): Record<string, string> => headers(authorization);

const errorText = async (response: Response, fallback: string): Promise<string> => {
  const payload = (await response.json().catch(() => null)) as { message?: string } | null;
  return payload?.message ? `${fallback} (${payload.message})` : fallback;
};

export const mintInstallationToken = async (
  env: Cloudflare.Env,
  args: {
    installationId: string;
    repo?: string;
    permissions?: Record<string, "read" | "write">;
    app?: GithubAppKind;
  },
): Promise<{ token: string; expiresAt: number }> => {
  const response = await fetch(
    `${GITHUB_API_BASE}/app/installations/${encodeURIComponent(args.installationId)}/access_tokens`,
    {
      method: "POST",
      headers: headers(`Bearer ${await appJwt(env, args.app)}`),
      body: JSON.stringify({
        ...(args.repo ? { repositories: [args.repo] } : {}),
        ...(args.permissions ? { permissions: args.permissions } : {}),
      }),
    },
  );
  if (!response.ok) {
    if (response.status === 404 || response.status === 403) {
      throw new GithubInstallationGoneError(
        await errorText(
          response,
          response.status === 404
            ? "That GitHub installation is gone. Reconnect GitHub in Settings › Privacy › Cloud projects."
            : "That GitHub installation is suspended.",
        ),
        response.status,
      );
    }
    throw new GithubError(
      await errorText(
        response,
        response.status === 404
          ? "That GitHub installation is gone. Reconnect GitHub in Settings › Privacy › Cloud projects."
          : "GitHub wouldn't issue an access token for this project.",
      ),
    );
  }
  const payload = (await response.json()) as { token?: string; expires_at?: string };
  if (!payload.token) throw new GithubError("GitHub returned an empty access token.");
  return {
    token: payload.token,
    expiresAt: payload.expires_at ? Date.parse(payload.expires_at) : Date.now() + 3_600_000,
  };
};

export const revokeInstallation = async (
  env: Cloudflare.Env,
  installationId: string,
  app: GithubAppKind = "projects",
): Promise<void> => {
  if (!INSTALLATION_ID_PATTERN.test(installationId)) return;
  const response = await fetch(`${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}`, {
    method: "DELETE",
    headers: headers(`Bearer ${await appJwt(env, app)}`),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 204 || response.status === 404) return;
  throw new Error(await errorText(response, `GitHub installation revocation failed (${response.status})`));
};

export type InstallationAccount = { accountLogin: string; accountType: string; accountId: number };

const EMPTY_ACCOUNT: InstallationAccount = { accountLogin: "", accountType: "", accountId: 0 };

const accountOf = (account?: { login?: string; type?: string; id?: number }): InstallationAccount => ({
  accountLogin: account?.login ?? "",
  accountType: account?.type ?? "",
  accountId: typeof account?.id === "number" ? account.id : 0,
});

export const fetchInstallationAccount = async (
  env: Cloudflare.Env,
  installationId: string,
  app: GithubAppKind = "projects",
): Promise<InstallationAccount | null> => {
  try {
    const response = await fetch(`${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}`, {
      headers: headers(`Bearer ${await appJwt(env, app)}`),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { account?: { login?: string; type?: string; id?: number } };
    return accountOf(payload.account);
  } catch {
    return null;
  }
};

export const fetchInstallationState = async (
  env: Cloudflare.Env,
  installationId: string,
  app: GithubAppKind = "projects",
): Promise<"active" | "suspended" | "revoked" | null> => {
  try {
    const response = await fetch(`${GITHUB_API_BASE}/app/installations/${encodeURIComponent(installationId)}`, {
      headers: headers(`Bearer ${await appJwt(env, app)}`),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return "revoked";
    if (!response.ok) return null;
    const payload = (await response.json()) as { suspended_at?: string | null };
    return payload.suspended_at ? "suspended" : "active";
  } catch {
    return null;
  }
};

export const githubAuthorizeUrl = (
  env: Cloudflare.Env,
  state: string,
  redirectUri: string,
  app: GithubAppKind = "projects",
): string => {
  const clientId = githubSecret(env, "GITHUB_APP_CLIENT_ID", app);
  if (!clientId) throw new GithubError(NOT_CONFIGURED);
  const url = new URL(`${GITHUB_WEB_BASE}/login/oauth/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri);
  return url.toString();
};

export const githubInstallUrl = (env: Cloudflare.Env, state: string, app: GithubAppKind = "projects"): string => {
  const slug = githubSecret(env, "GITHUB_APP_SLUG", app);
  if (!slug) throw new GithubError(NOT_CONFIGURED);
  const url = new URL(`${GITHUB_WEB_BASE}/apps/${encodeURIComponent(slug)}/installations/new`);
  url.searchParams.set("state", state);
  return url.toString();
};

export const exchangeUserCode = async (
  env: Cloudflare.Env,
  code: string,
  redirectUri: string,
  app: GithubAppKind = "projects",
): Promise<string> => {
  const clientId = githubSecret(env, "GITHUB_APP_CLIENT_ID", app);
  const clientSecret = githubSecret(env, "GITHUB_APP_CLIENT_SECRET", app);
  if (!clientId || !clientSecret) throw new GithubError(NOT_CONFIGURED);
  const response = await fetch(`${GITHUB_WEB_BASE}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": USER_AGENT },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
  });
  const payload = (await response.json().catch(() => null)) as {
    access_token?: string;
    error_description?: string;
  } | null;
  if (!response.ok || !payload?.access_token) {
    throw new GithubError(
      payload?.error_description
        ? `GitHub wouldn't confirm who is connecting (${payload.error_description})`
        : "GitHub wouldn't confirm who is connecting.",
    );
  }
  return payload.access_token;
};

export const fetchOAuthUser = async (userToken: string): Promise<{ login: string; id: number }> => {
  const response = await fetch(`${GITHUB_API_BASE}/user`, { headers: headers(`Bearer ${userToken}`) });
  if (!response.ok) throw new GithubError(await errorText(response, "GitHub wouldn't identify that user."));
  const payload = (await response.json()) as { login?: string; id?: number };
  if (!payload.login || typeof payload.id !== "number") {
    throw new GithubError("GitHub wouldn't identify that user.");
  }
  return { login: payload.login, id: payload.id };
};

export type UserInstallation = { id: number; account?: { login?: string; type?: string; id?: number } };

export const listUserInstallations = async (userToken: string): Promise<UserInstallation[]> => {
  const collected: UserInstallation[] = [];
  for (let page = 1; page <= USER_INSTALLATION_PAGES; page += 1) {
    const response = await fetch(`${GITHUB_API_BASE}/user/installations?per_page=100&page=${page}`, {
      headers: headers(`Bearer ${userToken}`),
    });
    if (!response.ok) {
      throw new GithubError(
        await errorText(response, "GitHub wouldn't list the installations for that account."),
      );
    }
    const batch = ((await response.json()) as { installations?: Array<Partial<UserInstallation>> })
      .installations ?? [];
    for (const item of batch) {
      if (typeof item.id === "number") collected.push({ id: item.id, account: item.account });
    }
    if (batch.length < 100) break;
  }
  return collected;
};

export type UserRepoPermission = "read" | "write";

export type UserInstallationRepo = {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  permission: UserRepoPermission;
};

const USER_REPO_PAGES = 10;

const userPermission = (permissions?: Partial<Record<string, boolean>>): UserRepoPermission | null =>
  permissions?.admin || permissions?.maintain || permissions?.push
    ? "write"
    : permissions?.triage || permissions?.pull
      ? "read"
      : null;

// Seeing an installation in /user/installations only means the user can reach one of its repositories.
export const listUserInstallationRepos = async (
  userToken: string,
  installationId: string,
): Promise<{ repos: UserInstallationRepo[]; truncated: boolean }> => {
  const repos: UserInstallationRepo[] = [];
  let truncated = false;
  for (let page = 1; page <= USER_REPO_PAGES; page += 1) {
    const response = await fetch(
      `${GITHUB_API_BASE}/user/installations/${encodeURIComponent(installationId)}/repositories?per_page=100&page=${page}`,
      { headers: headers(`Bearer ${userToken}`), signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) {
      throw new GithubError(await errorText(response, "GitHub wouldn't list the repositories you can reach."));
    }
    const batch =
      ((await response.json()) as {
        repositories?: Array<{
          full_name?: string;
          private?: boolean;
          default_branch?: string;
          permissions?: Partial<Record<string, boolean>>;
        }>;
      }).repositories ?? [];
    for (const repo of batch) {
      const permission = userPermission(repo.permissions);
      if (!repo.full_name || !permission) continue;
      repos.push({
        fullName: repo.full_name.slice(0, 200),
        private: repo.private === true,
        defaultBranch: (repo.default_branch ?? "").slice(0, 255),
        permission,
      });
    }
    if (batch.length < 100) break;
    if (page === USER_REPO_PAGES) truncated = true;
  }
  return { repos, truncated };
};

export const userRepoPermission = (
  repos: readonly UserInstallationRepo[] | null,
  fullName: string,
): UserRepoPermission | null =>
  repos?.find((repo) => repo.fullName.toLowerCase() === fullName.toLowerCase())?.permission ?? null;

export const parseUserRepos = (raw: string | null): UserInstallationRepo[] | null => {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (repo): repo is UserInstallationRepo =>
        typeof repo?.fullName === "string" && (repo.permission === "read" || repo.permission === "write"),
    );
  } catch {
    return null;
  }
};

/**
 * The installation id in GitHub's setup redirect is attacker-supplied. The
 * App's view of an installation is conclusive only for a User-account
 * installation.
 */
export const verifyInstallationBelongsToUser = async (
  env: Cloudflare.Env,
  userToken: string,
  installationId: string,
): Promise<{ ok: true; account: InstallationAccount } | { ok: false; reason: string }> => {
  try {
    const match = (await listUserInstallations(userToken)).find(
      (item) => String(item.id) === installationId,
    );
    if (match) return { ok: true, account: accountOf(match.account) };
    return {
      ok: false,
      reason:
        "That GitHub account can't reach the installation the link named. Start the connection again from Stella.",
    };
  } catch {
    const account = await fetchInstallationAccount(env, installationId);
    if (!account) return { ok: false, reason: "GitHub didn't answer for that installation. Try again." };
    const user = await fetchOAuthUser(userToken);
    if (account.accountType === "User" && account.accountId > 0 && account.accountId === user.id) {
      return { ok: true, account };
    }
    return {
      ok: false,
      reason:
        "Stella couldn't confirm that installation belongs to the GitHub account you signed in with. Start the connection again from Stella.",
    };
  }
};

export { EMPTY_ACCOUNT };
