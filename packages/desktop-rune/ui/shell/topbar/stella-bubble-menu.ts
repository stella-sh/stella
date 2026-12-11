import { viewAtom } from "@/platform/view-state/view-state";

/** Whether the top-center Stella bubble has morphed open into its Working / Done panel (kept across reloads). */
export const stellaBubbleMenu = viewAtom<boolean>("topbar-stella-bubble-menu-open", false);
