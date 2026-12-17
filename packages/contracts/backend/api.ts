import type { AgentEventViews } from "./agent-events.js";
import type { AgentReportCalls, AgentReportViews } from "./agent-reports.js";
import type { AgentThreadCalls, AgentThreadViews } from "./agent-threads.js";
import type { AppSourceCalls, AppSourceViews } from "./app-source.js";
import type { BillingCalls, BillingViews } from "./billing.js";
import type { DeviceCalls, DeviceViews } from "./devices.js";
import type { ConversationCalls, ConversationViews } from "./conversations.js";
import type { GpuCalls } from "./gpu.js";
import type { HomeCalls, HomeViews } from "./home.js";
import type { DriveCalls, DriveViews } from "./drive.js";
import type { ScheduleCalls, ScheduleViews } from "./schedules.js";
import type { PreferenceCalls, PreferenceViews } from "./preferences.js";
import type { AccountCalls, AccountViews } from "./account.js";
import type { ShareCalls, ShareViews } from "./shares.js";
import type { SearchCalls } from "./search.js";
import type { MediaCalls, MediaViews } from "./media.js";
import type { VoiceCalls } from "./voice.js";
import type { IntegrationCalls, IntegrationViews } from "./integrations.js";
import type { EngineCalls, EngineViews } from "./engines.js";
import type { ProviderCalls, ProviderViews } from "./providers.js";
import type { ProjectCalls, ProjectViews } from "./projects.js";
import type { BrowserCalls, BrowserViews } from "./browser.js";
import type { UserAskViews } from "./user-asks.js";
import type { ClaudeSessionCalls } from "./claude-sessions.js";
import type { AgentLogCalls } from "./agent-logs.js";
import type { EmailCalls, EmailViews } from "./email.js";
import type { McpServerCalls } from "./mcp-servers.js";
import type { SavedValueCalls, SavedValueViews } from "./saved-values.js";
import type { ViewStorageCalls, ViewStorageViews } from "./view-storage.js";
import type { ViewCalls } from "./views.js";
import type { ViewIndexCalls, ViewIndexViews } from "./view-index.js";
import type { ActivityCalls, ActivityViews } from "./activity.js";
import type { PresenceCalls, PresenceViews } from "./presence.js";
import type { AlwaysOnOutcomeCalls } from "./always-on-outcomes.js";
import type { SocialCalls, SocialViews } from "./social.js";
import type { SocialCallCalls, SocialCallViews } from "./social-calls.js";
import type { SocialEmoteCalls, SocialEmoteViews } from "./social-emotes.js";

type SystemCalls = {
  "system.ping": { args: Record<string, never>; result: { now: number } };
};

export type BackendCalls = SystemCalls &
  ConversationCalls &
  AgentThreadCalls &
  AgentReportCalls &
  BillingCalls &
  DeviceCalls &
  AppSourceCalls &
  HomeCalls &
  GpuCalls &
  DriveCalls &
  ScheduleCalls &
  PreferenceCalls &
  AccountCalls &
  ShareCalls &
  SearchCalls &
  MediaCalls &
  VoiceCalls &
  IntegrationCalls &
  EngineCalls &
  ProviderCalls &
  ProjectCalls &
  BrowserCalls &
  ClaudeSessionCalls &
  AgentLogCalls &
  EmailCalls &
  McpServerCalls &
  SavedValueCalls &
  ViewStorageCalls &
  ViewCalls &
  ViewIndexCalls &
  ActivityCalls &
  PresenceCalls &
  AlwaysOnOutcomeCalls &
  SocialCalls &
  SocialCallCalls &
  SocialEmoteCalls;
export type BackendViews = ConversationViews &
  AccountViews &
  AppSourceViews &
  AgentThreadViews &
  AgentEventViews &
  AgentReportViews &
  BillingViews &
  DeviceViews &
  HomeViews &
  DriveViews &
  ScheduleViews &
  PreferenceViews &
  ShareViews &
  MediaViews &
  IntegrationViews &
  EngineViews &
  ProviderViews &
  ProjectViews &
  BrowserViews &
  UserAskViews &
  EmailViews &
  SavedValueViews &
  ViewStorageViews &
  ViewIndexViews &
  ActivityViews &
  PresenceViews &
  SocialViews &
  SocialCallViews &
  SocialEmoteViews;

export type CallName = keyof BackendCalls & string;
export type ViewName = keyof BackendViews & string;

type ArgsOf<T> = T extends { args: infer A } ? A : never;
type ResultOf<T> = T extends { result: infer R } ? R : never;

export type CallArgs<K extends CallName> = ArgsOf<BackendCalls[K]>;
export type CallResult<K extends CallName> = ResultOf<BackendCalls[K]>;
export type ViewArgs<K extends ViewName> = ArgsOf<BackendViews[K]>;
export type ViewResult<K extends ViewName> = ResultOf<BackendViews[K]>;
