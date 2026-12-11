import { createElement } from "react";
import { TrashTabContent } from "./tab-content";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { engineOverlay } from "./engine-overlay-store";
import {
  TRASH_DISPLAY_TAB_ID,
  registerWorkspaceDefaultTabs,
} from "@/features/workspace-display/default-tabs";
import { showInViewer } from "@/features/workspace-display/open-payload";

export { TRASH_DISPLAY_TAB_ID } from "@/features/workspace-display/default-tabs";

export function openTrashDisplayTab(): void {
  displayTabs.openTab(
    {
      id: TRASH_DISPLAY_TAB_ID,
      kind: "trash",
      title: "Trash",
      render: () => createElement(TrashTabContent),
    },
    { activate: true, openPanel: displayTabs.getLayoutSnapshot().panelOpen },
  );
  showInViewer(TRASH_DISPLAY_TAB_ID);
}

export function openModelPicker(): void {
  engineOverlay.setOpen(true);
}

// @reloadable the newer handlers replace the registered ones
registerWorkspaceDefaultTabs({
  openModelPicker,
});
