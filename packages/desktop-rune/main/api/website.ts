import { session } from "../../host/platform/index.ts";
import type { AskLinkInbox } from "../services/ask-link.js";
import { fromWindow, subscribe } from "./define.js";
import { websiteAsk } from "./events.js";

export const createWebsiteApi = (options: {
  getWebsiteBaseUrl: () => string;
  askLinkInbox: AskLinkInbox;
  appPartition: string;
}) => ({
  website: {
    getBaseUrl: () => options.getWebsiteBaseUrl(),
    /** The Ask Stella request a `stella://ask` link brought, once. */
    takeAsk: fromWindow((caller) =>
      caller.sender.session === session.fromPartition(options.appPartition) ? options.askLinkInbox.take() : null,
    ),
    onAsk: subscribe(websiteAsk),
  },
});
