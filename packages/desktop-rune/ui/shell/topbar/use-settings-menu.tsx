import { useRef, useState } from "react";
import { usePostOnboardingHint } from "@/global/onboarding/post-onboarding-hints";
import { platformCapabilities } from "@/platform/capabilities";
import { feedbackDialog } from "@/shell/sidebar-sections/feedback-dialog-store";
import { settingsDialog } from "@/shell/settings-dialog-store";
import { useT } from "@/shared/i18n";
import { startTryOn } from "../../looks/store";
import { Icons, type IconData } from "../../kit";
import { lazyScreen, useLazyReady } from "../../kit/lazy";
import { router } from "../../app/route-store";

const ThemePicker = lazyScreen(() => import("@/settings/ThemePicker"), (module) => module.ThemePicker);

const openPhoneDialog = () => {
  void router.navigate({ to: ".", search: (prev) => ({ ...prev, dialog: "connect" }) });
};

export type SettingsDestination = { id: string; label: string; icon: IconData; onSelect: () => void; hint?: boolean };

export function useSettingsMenu(anchor: string) {
  const t = useT();
  const connectHint = usePostOnboardingHint("connect");
  const [themeOpen, setThemeOpen] = useState(false);
  const themeReady = useLazyReady(themeOpen, ThemePicker);
  const pendingThemeRef = useRef(false);

  const applyPendingPopover = () => {
    if (!pendingThemeRef.current) return false;
    pendingThemeRef.current = false;
    setThemeOpen(true);
    return true;
  };

  const destinations: SettingsDestination[] = [
    { id: "settings", label: t("settings.title"), icon: Icons.stella.Settings, onSelect: () => settingsDialog.open() },
    { id: "theme", label: t("shell.accountMenu.theme"), icon: Icons.stella.Palette, onSelect: () => {
        pendingThemeRef.current = true;
        void ThemePicker.preload();
      } },
    ...(platformCapabilities.localFiles ? [{ id: "looks", label: t("app.looks.title"), icon: Icons.stella.Wand2, onSelect: () => void startTryOn() }] : []),
    ...(platformCapabilities.phoneAccess
      ? [
          {
            id: "connect",
            label: t("shell.accountMenu.phone"),
            icon: Icons.stella.Smartphone,
            hint: connectHint.active,
            onSelect: () => {
              if (connectHint.active) connectHint.dismiss();
              openPhoneDialog();
            },
          },
        ]
      : []),
    { id: "feedback", label: t("sidebar.feedback"), icon: Icons.stella.CircleQuestionMark, onSelect: () => feedbackDialog.open() },
  ];

  const popovers = (
    <>
      {themeOpen && themeReady ? <ThemePicker hideTrigger open={themeOpen} onOpenChange={setThemeOpen} side="bottom" align="end" anchor={anchor} /> : null}
    </>
  );

  return { destinations, connectHint, applyPendingPopover, popovers };
}
