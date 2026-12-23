import { revokeInstallation as revokeGithubInstallation } from "../projects/github.js";
import { SlackApiError, slackCall } from "./api.js";
import { slackSecret } from "./config.js";
import { decryptToken } from "./crypto.js";
import type { WorkspaceScope } from "./repos.js";

// The hourly sweep that drops a row can come up to an hour late.
const KEEP_TOKEN_MS = (7 * 24 - 1) * 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 10_000;
const SWEEP_LIMIT = 50;
const ALREADY_REVOKED = new Set(["token_revoked", "token_expired", "account_inactive", "invalid_auth"]);

export type OwedRevocation = {
  kind: "slack" | "github";
  ref: string;
  token_enc: string | null;
  created_at: number;
};

const d1 = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("The DB binding is missing.");
  return env.DB;
};

export const revocationsTableMissing = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table: slack_revocations");

/** Runs in the batch that erases the workspaces, before their rows go. Each statement returns the rows it queued. */
export const oweRevocations = (db: D1Database, workspaces: WorkspaceScope, now: number): D1PreparedStatement[] => [
  db
    .prepare(
      `INSERT INTO slack_revocations (kind, ref, token_enc, created_at)
       SELECT 'slack', team_id, bot_token_enc, ?2 FROM slack_installations
        WHERE team_id IN (${workspaces.sql}) AND revoked_at IS NULL
       ON CONFLICT (kind, ref) DO UPDATE SET token_enc = excluded.token_enc, created_at = excluded.created_at
       RETURNING kind, ref, token_enc, created_at`,
    )
    .bind(workspaces.value, now),
  db
    .prepare(
      `INSERT INTO slack_revocations (kind, ref, token_enc, created_at)
       SELECT DISTINCT 'github', installation_id, NULL, ?2 FROM slack_github_connections
        WHERE team_id IN (${workspaces.sql}) AND status <> 'revoked'
       ON CONFLICT (kind, ref) DO UPDATE SET created_at = excluded.created_at
       RETURNING kind, ref, token_enc, created_at`,
    )
    .bind(workspaces.value, now),
];

const usedAgain = async (env: Cloudflare.Env, owed: OwedRevocation): Promise<boolean> =>
  Boolean(
    await d1(env)
      .prepare(
        owed.kind === "slack"
          ? "SELECT 1 FROM slack_installations WHERE team_id = ? AND revoked_at IS NULL"
          : "SELECT 1 FROM slack_github_connections WHERE installation_id = ? LIMIT 1",
      )
      .bind(owed.ref)
      .first(),
  );

const slackRefusal = async (call: Promise<unknown>): Promise<SlackApiError | null> => {
  try {
    await call;
    return null;
  } catch (error) {
    if (!(error instanceof SlackApiError) || error.status !== undefined) throw error;
    return ALREADY_REVOKED.has(error.code) ? null : error;
  }
};

const revokeSlack = async (env: Cloudflare.Env, sealed: string): Promise<void> => {
  const token = await decryptToken(env, sealed);
  const call = (method: string, args: Record<string, unknown>) =>
    slackRefusal(slackCall(token, method, args, 0, AbortSignal.timeout(CALL_TIMEOUT_MS)));
  const uninstall = await call("apps.uninstall", {
    client_id: slackSecret(env, "SLACK_CLIENT_ID"),
    client_secret: slackSecret(env, "SLACK_CLIENT_SECRET"),
  });
  // Slack may refuse to let a granular bot token uninstall its app (no_permission); any token can revoke itself.
  const refused = uninstall && (await call("auth.revoke", {}));
  if (refused) throw refused;
};

export const settleRevocations = async (env: Cloudflare.Env, owed: OwedRevocation[]): Promise<void> => {
  await Promise.all(
    owed.map(async (row) => {
      try {
        const kept = await usedAgain(env, row);
        if (!kept) {
          if (row.kind === "github") await revokeGithubInstallation(env, row.ref, "slack");
          else if (row.token_enc) await revokeSlack(env, row.token_enc);
        }
        await d1(env)
          .prepare("DELETE FROM slack_revocations WHERE kind = ? AND ref = ? AND created_at = ?")
          .bind(row.kind, row.ref, row.created_at)
          .run();
        console.log(JSON.stringify({ event: "slack_revocation_settled", kind: row.kind, ref: row.ref, kept }));
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "slack_revocation_failed",
            kind: row.kind,
            ref: row.ref,
            message: error instanceof Error ? error.message.slice(0, 200) : String(error),
          }),
        );
      }
    }),
  );
};

export const sweepSlackRevocations = async (env: Cloudflare.Env): Promise<void> => {
  const db = d1(env);
  const expired = await db
    .prepare("DELETE FROM slack_revocations WHERE created_at <= ? RETURNING kind, ref")
    .bind(Date.now() - KEEP_TOKEN_MS)
    .all<{ kind: string; ref: string }>();
  for (const { kind, ref } of expired.results) {
    console.error(JSON.stringify({ event: "slack_revocation_expired", kind, ref }));
  }
  const { results } = await db
    .prepare("SELECT kind, ref, token_enc, created_at FROM slack_revocations LIMIT ?")
    .bind(SWEEP_LIMIT)
    .all<OwedRevocation>();
  await settleRevocations(env, results);
};