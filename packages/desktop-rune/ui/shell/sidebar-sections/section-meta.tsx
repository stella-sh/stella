import { Icons, type IconData } from "@/kit";
import type { SidebarSection } from "@/features/workspace-display/sidebar-sections";

export type SidebarSectionMeta = {
  label: string;
  icon: IconData;
};

export const SIDEBAR_SECTION_META: Record<SidebarSection, SidebarSectionMeta> =
  {
    home: { label: "Home", icon: Icons.stella.House },
    files: { label: "Files", icon: Icons.stella.Folder },
    apps: { label: "Apps", icon: Icons.stella.AppWindowMac },
    browser: { label: "Browser", icon: Icons.stella.Globe },
    schedule: { label: "Schedule", icon: Icons.stella.Clock },
    updates: { label: "Updates", icon: Icons.stella.Download },
    email: { label: "Email", icon: Icons.stella.Mail },
    music: { label: "Music", icon: Icons.stella.Music },
    meetings: { label: "Meetings", icon: Icons.stella.AudioLines },
    takeover: { label: "Sign in", icon: Icons.stella.Lock },
  };

export const HOME_LAUNCHER_SECTIONS: ReadonlyArray<
  Exclude<SidebarSection, "home" | "takeover">
> = ["files", "apps", "browser", "schedule", "email", "meetings", "music", "updates"];
