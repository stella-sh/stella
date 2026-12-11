import type { SidebarSection } from "@/features/workspace-display/sidebar-sections";
import { Icons, type IconData } from "../kit";

/**
 * The apps that come with Stella, listed first in Apps for everyone, signed in or not. Each opens
 * its own stage section. Add one with a single line here (plus its section).
 */
export type BuiltInApp = { section: SidebarSection; labelKey: string; icon: IconData };

export const BUILT_IN_APPS: readonly BuiltInApp[] = [
  { section: "email", labelKey: "app.apps.builtIn.email", icon: Icons.stella.Mail },
  { section: "music", labelKey: "app.apps.builtIn.music", icon: Icons.stella.Music },
  { section: "meetings", labelKey: "app.apps.builtIn.meetings", icon: Icons.stella.AudioLines },
];
