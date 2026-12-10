import { Icons, type IconData } from "@/kit";
import { translateNow } from "@/shared/i18n";
import type { SidebarSection } from "@/features/workspace-display/sidebar-sections";

export type SidebarSectionMeta = {
  readonly label: string;
  icon: IconData;
};

const sectionMeta = (labelKey: string, icon: IconData): SidebarSectionMeta => ({
  get label() {
    return translateNow(labelKey);
  },
  icon,
});

export const SIDEBAR_SECTION_META: Record<SidebarSection, SidebarSectionMeta> =
  {
    home: sectionMeta("shell.sections.home", Icons.stella.House),
    files: sectionMeta("shell.dock.files", Icons.stella.Folder),
    apps: sectionMeta("app.apps.tabApps", Icons.stella.AppWindowMac),
    browser: sectionMeta("shell.dock.browser", Icons.stella.Globe),
    schedule: sectionMeta("shell.sections.schedule", Icons.stella.Clock),
    updates: sectionMeta("shell.sections.updates", Icons.stella.Download),
    email: sectionMeta("app.apps.builtIn.email", Icons.stella.Mail),
    music: sectionMeta("app.apps.builtIn.music", Icons.stella.Music),
    meetings: sectionMeta("app.apps.builtIn.meetings", Icons.stella.AudioLines),
    takeover: sectionMeta("common.signIn", Icons.stella.Lock),
  };

export const HOME_LAUNCHER_SECTIONS: ReadonlyArray<
  Exclude<SidebarSection, "home" | "takeover">
> = ["files", "apps", "browser", "schedule", "email", "meetings", "music", "updates"];
