import { dormantDomain } from './dormant-threads.js';
import { eventArchiveDomain } from "./event-archive.js";
import { catalogDomain, routeDrive } from "./drive-routes.js";
import { historyDomain, routeHistory } from "./history-routes.js";
import { storageStagesDomain } from "./storage-stages.js";
import { storeHomeDomain } from "./store-home.js";
import { empty } from "./args.js";
import { agentEventsDomain } from "./domains/agent-events.js";
import { agentReportsDomain } from "./domains/agent-reports.js";
import { agentThreadsDomain } from "./domains/agent-threads.js";
import { appSourceDomain } from "./domains/app-source.js";
import { billingDomain } from "./domains/billing.js";
import { conversationsDomain } from "./domains/conversations.js";
import { devicesDomain } from "./domains/devices.js";
import { homeDomain } from "./domains/home.js";
import { driveDomain } from "./domains/drive.js";
import { schedulesDomain } from "./domains/schedules.js";
import { preferencesDomain } from "./domains/preferences.js";
import { gpuReminderDomain } from "../gpu/reminder.js";
import { gpuDomain } from "../gpu/domain.js";
import { feedbackDomain } from "./domains/feedback.js";
import { accountDomain } from "./domains/account.js";
import { sharesDomain } from "./domains/shares.js";
import { searchDomain } from "./domains/search.js";
import { mediaDomain } from "./domains/media.js";
import { voiceDomain } from "./domains/voice.js";
import { abuseDomain } from "./domains/abuse.js";
import { freeComputerDomain } from "./domains/free-computer.js";
import { integrationsDomain } from "./domains/integrations.js";
import { enginesDomain } from "./domains/engines.js";
import { providersDomain } from "./domains/providers.js";
import { projectsDomain } from "./domains/projects.js";
import { browserDomain } from "./domains/browser.js";
import { userAsksDomain } from "./domains/user-asks.js";
import { claudeSessionsDomain } from "./domains/claude-sessions.js";
import { agentLogsDomain } from "./domains/agent-logs.js";
import { emailDomain } from "./domains/email.js";
import { mcpServersDomain } from "./domains/mcp-servers.js";
import { viewsDomain } from "./domains/views.js";
import { deviceOfflineDomain } from "./domains/device-offline.js";
import { savedValuesDomain } from "./domains/saved-values.js";
import { viewStorageDomain } from "./domains/view-storage.js";
import { togetherDomain } from "./domains/together.js";
import { viewIndexDomain } from "./domains/view-index.js";
import { activityDomain } from "./domains/activity.js";
import { presenceDomain } from "./domains/presence.js";
import { alwaysOnDomain } from "./domains/always-on.js";
import { repeatedAsksDomain } from "./domains/repeated-asks.js";
import { answerDaysDomain } from "./domains/answer-days.js";
import { RATE_LIMIT_MIGRATION } from "./rate-limit.js";
import { OWNER_JOBS_KIND_INDEX_MIGRATION } from "./owner-schema.js";
import type { ViewName } from "@stella/contracts/backend/api";
import { createOwnerRegistry, type OwnerDomain, type ViewDef } from "./registry.js";

import { archiveDomain } from "./archive-routes.js";

const systemDomain: OwnerDomain = {
  name: "system",
  migrations: [RATE_LIMIT_MIGRATION, OWNER_JOBS_KIND_INDEX_MIGRATION],
  calls: {
    "system.ping": {
      scope: "owner",
      parse: empty(),
      handler: (ctx) => ({ now: ctx.now }),
    },
  },
};

export const ownerDomains: OwnerDomain[] = [
  systemDomain,
  conversationsDomain,
  agentThreadsDomain,
  billingDomain,
  devicesDomain,
  appSourceDomain,
  homeDomain,
  driveDomain,
  schedulesDomain,
  preferencesDomain,
  feedbackDomain,
  accountDomain,
  sharesDomain,
  searchDomain,
  mediaDomain,
  voiceDomain,
  abuseDomain,
  integrationsDomain,
  enginesDomain,
  providersDomain,
  projectsDomain,
  browserDomain,
  userAsksDomain,
  claudeSessionsDomain,
  agentEventsDomain,
  agentReportsDomain,
  emailDomain,
  agentLogsDomain,
  mcpServersDomain,
  deviceOfflineDomain,
  savedValuesDomain,
  viewStorageDomain,
  togetherDomain,
  viewsDomain,
  viewIndexDomain,
  activityDomain,
  presenceDomain,
  freeComputerDomain,
  alwaysOnDomain,
  repeatedAsksDomain,
  answerDaysDomain,
  gpuDomain,
  gpuReminderDomain,
  historyDomain,
  eventArchiveDomain,
  catalogDomain,
  archiveDomain,
  dormantDomain,
  storageStagesDomain,
  storeHomeDomain,
];

type ViewMeta = Pick<ViewDef<ViewName>, "key" | "tables" | "clock">;

const DEFAULT_VIEW_META: Partial<Record<ViewName, ViewMeta>> = {
  "account.resetStatus": { tables: ["owner_state"] },
  "appSource.fork": { tables: ["app_source_fork", "app_source_fork_push", "web_renderer"] },
  "appSource.update": {
    clock: true,
    tables: ["app_source_update", "app_source_update_prep", "app_source_update_request", "app_source_settings"],
  },
  "billing.status": {
    clock: true,
    tables: ["billing_account", "billing_grants", "billing_credit_purchases", "billing_receipts", "billing_cost_ledger", "owner_state", "free_computer"],
  },
  "browser.pending": { key: "interactionId", tables: ["browser_interactions"] },
  "connect.pending": { key: "requestId", clock: true, tables: ["connect_requests"] },
  "devices.list": {
    clock: true,
    tables: ["devices", "device_presence", "device_successors", "paired_phones", "push_tokens", "sign_in_alerts"],
  },
  "drive.files": { key: "path", tables: ["drive_files"] },
  "drive.versions": { tables: ["drive_files", "drive_version_floor"] },
  "email.available": { tables: ["email_accounts", "email_state"] },
  "email.accounts": { tables: ["email_accounts"] },
  "email.page": {
    clock: true,
    tables: [
      "email_accounts",
      "email_drafts",
      "email_gate_holds",
      "email_items",
      "email_mail",
      "email_page",
      "email_people",
      "email_sends",
      "email_state",
      "email_watches",
      "google_accounts",
      "google_service_defaults",
    ],
  },
  "memory.preference": { tables: ["home_state"] },
  "memory.wipeStatus": { tables: ["memory_wipe", "home_state"] },
  "skills.heads": { key: "skillId", tables: ["skills", "skill_versions", "skill_files", "home_state"] },
  "media.job": { tables: ["media_jobs", "archive_media"] },
  "media.jobs": { key: "jobId", tables: ["media_jobs", "archive_media"] },
  "projects.list": { key: "projectId", tables: ["projects"] },
  "projects.github": { tables: ["github_installations"] },
  "providers.get": { tables: ["provider_credentials", "provider_oauth_flows"] },
  "schedules.list": {
    key: "scheduleId",
    clock: true,
    tables: ["schedules", "schedule_zone", "billing_account", "billing_grants", "billing_credit_purchases", "billing_receipts", "owner_state"],
  },
  "schedules.reminders": { key: "fireId", clock: true, tables: ["reminder_fires", "schedules"] },
  "shares.list": { key: "slug", clock: true, tables: ["shares", "view_index"] },
  "shares.canvas": { clock: true, tables: ["shares", "view_index"] },
  "shares.document": { clock: true, tables: ["shares", "view_index"] },
  "shares.view": { clock: true, tables: ["shares", "view_index"] },
};

const registry = createOwnerRegistry(ownerDomains);
routeHistory(registry);
for (const [name, meta] of Object.entries(DEFAULT_VIEW_META) as Array<[ViewName, ViewMeta]>) {
  const existing = registry.views.get(name);
  if (!existing) continue;
  registry.views.set(name, {
    ...existing,
    ...(existing.key === undefined && meta.key !== undefined ? { key: meta.key } : {}),
    ...(existing.tables === undefined && meta.tables !== undefined ? { tables: meta.tables } : {}),
    ...(existing.clock === undefined && meta.clock !== undefined ? { clock: meta.clock } : {}),
  });
}

routeDrive(registry);
export const ownerRegistry = registry;
