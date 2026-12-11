/// <reference path="../../js/natives.d.ts" />
// Using a computer's Stella from the phone (the direct device link, js/p2p.ts). While the phone
// uses a computer, its chat is that computer's own (`local_p2p-…`), which the chat layer reads and
// sends to through the cloud's conversation client over the link (contracts/remote-conversations.ts).
// The chat layer's private-chat path (chat storage "local") is how a signed-out phone gets a chat
// at all, so computer mode turns it on with a stand-in for the desktop API that only names the
// computer's chat (js/build.ts, computerChats); the rest of the app stays the phone's.
// It works signed out. Leaving takes the phone back to its own account, or the sign-in screen.

import { useSyncExternalStore } from "react";
import { isRemoteConversationId, type P2pComputer } from "@stella/contracts/p2p";
import { setChatStorageMode } from "@/features/chat/services/chat-storage-preference";
import { router } from "@/app/route-store";
import { phoneP2p } from "../../js/p2p";

const KEY = "stella-phone-computer";

let computerId: string | null = __native.storageGet(KEY);
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};

const notHere = () => Promise.reject(new Error("This chat isn't on this phone."));

/**
 * The desktop API the chat layer's private-chat path reads, while the phone uses a computer. It
 * names the computer's chat; the chat itself goes over the link, never through this.
 */
function computerApi() {
  const defaultConversation = async () => {
    const id = computerId && (await phoneP2p.conversationFor(computerId));
    if (!id) throw new Error("Your computer hasn't said which chat is its own yet. Try again once it's awake.");
    return id;
  };
  return {
    piChat: {
      request: notHere,
      onEvents: () => () => {},
    },
    localChat: {
      getOrCreateDefaultConversationId: defaultConversation,
      setActiveConversationId: async () => ({ ok: true as const }),
      listMessages: notHere,
      listMessagesBefore: notHere,
      listMessagesAfter: notHere,
      listActivity: notHere,
      listLineageMessages: notHere,
      listFiles: notHere,
      onUpdated: () => () => {},
    },
    system: {
      setCloudSyncEnabled: async () => {},
      getDeviceId: async () => (await phoneP2p.status()).id,
      openExternal: (url: string) => __native.post(JSON.stringify({ cmd: "openURL", url })),
    },
  };
}

/** What the chat layer reads in place of `window.electronAPI` (js/build.ts, computerChats). */
type ChatsHolder = { __stellaComputerChats?: ReturnType<typeof computerApi> };

function install() {
  const holder = globalThis as ChatsHolder;
  holder.__stellaComputerChats ??= computerApi();
}

/** Boot: a phone that was using a computer opens straight into its chat. */
export function restoreComputerMode() {
  if (computerId) {
    phoneP2p.start();
    install();
  } else phoneP2p.resume();
}

export const computerMode = {
  current: () => computerId,

  /** Uses this computer's Stella: its chat is the phone's chat from now on. */
  async enter(computer: P2pComputer, conversationId: string | null) {
    computerId = computer.id;
    __native.storageSet(KEY, computer.id);
    install();
    await setChatStorageMode("local");
    changed();
    const id = conversationId ?? (await phoneP2p.conversationFor(computer.id));
    if (id && isRemoteConversationId(id)) void router.navigate({ to: "/chat", search: { c: id } as never });
  },

  /** Back to the phone's own Stella (its account, or the sign-in screen). */
  async leave() {
    computerId = null;
    __native.storageRemove(KEY);
    await setChatStorageMode("cloud");
    delete (globalThis as ChatsHolder).__stellaComputerChats;
    changed();
    void router.navigate({ to: "/chat", search: {} as never });
  },

  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export const useComputerMode = () => useSyncExternalStore(computerMode.subscribe, computerMode.current, computerMode.current);
