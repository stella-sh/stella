import type { SidebarSection } from "@/features/workspace-display/sidebar-sections";
import { Icons, type IconData } from "../kit";

export type BuiltInApp = { section: SidebarSection; labelKey: string; icon: IconData };

export const BUILT_IN_APPS: readonly BuiltInApp[] = [
  { section: "email", labelKey: "app.apps.builtIn.email", icon: Icons.stella.Mail },
  { section: "music", labelKey: "app.apps.builtIn.music", icon: Icons.stella.Music },
  { section: "meetings", labelKey: "app.apps.builtIn.meetings", icon: Icons.stella.AudioLines },
];
