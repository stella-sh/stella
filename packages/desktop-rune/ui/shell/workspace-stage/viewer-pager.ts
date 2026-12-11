import { createContext, useContext } from "react";
import type { Drag } from "../../../host/rune-jsx/props";

/**
 * The phone viewer's sideways pager, for what is drawn inside the current item: a picture, a video
 * or a sound's player hands it the drags it doesn't take for itself (only a timeline or volume
 * scrubber keeps a sideways drag), so the finger moves the page from the first point it travels.
 * `null` outside the phone viewer, or on an item that takes its own touches (a page, a View). A
 * document's scroll views hand it their unused drags in the engine (`scrollHandoff`), not here.
 */
export type ViewerPager = {
  drag: (d: Drag) => void;
  /** A pinch began: the page goes back where it was and the fingers are the picture's. */
  cancel: () => void;
};

export const ViewerPagerContext = createContext<ViewerPager | null>(null);

export const useViewerPager = (): ViewerPager | null => useContext(ViewerPagerContext);
