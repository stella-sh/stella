import type { DesktopApi } from "../../../host/services/desktop-api";

export type {
  ChatContext,
  ChatContextFile,
  ChatContextUpdate,
  LocalLlmCredentialSummary,
  VoiceRuntimeSnapshot,
} from "@stella/contracts";
export type { BrowserViewState } from "@stella/contracts/desktop/browser-view";
export type {
  LocalLlmOAuthProviderSummary,
  LockedComputerUseStatus,
  NativeIntegration,
} from "@stella/contracts/desktop/desktop-types";

export type { DesktopApi };

export type DesktopBrowserViewApi = DesktopApi["browserView"];
export type DesktopLocalChatApi = DesktopApi["localChat"];

declare global {
  interface Window {
    /** The desktop services' API (host/services/desktop-api.ts); absent in the web chat. */
    desktop?: DesktopApi;
    __stellaUiState?: Record<string, string>;
  }
}

export {};
