import { createElement } from "react";
import { translateNow } from "@/shared/i18n";
import { TrashTabContent } from "./tab-content";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { showInViewer } from "@/features/workspace-display/open-payload";

const TRASH_DISPLAY_TAB_ID = "trash:deferred-delete";

export function openTrashDisplayTab(): void {
  displayTabs.openTab(
    {
      id: TRASH_DISPLAY_TAB_ID,
      kind: "trash",
      title: translateNow("shell.display.trash.title"),
      render: () => createElement(TrashTabContent),
    },
    { activate: true, openPanel: displayTabs.getLayoutSnapshot().panelOpen },
  );
  showInViewer(TRASH_DISPLAY_TAB_ID);
}
