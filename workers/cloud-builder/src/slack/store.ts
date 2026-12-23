import { decryptToken, encryptToken, isCurrentTokenVersion } from "./crypto.js";
import { oneWorkspace, workspaceRepoDeletes, type WorkspaceScope } from "./repos.js";
import { oweRevocations, revocationsTableMissing, settleRevocations, type OwedRevocation } from "./revocations.js";

const d1 = (env: Cloudflare.Env): D1Database => {
  if (!env.DB) throw new Error("The DB binding is missing.");
  return env.DB;
};

export type SlackInstallation = {
  teamId: string;
  enterpriseId: string | null;
  teamName: string;
  appId: string;
  botUserId: string;
  botToken: string;
  installedBy: string;
  ownerId: string | null;
  homeFolder: string;
};

export type SlackThreadBinding = {
  teamId: string;
  channelId: string;
  threadKey: string;
  conversationId: string;
  ownerId: string;
  requesterUserId: string;
  lastTurnTs: string | null;
};

export type CachedSlackMessage = {
  ts: string;
  threadTs: string | null;
  userId: string | null;
  isBot: boolean;
  text: string;
  files: Array<{ name: string }>;
};

const HOUR_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = HOUR_MS;
const MESSAGE_RETENTION_MS = 14 * 24 * HOUR_MS;
const EVENT_RETENTION_MS = 2 * 24 * HOUR_MS;
const USER_CACHE_MS = 24 * HOUR_MS;

const RUNS_FOR_AN_OWNER =
  "EXISTS (SELECT 1 FROM slack_installations WHERE team_id = ?1 AND revoked_at IS NULL AND owner_id IS NOT NULL)";

const workspaceDeletes = (db: D1Database, workspaces: WorkspaceScope): D1PreparedStatement[] => [
  ...["slack_messages", "slack_users"].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE team_id IN (${workspaces.sql})`).bind(workspaces.value),
  ),
  ...workspaceRepoDeletes(db, workspaces),
];

export const saveInstallation = async (
  env: Cloudflare.Env,
  install: Omit<SlackInstallation, "ownerId" | "homeFolder"> & {
    scopes: string;
  },
): Promise<void> => {
  const sealed = await encryptToken(env, install.botToken);
  const db = d1(env);
  const prior = await db
    .prepare("SELECT installed_by FROM slack_installations WHERE team_id = ?")
    .bind(install.teamId)
    .first<{ installed_by: string }>();
  const ownerChanges = Boolean(prior && prior.installed_by !== install.installedBy);
  const upsert = db
    .prepare(
      `INSERT INTO slack_installations
       (team_id, enterprise_id, team_name, app_id, bot_user_id, bot_token_enc, scopes, installed_by, installed_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT (team_id) DO UPDATE SET
       enterprise_id = excluded.enterprise_id, team_name = excluded.team_name, app_id = excluded.app_id,
       bot_user_id = excluded.bot_user_id, bot_token_enc = excluded.bot_token_enc, scopes = excluded.scopes,
       owner_id = CASE WHEN slack_installations.installed_by = excluded.installed_by
         THEN slack_installations.owner_id ELSE NULL END,
       setup_owner_id = CASE WHEN slack_installations.installed_by = excluded.installed_by
         THEN slack_installations.setup_owner_id ELSE NULL END,
       installed_by = excluded.installed_by, installed_at = excluded.installed_at, revoked_at = NULL`,
    )
    .bind(
      install.teamId,
      install.enterpriseId,
      install.teamName,
      install.appId,
      install.botUserId,
      sealed,
      install.scopes,
      install.installedBy,
      Date.now(),
    );
  await db.batch([...(ownerChanges ? workspaceDeletes(db, oneWorkspace(install.teamId)) : []), upsert]);
};

export const installationActive = async (env: Cloudflare.Env, teamId: string): Promise<boolean> =>
  Boolean(
    await d1(env)
      .prepare("SELECT 1 FROM slack_installations WHERE team_id = ? AND revoked_at IS NULL AND owner_id IS NOT NULL")
      .bind(teamId)
      .first(),
  );

export const loadInstallation = async (
  env: Cloudflare.Env,
  teamId: string,
): Promise<SlackInstallation | null> => {
  const row = await d1(env)
    .prepare(
      `SELECT team_id, enterprise_id, team_name, app_id, bot_user_id, bot_token_enc,
              installed_by, owner_id, home_folder
       FROM slack_installations WHERE team_id = ? AND revoked_at IS NULL`,
    )
    .bind(teamId)
    .first<{
      team_id: string;
      enterprise_id: string | null;
      team_name: string;
      app_id: string;
      bot_user_id: string;
      bot_token_enc: string;
      installed_by: string;
      owner_id: string | null;
      home_folder: string | null;
    }>();
  if (!row) return null;
  let homeFolder = row.home_folder;
  if (!homeFolder) {
    homeFolder = workspaceHomeFolder(row.team_name, row.team_id);
    const taken = await d1(env)
      .prepare("SELECT 1 FROM slack_installations WHERE home_folder = ? AND team_id <> ? LIMIT 1")
      .bind(homeFolder, row.team_id)
      .first();
    if (taken) homeFolder = `${homeFolder} (${row.team_id})`;
    await d1(env)
      .prepare(
        "UPDATE slack_installations SET home_folder = ? WHERE team_id = ? AND home_folder IS NULL",
      )
      .bind(homeFolder, row.team_id)
      .run();
  }
  const botToken = await decryptToken(env, row.bot_token_enc);
  if (!isCurrentTokenVersion(env, row.bot_token_enc)) {
    await d1(env)
      .prepare("UPDATE slack_installations SET bot_token_enc = ? WHERE team_id = ? AND bot_token_enc = ?")
      .bind(await encryptToken(env, botToken), row.team_id, row.bot_token_enc)
      .run()
      .catch(() => undefined);
  }
  return {
    teamId: row.team_id,
    enterpriseId: row.enterprise_id,
    teamName: row.team_name,
    appId: row.app_id,
    botUserId: row.bot_user_id,
    botToken,
    installedBy: row.installed_by,
    ownerId: row.owner_id,
    homeFolder,
  };
};

const workspaceHomeFolder = (teamName: string, teamId: string): string => {
  const name = teamName
    .replace(/[\\/:*?"<>|\u0000-\u001f]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s]+|[.\s]+$/gu, "")
    .slice(0, 60);
  return `Slack/${name || teamId}`;
};

export const setInstallationOwner = async (
  env: Cloudflare.Env,
  teamId: string,
  ownerId: string | null,
): Promise<void> => {
  const db = d1(env);
  const prior = await db
    .prepare("SELECT owner_id, setup_owner_id FROM slack_installations WHERE team_id = ?")
    .bind(teamId)
    .first<{ owner_id: string | null; setup_owner_id: string | null }>();
  const holder = prior?.owner_id ?? prior?.setup_owner_id ?? null;
  const ownerChanges = Boolean(ownerId && holder !== ownerId);
  await db.batch([
    ...(ownerChanges ? workspaceDeletes(db, oneWorkspace(teamId)) : []),
    db
      .prepare(
        "UPDATE slack_installations SET setup_owner_id = COALESCE(?, owner_id, setup_owner_id), owner_id = ? WHERE team_id = ?",
      )
      .bind(ownerId, ownerId, teamId),
  ]);
};

export const installedAfter = async (env: Cloudflare.Env, teamId: string, at: number): Promise<boolean> =>
  Boolean(
    await d1(env)
      .prepare("SELECT 1 FROM slack_installations WHERE team_id = ? AND installed_at > ?")
      .bind(teamId, at)
      .first(),
  );

export const revokeInstallation = async (
  env: Cloudflare.Env,
  teamId: string,
): Promise<void> => {
  await d1(env).batch([
    d1(env)
      .prepare(
        "UPDATE slack_installations SET revoked_at = ?, bot_token_enc = 'revoked' WHERE team_id = ?",
      )
      .bind(Date.now(), teamId),
    ...workspaceDeletes(d1(env), oneWorkspace(teamId)),
  ]);
};

export const linkedOwner = async (
  env: Cloudflare.Env,
  teamId: string,
  slackUserId: string,
): Promise<string | null> => {
  const row = await d1(env)
    .prepare(
      "SELECT owner_id FROM slack_identities WHERE team_id = ? AND slack_user_id = ?",
    )
    .bind(teamId, slackUserId)
    .first<{ owner_id: string }>();
  return row?.owner_id ?? null;
};

export const linkIdentity = async (
  env: Cloudflare.Env,
  teamId: string,
  slackUserId: string,
  ownerId: string,
): Promise<void> => {
  await d1(env)
    .prepare(
      `INSERT INTO slack_identities (team_id, slack_user_id, owner_id, linked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (team_id, slack_user_id) DO UPDATE SET owner_id = excluded.owner_id, linked_at = excluded.linked_at`,
    )
    .bind(teamId, slackUserId, ownerId, Date.now())
    .run();
};

export const unlinkIdentity = async (
  env: Cloudflare.Env,
  teamId: string,
  slackUserId: string,
): Promise<boolean> => {
  const result = await d1(env)
    .prepare(
      "DELETE FROM slack_identities WHERE team_id = ? AND slack_user_id = ?",
    )
    .bind(teamId, slackUserId)
    .run();
  return (result.meta.changes ?? 0) > 0;
};

const HELD_BY_OWNER = "(owner_id = ?1 OR (owner_id IS NULL AND setup_owner_id = ?1))";

const endOwnerWorkspaces = (db: D1Database, workspaces: WorkspaceScope, now: number): D1PreparedStatement[] => {
  const ownerId = workspaces.value;
  return [
    ...workspaceDeletes(db, workspaces),
    ...["slack_workspace_settings", "slack_preview_settings"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE team_id IN (${workspaces.sql})`).bind(ownerId),
    ),
    db
      .prepare(
        `UPDATE slack_previews SET created_at = 0, repo = NULL, commit_sha = NULL WHERE team_id IN (${workspaces.sql})`,
      )
      .bind(ownerId),
    db
      .prepare(
        `UPDATE slack_installations SET revoked_at = COALESCE(revoked_at, ?2), bot_token_enc = 'revoked',
           owner_id = NULL, setup_owner_id = NULL, installed_by = ''
         WHERE ${HELD_BY_OWNER}`,
      )
      .bind(ownerId, now),
    db.prepare("UPDATE slack_installations SET setup_owner_id = NULL WHERE setup_owner_id = ?").bind(ownerId),
  ];
};

export const purgeSlackOwner = async (
  env: Cloudflare.Env,
  ownerId: string,
  mode: "reset" | "delete",
): Promise<void> => {
  const db = d1(env);
  const threads = db.prepare("DELETE FROM slack_threads WHERE owner_id = ?").bind(ownerId);
  if (mode === "reset") {
    await threads.run();
    return;
  }
  const now = Date.now();
  const workspaces = { sql: `SELECT team_id FROM slack_installations WHERE ${HELD_BY_OWNER}`, value: ownerId };
  const owing = oweRevocations(db, workspaces, now);
  const erase = [
    ...endOwnerWorkspaces(db, workspaces, now),
    db.prepare("DELETE FROM slack_identities WHERE owner_id = ?").bind(ownerId),
    threads,
  ];
  let owed: OwedRevocation[] = [];
  try {
    const results = await db.batch<OwedRevocation>([...owing, ...erase]);
    owed = results.slice(0, owing.length).flatMap((result) => result.results);
  } catch (error) {
    if (!revocationsTableMissing(error)) throw error;
    console.error(JSON.stringify({ event: "slack_revocations_skipped", reason: "migration 0059 is not applied" }));
    await db.batch(erase);
  }
  await settleRevocations(env, owed);
};

export const loadThread = async (
  env: Cloudflare.Env,
  teamId: string,
  channelId: string,
  threadKey: string,
): Promise<SlackThreadBinding | null> => {
  const row = await d1(env)
    .prepare(
      `SELECT conversation_id, owner_id, requester_user_id, last_turn_ts
       FROM slack_threads WHERE team_id = ? AND channel_id = ? AND thread_key = ?`,
    )
    .bind(teamId, channelId, threadKey)
    .first<{
      conversation_id: string;
      owner_id: string;
      requester_user_id: string;
      last_turn_ts: string | null;
    }>();
  if (!row) return null;
  return {
    teamId,
    channelId,
    threadKey,
    conversationId: row.conversation_id,
    ownerId: row.owner_id,
    requesterUserId: row.requester_user_id,
    lastTurnTs: row.last_turn_ts,
  };
};

export const saveThread = async (
  env: Cloudflare.Env,
  binding: SlackThreadBinding,
): Promise<void> => {
  await d1(env)
    .prepare(
      `INSERT INTO slack_threads
       (team_id, channel_id, thread_key, conversation_id, owner_id, requester_user_id, created_at, last_turn_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (team_id, channel_id, thread_key) DO UPDATE SET last_turn_ts = excluded.last_turn_ts,
       conversation_id = excluded.conversation_id, owner_id = excluded.owner_id`,
    )
    .bind(
      binding.teamId,
      binding.channelId,
      binding.threadKey,
      binding.conversationId,
      binding.ownerId,
      binding.requesterUserId,
      Date.now(),
      binding.lastTurnTs,
    )
    .run();
};

export const cacheMessage = async (
  env: Cloudflare.Env,
  teamId: string,
  channelId: string,
  message: CachedSlackMessage,
): Promise<void> => {
  await d1(env)
    .prepare(
      `INSERT INTO slack_messages (team_id, channel_id, ts, thread_ts, user_id, is_bot, text, files_json, received_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE ${RUNS_FOR_AN_OWNER}
     ON CONFLICT (team_id, channel_id, ts) DO UPDATE SET text = excluded.text, files_json = excluded.files_json`,
    )
    .bind(
      teamId,
      channelId,
      message.ts,
      message.threadTs,
      message.userId,
      message.isBot ? 1 : 0,
      message.text.slice(0, 8_000),
      message.files.length
        ? JSON.stringify(message.files.slice(0, 10))
        : null,
      Date.now(),
    )
    .run();
};

/** Rows leave one sweep early, so none outlives its limit while waiting for the next. */
export const sweepSlackCache = async (env: Cloudflare.Env): Promise<void> => {
  const db = d1(env);
  const before = Date.now() + SWEEP_INTERVAL_MS;
  await db.batch([
    db.prepare("DELETE FROM slack_messages WHERE received_at <= ?").bind(before - MESSAGE_RETENTION_MS),
    db.prepare("DELETE FROM slack_events WHERE received_at <= ?").bind(before - EVENT_RETENTION_MS),
    db.prepare("DELETE FROM slack_users WHERE fetched_at <= ?").bind(before - USER_CACHE_MS),
  ]);
};

export const reviseCachedMessage = async (
  env: Cloudflare.Env,
  teamId: string,
  channelId: string,
  ts: string,
  revised: { text: string; files: Array<{ name: string }> } | null,
): Promise<void> => {
  const db = d1(env);
  await (revised
    ? db
        .prepare(
          `UPDATE slack_messages SET text = ?4, files_json = ?5
           WHERE team_id = ?1 AND channel_id = ?2 AND ts = ?3 AND ${RUNS_FOR_AN_OWNER}`,
        )
        .bind(
          teamId,
          channelId,
          ts,
          revised.text.slice(0, 8_000),
          revised.files.length ? JSON.stringify(revised.files.slice(0, 10)) : null,
        )
    : db.prepare("DELETE FROM slack_messages WHERE team_id = ? AND channel_id = ? AND ts = ?").bind(teamId, channelId, ts)
  ).run();
};

const toCached = (row: {
  ts: string;
  thread_ts: string | null;
  user_id: string | null;
  is_bot: number;
  text: string;
  files_json: string | null;
}): CachedSlackMessage => ({
  ts: row.ts,
  threadTs: row.thread_ts,
  userId: row.user_id,
  isBot: row.is_bot === 1,
  text: row.text,
  files: row.files_json
    ? (JSON.parse(row.files_json) as Array<{ name: string }>)
    : [],
});

export const cachedThread = async (
  env: Cloudflare.Env,
  teamId: string,
  channelId: string,
  threadTs: string,
  limit = 40,
): Promise<CachedSlackMessage[]> => {
  const rows = await d1(env)
    .prepare(
      `SELECT ts, thread_ts, user_id, is_bot, text, files_json FROM (
         SELECT ts, thread_ts, user_id, is_bot, text, files_json FROM slack_messages
          WHERE team_id = ? AND channel_id = ? AND ts = ?
         UNION ALL
         SELECT ts, thread_ts, user_id, is_bot, text, files_json FROM slack_messages
          WHERE team_id = ? AND channel_id = ? AND thread_ts = ? AND ts <> ?
       )
      ORDER BY CAST(ts AS REAL) DESC LIMIT ?`,
    )
    .bind(teamId, channelId, threadTs, teamId, channelId, threadTs, threadTs, limit)
    .all<Parameters<typeof toCached>[0]>();
  return rows.results.map(toCached).reverse();
};

export const cachedChannel = async (
  env: Cloudflare.Env,
  teamId: string,
  channelId: string,
  beforeTs: string,
  limit = 12,
): Promise<CachedSlackMessage[]> => {
  const rows = await d1(env)
    .prepare(
      `SELECT ts, thread_ts, user_id, is_bot, text, files_json FROM slack_messages
      WHERE team_id = ? AND channel_id = ? AND (thread_ts IS NULL OR thread_ts = ts) AND CAST(ts AS REAL) < CAST(? AS REAL)
      ORDER BY CAST(ts AS REAL) DESC LIMIT ?`,
    )
    .bind(teamId, channelId, beforeTs, limit)
    .all<Parameters<typeof toCached>[0]>();
  return rows.results.map(toCached).reverse();
};

export const claimEvent = async (
  env: Cloudflare.Env,
  eventId: string,
): Promise<boolean> => {
  const result = await d1(env)
    .prepare(
      "INSERT INTO slack_events (event_id, received_at) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(eventId, Date.now())
    .run();
  return (result.meta.changes ?? 0) > 0;
};

export type SlackUserProfile = {
  name: string;
  realName: string | null;
  email: string | null;
  tz: string | null;
};

export const cachedUser = async (
  env: Cloudflare.Env,
  teamId: string,
  slackUserId: string,
): Promise<SlackUserProfile | null> => {
  const row = await d1(env)
    .prepare(
      "SELECT name, real_name, email, tz, fetched_at FROM slack_users WHERE team_id = ? AND slack_user_id = ?",
    )
    .bind(teamId, slackUserId)
    .first<{
      name: string;
      real_name: string | null;
      email: string | null;
      tz: string | null;
      fetched_at: number;
    }>();
  if (!row || Date.now() - row.fetched_at > USER_CACHE_MS) return null;
  return {
    name: row.name,
    realName: row.real_name,
    email: row.email,
    tz: row.tz,
  };
};

export const saveUser = async (
  env: Cloudflare.Env,
  teamId: string,
  slackUserId: string,
  profile: SlackUserProfile,
): Promise<void> => {
  await d1(env)
    .prepare(
      `INSERT INTO slack_users (team_id, slack_user_id, name, real_name, email, tz, fetched_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${RUNS_FOR_AN_OWNER}
     ON CONFLICT (team_id, slack_user_id) DO UPDATE SET name = excluded.name, real_name = excluded.real_name,
       email = excluded.email, tz = excluded.tz, fetched_at = excluded.fetched_at`,
    )
    .bind(
      teamId,
      slackUserId,
      profile.name,
      profile.realName,
      profile.email,
      profile.tz,
      Date.now(),
    )
    .run();
};

export const threadOwnerOf = async (
  env: Cloudflare.Env,
  teamId: string,
  conversationId: string,
): Promise<string | null> => {
  const row = await d1(env)
    .prepare(
      "SELECT owner_id FROM slack_threads WHERE team_id = ? AND conversation_id = ? LIMIT 1",
    )
    .bind(teamId, conversationId)
    .first<{ owner_id: string }>();
  return row?.owner_id ?? null;
};
