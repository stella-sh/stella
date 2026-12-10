import type { SharedViewTake } from "../services/shared-view-take.js";
import { subscribe } from "./define.js";
import { sharedViewPending } from "./events.js";

export const createSharedViewsApi = (options: { sharedViewTake: SharedViewTake }) => ({
  sharedViews: {
    /** The View or App taken from a link (a `stella://…share=` link, a download made for it) waiting to open in the panel, once. */
    takeOpen: () => options.sharedViewTake.takeOpen(),
    onPending: subscribe(sharedViewPending),
  },
});
