// Everything the desktop UI can call, by module. Each module (in this folder) declares its own
// methods and events; `composeDesktopApi` merges them into the namespaces the UI sees on
// `window.desktop` (host/services/desktop-api.ts binds them to each window).

import { mergeModules, type MergedModules } from "./define.js";
import type { createAgentApi } from "./agent.js";
import type { createAnonymousCountsApi } from "./anonymous-counts.js";
import type { createAppSourceApi } from "./app-source.js";
import type { createAuxWindowsApi } from "./aux-windows.js";
import type { createBackendLiveApi } from "./backend-live.js";
import type { createBrowserApi } from "./browser.js";
import type { createCaptureApi } from "./capture.js";
import type { createChatAlertApi } from "./chat-alert.js";
import type { createChatEvidenceApi } from "./chat-evidence.js";
import type { createCloudHomeSyncApi } from "./cloud-home-sync.js";
import type { createCompanionApi } from "./companion.js";
import type { createDictationApi } from "./dictation.js";
import type { createDisplayApi } from "./display.js";
import type { createExternalOpenerApi } from "./external-opener.js";
import type { createInAppBrowserApi } from "./in-app-browser.js";
import type { createLocalChatApi } from "./local-chat.js";
import type { createMeetingCaptureApi } from "./meeting-capture.js";
import type { createMemorySyncApi } from "./memory-sync.js";
import type { createMusicApi } from "./music.js";
import type { createNativeIntegrationApi } from "./native-integration.js";
import type { createOfficePreviewApi } from "./office-preview.js";
import type { createRemoteExecutionConsentApi } from "./remote-execution-consent.js";
import type { createScheduleApi } from "./schedule.js";
import type { createSelfHostApi } from "./self-host.js";
import type { createShowStellaApi } from "./show-stella.js";
import type { createSystemApi } from "./system.js";
import type { createThemeApi } from "./theme.js";
import type { createUiApi } from "./ui.js";
import type { createUiStateKvApi } from "./ui-state.js";
import type { createVoiceApi } from "./voice.js";
import type { createWakeWordApi } from "./wake-word.js";
import type { createWebsiteApi } from "./website.js";

type ApiOf<F extends (...args: any[]) => unknown> =
  ReturnType<F> extends { api: infer A } ? A : ReturnType<F>;

export type DesktopModules = {
  agent: ApiOf<typeof createAgentApi>;
  anonymousCounts: ApiOf<typeof createAnonymousCountsApi>;
  appSource: ApiOf<typeof createAppSourceApi>;
  auxWindows: ApiOf<typeof createAuxWindowsApi>;
  backendLive: ApiOf<typeof createBackendLiveApi>;
  browser: ApiOf<typeof createBrowserApi>;
  capture: ApiOf<typeof createCaptureApi>;
  chatAlert: ApiOf<typeof createChatAlertApi>;
  chatEvidence: ApiOf<typeof createChatEvidenceApi>;
  cloudHomeSync: ApiOf<typeof createCloudHomeSyncApi>;
  companion: ApiOf<typeof createCompanionApi>;
  dictation: ApiOf<typeof createDictationApi>;
  display: ApiOf<typeof createDisplayApi>;
  externalOpener: ApiOf<typeof createExternalOpenerApi>;
  inAppBrowser: ApiOf<typeof createInAppBrowserApi>;
  localChat: ApiOf<typeof createLocalChatApi>;
  meetingCapture: ApiOf<typeof createMeetingCaptureApi>;
  memorySync: ApiOf<typeof createMemorySyncApi>;
  music: ApiOf<typeof createMusicApi>;
  nativeIntegration: ApiOf<typeof createNativeIntegrationApi>;
  officePreview: ApiOf<typeof createOfficePreviewApi>;
  remoteExecutionConsent: ApiOf<typeof createRemoteExecutionConsentApi>;
  schedule: ApiOf<typeof createScheduleApi>;
  selfHost: ApiOf<typeof createSelfHostApi>;
  showStella: ApiOf<typeof createShowStellaApi>;
  system: ApiOf<typeof createSystemApi>;
  theme: ApiOf<typeof createThemeApi>;
  ui: ApiOf<typeof createUiApi>;
  uiState: ApiOf<typeof createUiStateKvApi>;
  voice: ApiOf<typeof createVoiceApi>;
  wakeWord: ApiOf<typeof createWakeWordApi>;
  website: ApiOf<typeof createWebsiteApi>;
};

export type DesktopServices = MergedModules<DesktopModules>;

export const composeDesktopApi = (modules: DesktopModules): DesktopServices =>
  mergeModules(modules);
