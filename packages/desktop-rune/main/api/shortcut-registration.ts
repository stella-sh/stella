import { globalShortcut } from "../../host/platform/index.ts";
import { areGlobalShortcutsSuspended } from "./global-shortcuts.js";
import { t } from "../services/i18n-service.js";

export type ShortcutRegistrationResult = {
  ok: boolean;
  requestedShortcut: string;
  activeShortcut: string;
  error?: string;
};

type ApplyShortcutRegistrationOptions = {
  label: string;
  displayLabelKey: string;
  requestedShortcut: string;
  currentShortcut: string;
  callback: () => void;
  onActiveShortcutChange?: (shortcut: string) => void;
};

const wrapShortcutCallback = (callback: () => void) => () => {
  if (areGlobalShortcutsSuspended()) return;
  callback();
};

export const applyShortcutRegistration = ({
  label,
  displayLabelKey,
  requestedShortcut,
  currentShortcut,
  callback,
  onActiveShortcutChange,
}: ApplyShortcutRegistrationOptions): ShortcutRegistrationResult => {
  if (requestedShortcut === currentShortcut) {
    return {
      ok: true,
      requestedShortcut,
      activeShortcut: currentShortcut,
    };
  }

  if (currentShortcut) {
    globalShortcut.unregister(currentShortcut);
  }

  if (!requestedShortcut) {
    onActiveShortcutChange?.("");
    return {
      ok: true,
      requestedShortcut,
      activeShortcut: "",
    };
  }

  const unavailable = () =>
    t("desktop.shortcuts.unavailable", { label: t(displayLabelKey), shortcut: requestedShortcut });
  let registrationError: string | undefined;
  try {
    const registered = globalShortcut.register(
      requestedShortcut,
      wrapShortcutCallback(callback),
      label,
    );
    if (registered) {
      onActiveShortcutChange?.(requestedShortcut);
      return {
        ok: true,
        requestedShortcut,
        activeShortcut: requestedShortcut,
      };
    }
    registrationError = unavailable();
  } catch (error) {
    registrationError = error instanceof Error ? error.message : unavailable();
  }

  let restoredShortcut = "";
  if (currentShortcut) {
    try {
      if (
        globalShortcut.register(currentShortcut, wrapShortcutCallback(callback), label)
      ) {
        restoredShortcut = currentShortcut;
      }
    } catch {
      restoredShortcut = "";
    }
  }

  onActiveShortcutChange?.(restoredShortcut);

  return {
    ok: false,
    requestedShortcut,
    activeShortcut: restoredShortcut,
    error: restoredShortcut
      ? t("desktop.shortcuts.keptInstead", { error: registrationError ?? unavailable(), shortcut: restoredShortcut })
      : t("desktop.shortcuts.noFallback", { error: registrationError ?? unavailable() }),
  };
};
