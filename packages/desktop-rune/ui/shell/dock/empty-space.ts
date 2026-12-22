import { hasPendingContextMenu } from "@/chat/context-menu";
import { minimizedTray } from "./minimized-tray-store";

/** A right-click on empty space puts away what is open, or brings back what was; anything there with a menu of its own keeps it. */
export const toggleFromEmptySpace = (): void => {
  setTimeout(() => {
    if (!hasPendingContextMenu()) minimizedTray.toggleLast();
  }, 0);
};

/** For a control standing in that space: a right-click on it isn't one on the space around it. */
export const notEmptySpace = (): void => {};