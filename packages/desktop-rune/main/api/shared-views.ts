import type { SharedViewTake } from "../services/shared-view-take.js";
import { subscribe } from "./define.js";
import { sharedViewPending } from "./events.js";

export const createSharedViewsApi = (options: { sharedViewTake: SharedViewTake }) => ({
  sharedViews: {
    /**
     * The View or App a link opened (a `stella://…share=` link, a download made for it, a share link pressed in a chat),
     * once: a copy taken before opens as it is; a new one comes as an offer the person must run first.
     */
    takeOpen: () => options.sharedViewTake.takeOpen(),
    /** The person pressed Run on the card: the offer is written as their own copy, which then opens. */
    confirm: (share: string) => options.sharedViewTake.confirm(String(share)),
    /** The person pressed Cancel: nothing of the offer is kept. */
    decline: (share: string) => options.sharedViewTake.decline(String(share)),
    /** The files of the Views and Apps taken from links on this computer: their pages get no Drive files or pictures. */
    taken: () => options.sharedViewTake.takenFiles(),
    onPending: subscribe(sharedViewPending),
  },
});